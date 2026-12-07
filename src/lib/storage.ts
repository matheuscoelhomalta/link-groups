import {
  environment,
  LaunchType,
  LocalStorage,
  showToast,
  Toast,
} from "@raycast/api";
import { useEffect, useState } from "react";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  link,
  mkdir,
  readFile,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Browser, LinkDB, LinkGroup, LinkItem } from "./types";
import { BROWSER_OPTIONS } from "./types";
import {
  compareSyncEdits,
  reconcileOfflineDB,
  type SyncConflict,
} from "./data-transfer";
import {
  readSyncConfig,
  requestSync,
  type SyncConfig,
  type SyncState,
  type SyncReconciliation,
} from "./sync";

const STORAGE_KEY = "link-groups-db";
const BACKUP_STORAGE_KEY = "link-groups-db-backup";
const STATE_KEY = "link-groups-state";
const BACKUP_STATE_KEY = "link-groups-state-backup";
const SYNC_STATUS_FILENAME = "sync-status.json";

const CURRENT_DB_VERSION = 1;
const DEFAULT_DB: LinkDB = { version: CURRENT_DB_VERSION, groups: [] };
const DEFAULT_DB_RAW = JSON.stringify(DEFAULT_DB);

const VALID_BROWSERS = new Set(BROWSER_OPTIONS.map((option) => option.value));

export type SyncStatus = {
  configured: boolean;
  unavailable: boolean;
  pending: boolean;
  lastSuccess?: number;
  issue?: string;
  review?: SyncReview;
  recovery?: string;
};

let liveDb: LinkDB = DEFAULT_DB;
let liveSyncStatus: SyncStatus | undefined;
const dbListeners = new Set<() => void>();

function notifyDBListeners() {
  for (const listener of dbListeners) listener();
}

function setLiveDb(next: LinkDB) {
  // Every refresh parses a fresh object; notifying on identical content would
  // re-render every open view on each poll.
  if (liveDb === next || JSON.stringify(liveDb) === JSON.stringify(next))
    return;
  liveDb = next;
  notifyDBListeners();
}

function setLiveSyncStatus(next: SyncStatus | undefined) {
  if (isDeepStrictEqual(liveSyncStatus, next)) return;
  liveSyncStatus = next;
  notifyDBListeners();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeBrowser(value: unknown): Browser {
  if (typeof value !== "string") return "";
  return VALID_BROWSERS.has(value as Browser) ? (value as Browser) : "";
}

function normalizeLink(value: unknown): LinkItem | null {
  if (!isRecord(value)) return null;
  const id = asNonEmptyString(value.id);
  const title = asNonEmptyString(value.title);
  const url = asNonEmptyString(value.url);
  if (!id || !title || !url) return null;
  return { id, title, url };
}

function normalizeGroup(value: unknown): LinkGroup | null {
  if (!isRecord(value)) return null;
  const id = asNonEmptyString(value.id);
  const title = asNonEmptyString(value.title);
  if (!id || !title) return null;

  const links = Array.isArray(value.links)
    ? value.links.map(normalizeLink).filter(Boolean)
    : [];

  return {
    id,
    title,
    links: links as LinkItem[],
    browser: normalizeBrowser(value.browser),
  };
}

type ParseResult = { db: LinkDB; isValid: boolean; hadValue: boolean };

function parseDB(raw: string | undefined): ParseResult {
  if (!raw) return { db: DEFAULT_DB, isValid: true, hadValue: false };
  try {
    const parsedValue = JSON.parse(raw) as unknown;
    const parsed =
      typeof parsedValue === "string"
        ? (JSON.parse(parsedValue) as unknown)
        : parsedValue;
    if (!isRecord(parsed)) {
      return { db: DEFAULT_DB, isValid: false, hadValue: true };
    }
    if (typeof parsed.version !== "number" || !Array.isArray(parsed.groups)) {
      return { db: DEFAULT_DB, isValid: false, hadValue: true };
    }
    const groups = parsed.groups
      .map(normalizeGroup)
      .filter(Boolean) as LinkGroup[];
    return {
      db: { version: CURRENT_DB_VERSION, groups },
      isValid: true,
      hadValue: true,
    };
  } catch {
    return { db: DEFAULT_DB, isValid: false, hadValue: true };
  }
}

export function parseImportedDB(raw: string): LinkDB {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("The selected file is not a valid Link Groups backup.");
  }

  if (
    !isRecord(value) ||
    value.version !== CURRENT_DB_VERSION ||
    !Array.isArray(value.groups)
  ) {
    throw new Error("The selected file is not a valid Link Groups backup.");
  }

  const groups = value.groups.map((group) => {
    if (!isRecord(group) || !Array.isArray(group.links)) return null;
    if (group.links.some((link) => normalizeLink(link) === null)) return null;
    return normalizeGroup(group);
  });

  if (groups.some((group) => group === null)) {
    throw new Error("The backup contains an invalid group or link.");
  }

  return { version: CURRENT_DB_VERSION, groups: groups as LinkGroup[] };
}

let databaseQueue: Promise<unknown> = Promise.resolve();
let refreshTimer: ReturnType<typeof setInterval> | undefined;
let pendingRefresh: Promise<unknown> | undefined;
let pendingSync: ReturnType<typeof syncLocalChanges> | undefined;
let retryAfter = 0;
const SYNC_JOINED_KEY = "link-groups-sync-joined";
const SYNC_OFFLINE_BASE_KEY = "link-groups-sync-offline-base";
const SYNC_CLIENT_KEY = "link-groups-sync-client";

type SyncBatch = { id: string; db: LinkDB; replaceRevision?: number };
type SyncReview = {
  batchId: string;
  revision: number;
  conflicts: SyncConflict[];
  preferShared?: boolean;
};
type Journal = {
  target: string;
  databaseId?: string;
  revision?: number;
  base?: LinkDB;
  lastSuccess?: number;
  batch?: SyncBatch;
  review?: SyncReview;
  recovery?: string;
};
type LocalState = { version: 1; clientId: string; db: LinkDB; sync?: Journal };

type OfflineChanges = {
  db: LinkDB;
  local?: LinkDB;
  reconciliation: SyncReconciliation;
};

function parseOfflineChanges(raw: string): OfflineChanges {
  const value: unknown = JSON.parse(raw);
  if (
    !isRecord(value) ||
    !isRecord(value.reconciliation) ||
    !asNonEmptyString(value.reconciliation.clientId) ||
    !asNonEmptyString(value.reconciliation.id)
  )
    throw new Error("Invalid offline sync state.");
  return {
    db: parseImportedDB(JSON.stringify(value.db)),
    local:
      value.local === undefined
        ? undefined
        : parseImportedDB(JSON.stringify(value.local)),
    reconciliation: {
      clientId: value.reconciliation.clientId as string,
      id: value.reconciliation.id as string,
    },
  };
}

function legacyTarget(joined: string | undefined): string | undefined {
  if (!joined) return undefined;
  try {
    const previous: unknown = JSON.parse(joined);
    if (isRecord(previous) && !Array.isArray(previous)) {
      return typeof previous.sshHost === "string" ? previous.sshHost : "";
    }
  } catch {
    // Unreadable metadata cannot establish the previously joined host.
  }
}

async function recoverOfflineChanges(localDB: LinkDB, title: string) {
  const { filename } = await archiveDB(localDB, "offline-recovery");
  try {
    await showToast({
      style: Toast.Style.Failure,
      title,
      message: `Cached groups saved to ${filename}. Reloading shared groups.`,
    });
  } catch {
    // Toast may be unavailable in a background command.
  }
}

function parseLocalState(raw: string): LocalState {
  const state: unknown = JSON.parse(raw);
  if (
    !isRecord(state) ||
    state.version !== 1 ||
    !asNonEmptyString(state.clientId)
  )
    throw new Error("Invalid local Link Groups state.");
  const sync = state.sync;
  if (sync !== undefined) {
    if (
      !isRecord(sync) ||
      typeof sync.target !== "string" ||
      (sync.databaseId !== undefined && !asNonEmptyString(sync.databaseId)) ||
      (sync.revision !== undefined && !Number.isSafeInteger(sync.revision)) ||
      (sync.lastSuccess !== undefined && !Number.isFinite(sync.lastSuccess))
    ) {
      throw new Error("Invalid local sync metadata.");
    }
    if (sync.base !== undefined) parseImportedDB(JSON.stringify(sync.base));
    if (sync.batch !== undefined) {
      if (
        !isRecord(sync.batch) ||
        !asNonEmptyString(sync.batch.id) ||
        (sync.batch.replaceRevision !== undefined &&
          !Number.isSafeInteger(sync.batch.replaceRevision))
      )
        throw new Error("Invalid pending sync batch.");
      parseImportedDB(JSON.stringify(sync.batch.db));
    }
    if (sync.review !== undefined) {
      if (
        !isRecord(sync.review) ||
        !isRecord(sync.batch) ||
        sync.review.batchId !== sync.batch.id ||
        !Number.isSafeInteger(sync.review.revision) ||
        (sync.review.preferShared !== undefined &&
          typeof sync.review.preferShared !== "boolean") ||
        !Array.isArray(sync.review.conflicts) ||
        sync.review.conflicts.some(
          (conflict) =>
            !isRecord(conflict) ||
            typeof conflict.field !== "string" ||
            typeof conflict.local !== "string" ||
            typeof conflict.shared !== "string",
        )
      )
        throw new Error("Invalid sync conflict review.");
    }
  }
  parseImportedDB(JSON.stringify(state.db));
  return state as LocalState;
}

async function loadLocalState(): Promise<LocalState> {
  const raw = await LocalStorage.getItem<string>(STATE_KEY);
  if (raw) {
    try {
      return parseLocalState(raw);
    } catch {
      return recoverLocalState(raw);
    }
  }
  const backup = await LocalStorage.getItem<string>(BACKUP_STATE_KEY);
  if (backup) return recoverLocalState(undefined, backup);

  const legacy = await LocalStorage.getItem<string>(STORAGE_KEY);
  const db = await readLegacyDB();
  const target = legacyTarget(
    await LocalStorage.getItem<string>(SYNC_JOINED_KEY),
  );
  const oldPending = await LocalStorage.getItem<string>(SYNC_OFFLINE_BASE_KEY);
  let pending: OfflineChanges | undefined;
  if (oldPending) {
    try {
      parseImportedDB(legacy ?? "");
      if (target === undefined) throw new Error("Missing legacy sync target");
      pending = parseOfflineChanges(oldPending);
    } catch {
      await recoverOfflineChanges(db, "Offline sync state recovered");
    }
  }
  const clientId =
    pending?.reconciliation.clientId ??
    (await LocalStorage.getItem<string>(SYNC_CLIENT_KEY)) ??
    randomUUID();
  const sync: Journal | undefined =
    target === undefined
      ? undefined
      : {
          target,
          base: pending?.db ?? db,
          batch: pending?.local
            ? { id: pending.reconciliation.id, db: pending.local }
            : undefined,
          lastSuccess: await readLastSync(),
        };
  const state: LocalState = { version: 1, clientId, db, sync };
  await saveLocalState(state);
  return state;
}

async function recoverLocalState(raw?: string, backup?: string) {
  const previous =
    backup ?? (await LocalStorage.getItem<string>(BACKUP_STATE_KEY));
  if (!previous)
    throw new Error(
      "The local Link Groups state is damaged and no backup could be read.",
    );
  const stored = parseLocalState(previous);
  const { filename } = await archiveDB(stored.db, "local-recovery");
  if (raw) await LocalStorage.setItem("link-groups-damaged-state", raw);
  // Recover for opening links. A backup is not evidence of what was deleted.
  const sync = stored.sync
    ? {
        ...stored.sync,
        base: stored.db,
        batch: undefined,
        review: undefined,
        recovery: filename,
      }
    : undefined;
  const recovered = { ...stored, sync };
  await LocalStorage.setItem(STATE_KEY, JSON.stringify(recovered));
  publishLocalState(recovered);
  return recovered;
}

function hasPendingChanges(state: LocalState): boolean {
  return (
    !!state.sync &&
    (!!state.sync.batch || !isDeepStrictEqual(state.db, state.sync.base))
  );
}

function publishLocalState(state: LocalState) {
  setLiveDb(state.db);
  if (state.sync) {
    setLiveSyncStatus({
      configured: liveSyncStatus?.configured ?? true,
      unavailable: liveSyncStatus?.unavailable ?? false,
      issue: liveSyncStatus?.issue,
      pending: hasPendingChanges(state),
      lastSuccess: syncMinute(state.sync.lastSuccess),
      review: state.sync.review,
      recovery: state.sync.recovery,
    });
  }
}

async function saveLocalState(state: LocalState) {
  const next = JSON.stringify(state);
  const previous = await LocalStorage.getItem<string>(STATE_KEY);
  if (previous !== next) {
    if (
      previous &&
      !isDeepStrictEqual(parseLocalState(previous).db, state.db)
    ) {
      await LocalStorage.setItem(BACKUP_STATE_KEY, previous);
    }
    await LocalStorage.setItem(STATE_KEY, next);
  }
  publishLocalState(state);
}

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = databaseQueue.then(() => withLock("database.lock", operation));
  databaseQueue = result.catch(() => {});
  return result;
}

async function withLock<T>(
  filename: string,
  operation: () => Promise<T>,
): Promise<T> {
  await mkdir(environment.supportPath, { recursive: true, mode: 0o700 });
  // UI and no-view commands have separate JS queues but share LocalStorage.
  // tee echoes our readiness signal only after lockf acquires the lock, then
  // exits when stdin closes (including if this command runtime exits).
  const holder = spawn("/usr/bin/lockf", [
    "-k",
    join(environment.supportPath, filename),
    "/usr/bin/tee",
  ]);
  let diagnostic = "";
  holder.stderr.on("data", (chunk: Buffer) => {
    diagnostic = (diagnostic + chunk.toString()).slice(0, 500);
  });
  const exited = new Promise<void>((resolve, reject) => {
    holder.once("error", reject);
    holder.once("close", (code) => {
      if (code === 0) resolve();
      else
        reject(new Error(`Unable to lock group storage. ${diagnostic.trim()}`));
    });
  });
  const acquired = new Promise<void>((resolve, reject) => {
    holder.stdout.once("data", () => resolve());
    holder.stdin.on("error", reject);
    void exited.then(
      () => reject(new Error("Group storage lock closed before acquisition.")),
      reject,
    );
  });
  try {
    holder.stdin.write("locked\n");
    await acquired;
    return await operation();
  } finally {
    holder.stdin.end();
    await exited;
  }
}

class SyncNeedsAttention extends Error {}

function checkTarget(journal: Journal, target: string, remote?: SyncState) {
  if (
    (journal.target !== target && !journal.databaseId) ||
    (journal.databaseId &&
      remote &&
      journal.databaseId !== remote.databaseId) ||
    (journal.revision !== undefined &&
      remote &&
      remote.revision < journal.revision)
  ) {
    throw new SyncNeedsAttention(
      "The sync database changed. Restore the previous sync target before sending pending edits.",
    );
  }
}

async function readRemote(
  config: SyncConfig,
  checkReceipt?: SyncReconciliation,
) {
  const state = await requestSync(config, { action: "read", checkReceipt });
  if ("conflict" in state) throw new Error("Unexpected sync conflict on read.");
  return { ...state, db: parseImportedDB(JSON.stringify(state.db)) };
}

async function prepareSync(target: string, remote?: SyncState) {
  return enqueue(async () => {
    const state = await loadLocalState();
    const journal = state.sync ?? { target };
    checkTarget(journal, target, remote);
    // Pin the target and the exact snapshot before an attempt can reach the host.
    const batch =
      journal.batch ??
      (isDeepStrictEqual(journal.base, state.db)
        ? undefined
        : { id: randomUUID(), db: state.db });
    const sync = {
      ...journal,
      target,
      databaseId: remote?.databaseId ?? journal.databaseId,
      revision: remote?.revision ?? journal.revision,
      batch,
    };
    const prepared = { ...state, sync };
    await saveLocalState(prepared);
    return prepared;
  });
}

async function acceptRemote(
  prepared: Awaited<ReturnType<typeof prepareSync>>,
  remote: SyncState,
  recovery?: string,
) {
  const lastSuccess = Date.now();
  const accepted = await enqueue(async () => {
    const latest = await loadLocalState();
    const sent = prepared.sync.batch;
    if (
      sent?.id !== latest.sync?.batch?.id ||
      (!sent && !isDeepStrictEqual(latest.db, prepared.db))
    )
      return undefined;
    // A newer local edit stays relative to the sent snapshot until the next
    // reconciliation, so concurrent shared changes are still visible to it.
    const anchor =
      sent?.replaceRevision === undefined
        ? (sent?.db ?? prepared.db)
        : prepared.sync.base;
    const newer = !isDeepStrictEqual(latest.db, anchor);
    const sync: Journal = {
      target: prepared.sync.target,
      databaseId: remote.databaseId,
      revision: remote.revision,
      lastSuccess,
      base: newer ? anchor : remote.db,
      recovery: recovery ?? latest.sync?.recovery,
    };
    await saveLocalState({
      ...latest,
      db: newer ? latest.db : remote.db,
      sync,
    });
    return { newer };
  });
  if (accepted) {
    // An auxiliary diagnostic file must not turn an acknowledged save into a failure.
    await recordSyncStatus(remote, lastSuccess).catch(console.error);
  }
  return accepted?.newer === false;
}

async function syncLocalChanges(config: SyncConfig) {
  const target = config.sshHost ?? "";
  return withLock("sync.lock", async () => {
    const initial = await enqueue(loadLocalState);
    if (initial.sync) checkTarget(initial.sync, target);
    const previousBatch = initial.sync?.batch;
    let remote = initial.sync?.base
      ? await readRemote(
          config,
          previousBatch
            ? { clientId: initial.clientId, id: previousBatch.id }
            : undefined,
        )
      : undefined;
    // Bound work when another Mac continues writing or this one keeps editing.
    for (let attempt = 0; attempt < 3; attempt++) {
      const prepared = await prepareSync(target, remote);
      const { sync } = prepared;
      const batch = sync.batch;
      if (!batch) {
        if (!remote) throw new Error("Missing shared sync state.");
        if (await acceptRemote(prepared, remote)) return;
        continue;
      }

      const reconciliation = { clientId: prepared.clientId, id: batch.id };
      if (remote?.receiptId === batch.id) {
        if (await acceptRemote(prepared, remote)) return;
        continue;
      }

      let response;
      let recovery: string | undefined;
      if (remote && sync.base) {
        const { conflicts, deletion } = compareSyncEdits(
          sync.base,
          batch.db,
          remote.db,
        );
        const reviewed =
          sync.review?.batchId === batch.id &&
          sync.review.revision === remote.revision
            ? sync.review.preferShared
            : undefined;
        if (
          batch.replaceRevision !== undefined &&
          batch.replaceRevision !== remote.revision
        ) {
          const { filename } = await archiveDB(batch.db, "replace-recovery");
          await enqueue(async () => {
            const latest = await loadLocalState();
            await saveLocalState({
              ...latest,
              sync: {
                ...sync,
                batch: undefined,
                review: undefined,
                recovery: filename,
              },
            });
          });
          throw new SyncNeedsAttention(
            "Shared groups changed. Review them before replacing your data.",
          );
        }
        if (
          batch.replaceRevision === undefined &&
          conflicts.length &&
          reviewed === undefined
        ) {
          await enqueue(async () => {
            const latest = await loadLocalState();
            await saveLocalState({
              ...latest,
              sync: {
                ...sync,
                review: {
                  batchId: batch.id,
                  revision: remote!.revision,
                  conflicts,
                },
              },
            });
          });
          return;
        }
        if (deletion && batch.replaceRevision === undefined) {
          recovery = (await archiveDB(batch.db, "offline-recovery")).filename;
        }
        await archiveDB(remote.db, `revision-${remote.revision}`);
        response = await requestSync(config, {
          action: "write",
          databaseId: remote.databaseId,
          revision: remote.revision,
          reconciliation,
          db:
            batch.replaceRevision === undefined
              ? reconcileOfflineDB(sync.base, batch.db, remote.db, reviewed)
              : batch.db,
        });
      } else {
        response = await requestSync(config, {
          action: "join",
          db: batch.db,
          reconciliation,
        });
      }
      if ("conflict" in response) {
        remote = await readRemote(config, reconciliation);
        continue;
      }
      checkTarget(sync, target, response);
      remote = {
        ...response,
        db: parseImportedDB(JSON.stringify(response.db)),
      };
      if (await acceptRemote(prepared, remote, recovery)) return;
      // A subsequent pass publishes the latest status and can send newer edits.
    }
  });
}

async function archiveDB(db: LinkDB, prefix: string) {
  const raw = JSON.stringify(db);
  const hash = createHash("sha256").update(raw).digest("hex");
  const backups = join(environment.supportPath, "backups");
  await mkdir(backups, { recursive: true, mode: 0o700 });
  const filename = join(backups, `${prefix}-${hash}.json`);
  try {
    await stat(filename);
    return { hash, filename };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = join(backups, `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, raw, {
      mode: 0o600,
      flag: "wx",
    });
    // Publish complete backups without replacing an existing archive.
    await link(temporary, filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await unlink(temporary).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
  return { hash, filename };
}

async function recordSyncStatus(state: SyncState, lastSuccess: number) {
  const { hash } = await archiveDB(state.db, `revision-${state.revision}`);
  await writeFile(
    join(environment.supportPath, SYNC_STATUS_FILENAME),
    JSON.stringify({
      lastSuccess: new Date(lastSuccess).toISOString(),
      revision: state.revision,
      groups: state.db.groups.length,
      links: state.db.groups.reduce(
        (count, group) => count + group.links.length,
        0,
      ),
      hash,
    }),
    { mode: 0o600 },
  );
}

async function readLastSync(): Promise<number | undefined> {
  try {
    const raw = await readFile(
      join(environment.supportPath, SYNC_STATUS_FILENAME),
      "utf8",
    );
    const status: unknown = JSON.parse(raw);
    if (isRecord(status) && typeof status.lastSuccess === "string") {
      const timestamp = Date.parse(status.lastSuccess);
      if (Number.isFinite(timestamp)) return timestamp;
    }
  } catch {
    // A missing or damaged status file should not prevent using cached groups.
  }
}

function syncMinute(timestamp: number | undefined) {
  return timestamp === undefined
    ? undefined
    : Math.floor(timestamp / 60_000) * 60_000;
}

function refreshDB() {
  if (
    Date.now() < retryAfter ||
    (liveSyncStatus?.review && liveSyncStatus.review.preferShared === undefined)
  )
    return Promise.resolve();
  if (!pendingRefresh) {
    pendingRefresh = readDB()
      .catch(showLoadError)
      .finally(() => {
        pendingRefresh = undefined;
      });
  }
  return pendingRefresh;
}

export function useLinkDB() {
  const [db, setDb] = useState(liveDb);
  const [syncStatus, setSyncStatus] = useState(liveSyncStatus);
  const [isLoading, setIsLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    function onDatabaseChange() {
      setDb(liveDb);
      setSyncStatus(liveSyncStatus);
    }
    dbListeners.add(onDatabaseChange);
    // Catch up on a change published between render and subscription.
    onDatabaseChange();
    void enqueue(async () => {
      publishLocalState(await loadLocalState());
    })
      .catch(showLoadError)
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
          void refreshDB();
        }
      });
    if (!refreshTimer) {
      refreshTimer = setInterval(() => {
        void refreshDB();
      }, 5000);
    }
    return () => {
      cancelled = true;
      dbListeners.delete(onDatabaseChange);
      if (dbListeners.size === 0) {
        clearInterval(refreshTimer);
        refreshTimer = undefined;
      }
    };
  }, []);
  return { db, updateDB, isLoading, syncStatus };
}

export function updateDB(updater: (current: LinkDB) => LinkDB): Promise<void> {
  return enqueue(async () => {
    const state = await loadLocalState();
    const db = updater(state.db);
    if (!isDeepStrictEqual(db, state.db)) {
      let sync = state.sync;
      if (!sync) {
        // A bad sync configuration is reported by the refresh, independently
        // of whether a local edit could be stored.
        const config = await readSyncConfig(environment.supportPath).catch(
          () => null,
        );
        if (config) sync = { target: config.sshHost ?? "" };
      }
      await saveLocalState({
        ...state,
        db: parseImportedDB(JSON.stringify(db)),
        sync,
      });
    }
  }).then(() => {
    if (dbListeners.size) void refreshDB();
  });
}

export async function replaceDB(db: LinkDB, expected: LinkDB) {
  const config = await readSyncConfig(environment.supportPath);
  if (!config) {
    await updateDB((current) => {
      if (!isDeepStrictEqual(current, expected)) {
        throw new Error(
          "Your groups changed. Reopen Import Data before replacing them.",
        );
      }
      return db;
    });
    return;
  }

  const { syncStatus } = await readDBWithSyncStatus();
  if (syncStatus?.unavailable || syncStatus?.pending) {
    throw new Error(
      "Sync your pending changes before replacing the shared database.",
    );
  }
  await enqueue(async () => {
    const state = await loadLocalState();
    const sync = state.sync;
    if (
      !sync ||
      sync.revision === undefined ||
      hasPendingChanges(state) ||
      !isDeepStrictEqual(state.db, expected)
    ) {
      throw new Error(
        "Your groups changed. Reopen Import Data before replacing them.",
      );
    }
    await saveLocalState({
      ...state,
      sync: {
        ...sync,
        batch: { id: randomUUID(), db, replaceRevision: sync.revision },
      },
    });
  });
  const result = await readDBWithSyncStatus();
  if (result.syncStatus?.unavailable || result.syncStatus?.pending) {
    throw new Error(
      result.syncStatus.issue ??
        "The replacement is pending confirmation from the sync Mac.",
    );
  }
}

export async function resolveSyncReview(
  review: SyncReview,
  preferShared: boolean,
) {
  await enqueue(async () => {
    const state = await loadLocalState();
    const current = state.sync?.review;
    if (
      !state.sync ||
      !current ||
      current.batchId !== review.batchId ||
      current.revision !== review.revision
    ) {
      throw new Error("Sync conflicts changed. Open the review again.");
    }
    await saveLocalState({
      ...state,
      sync: { ...state.sync, review: { ...current, preferShared } },
    });
  });
  await readDBWithSyncStatus();
}

export async function readCachedGroup(
  groupId: string,
): Promise<LinkGroup | null | undefined> {
  // The saved snapshot is one value. Reading it need not wait for sync's lock.
  const current = await LocalStorage.getItem<string>(STATE_KEY);
  if (current) {
    try {
      const state = JSON.parse(current) as LocalState;
      const group = state.db.groups.find(({ id }) => id === groupId);
      if (group) return group;
      if (
        [state.sync?.base, state.sync?.batch?.db].some((db) =>
          db?.groups.some(({ id }) => id === groupId),
        )
      )
        return null; // A local deletion must not turn into a shared lookup.
      return undefined;
    } catch {
      return (await enqueue(loadLocalState)).db.groups.find(
        ({ id }) => id === groupId,
      );
    }
  }
  const raw = await LocalStorage.getItem<string>(STORAGE_KEY);
  return parseDB(raw).db.groups.find((group) => group.id === groupId);
}

export async function readDB(): Promise<LinkDB> {
  return (await readDBWithSyncStatus()).db;
}

export async function readDBWithSyncStatus(): Promise<{
  db: LinkDB;
  syncStatus?: SyncStatus;
}> {
  await enqueue(async () => publishLocalState(await loadLocalState()));
  let error: unknown;
  let configured = false;
  try {
    const config = await readSyncConfig(environment.supportPath);
    if (config) {
      configured = true;
      pendingSync ??= syncLocalChanges(config).finally(() => {
        pendingSync = undefined;
      });
      await pendingSync;
    }
    retryAfter = 0;
  } catch (failure) {
    error = failure;
    retryAfter = Date.now() + 30_000;
  }
  const state = await enqueue(loadLocalState);
  setLiveDb(state.db);
  const syncStatus: SyncStatus | undefined =
    configured || error || state.sync
      ? {
          configured: configured || !!error,
          unavailable: !!error,
          pending: hasPendingChanges(state),
          lastSuccess: syncMinute(state.sync?.lastSuccess),
          issue:
            error instanceof SyncNeedsAttention ? error.message : undefined,
          review: state.sync?.review,
          recovery: state.sync?.recovery,
        }
      : undefined;
  const notify =
    error &&
    !liveSyncStatus?.unavailable &&
    environment.launchType !== LaunchType.Background;
  setLiveSyncStatus(syncStatus);
  if (notify) {
    await showToast({
      style: Toast.Style.Failure,
      title: "Group sync unavailable",
      message: `Showing groups saved on this Mac. ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  return { db: state.db, syncStatus };
}

function showLoadError(error: unknown) {
  return showToast({
    style: Toast.Style.Failure,
    title: "Failed to load groups",
    message: error instanceof Error ? error.message : String(error),
  });
}

async function readLegacyDB(): Promise<LinkDB> {
  const raw = await LocalStorage.getItem<string>(STORAGE_KEY);
  const parsed = parseDB(raw);
  if (parsed.isValid || !parsed.hadValue) return parsed.db;

  const backupRaw = await LocalStorage.getItem<string>(BACKUP_STORAGE_KEY);
  const backupParsed = parseDB(backupRaw);

  if (backupParsed.isValid && backupParsed.hadValue && backupRaw) {
    await LocalStorage.setItem(STORAGE_KEY, backupRaw);
    try {
      await showToast({
        style: Toast.Style.Failure,
        title: "Data corrupted",
        message: "Recovered from the last backup.",
      });
    } catch {
      // Toast not available in background mode - silent recovery
    }
    return backupParsed.db;
  }

  await LocalStorage.setItem(STORAGE_KEY, DEFAULT_DB_RAW);
  try {
    await showToast({
      style: Toast.Style.Failure,
      title: "Data corrupted",
      message: "Reset to an empty database.",
    });
  } catch {
    // Toast not available in background mode - silent recovery
  }
  return DEFAULT_DB;
}
