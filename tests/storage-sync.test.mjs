import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const group = (id) => ({ id, title: id, browser: "", links: [] });
const db = (...groups) => ({ version: 1, groups });
const LaunchType = { UserInitiated: "userInitiated", Background: "background" };

async function mac(t, root, name, initial, options = {}) {
  const supportPath = join(root, options.supportName ?? name);
  mkdirSync(supportPath, { recursive: true });
  writeFileSync(join(supportPath, "sync-config.json"), "{}");
  const values =
    options.values ?? new Map([["link-groups-db", JSON.stringify(initial)]]);
  const transport = {};
  const toasts = [];
  const opened = [];
  const huds = [];
  const intervals = new Set();
  const cleanups = [];
  const key = "linkGroupsTest" + name;
  const launchType = options.background
    ? LaunchType.Background
    : LaunchType.UserInitiated;
  globalThis[key] = {
    transport,
    environment: { supportPath, launchType },
    LaunchType,
    LocalStorage: {
      getItem: async (key) => values.get(key),
      setItem: async (key, value) => {
        values.set(key, value);
      },
      removeItem: async (key) => {
        values.delete(key);
      },
    },
    Toast: { Style: { Failure: "failure" } },
    showToast: async (toast) => {
      if (launchType === LaunchType.Background) {
        throw new Error(
          "Toast API is not available when command is launched in background",
        );
      }
      toasts.push(toast);
    },
    open: async (url, browser) => {
      opened.push({ url, browser });
    },
    showHUD: async (title) => {
      huds.push(title);
    },
    useEffect: (effect) => {
      cleanups.push(effect());
    },
    useState: (initial) => [initial, () => {}],
    setInterval: (callback) => {
      intervals.add(callback);
      return callback;
    },
    clearInterval: (callback) => {
      intervals.delete(callback);
    },
  };
  t.after(() => {
    cleanups.forEach((cleanup) => cleanup());
    delete globalThis[key];
  });
  const output = join(root, name + ".cjs");
  await build({
    entryPoints: [
      resolve(
        options.background ? "src/open-link-group.ts" : "src/lib/storage.ts",
      ),
    ],
    outfile: output,
    bundle: true,
    platform: "node",
    format: "cjs",
    define: {
      setInterval: `globalThis.${key}.setInterval`,
      clearInterval: `globalThis.${key}.clearInterval`,
    },
    plugins: [
      {
        name: "isolated-mac-environment",
        setup(build) {
          build.onResolve({ filter: /^@raycast\/api$/ }, () => ({
            path: "raycast",
            namespace: "test",
          }));
          build.onLoad({ filter: /.*/, namespace: "test" }, () => ({
            contents: `const mock = globalThis[${JSON.stringify(key)}]; export const {environment, LaunchType, LocalStorage, Toast, showToast, open, showHUD} = mock;`,
          }));
          build.onResolve({ filter: /^react$/ }, () => ({
            path: "react",
            namespace: "test-react",
          }));
          build.onLoad({ filter: /.*/, namespace: "test-react" }, () => ({
            contents: `export const {useEffect, useState} = globalThis[${JSON.stringify(key)}];`,
          }));
          build.onLoad({ filter: /sync-server\.ts$/ }, (args) => ({
            contents: readFileSync(args.path, "utf8")
              .replace(
                'Path.home() / "Library/Application Support/Link Groups Sync"',
                `Path(${JSON.stringify(join(root, "shared"))})`,
              )
              .replace(
                "request = json.load(sys.stdin)",
                'with (root / "requests.log").open("a") as requests:\n    requests.write("request\\n")\nrequest = json.load(sys.stdin)',
              )
              .replace(
                "\n    print(json.dumps(visible_state(state, check_receipt)))\n",
                '\n    if request.get("reconciliation") and (root / "lose-response").exists():\n        (root / "lose-response").unlink()\n        sys.exit("simulated lost response")\n    print(json.dumps(visible_state(state, check_receipt)))\n',
              ),
            loader: "ts",
          }));
          build.onLoad({ filter: /\/sync\.ts$/ }, (args) => ({
            contents: readFileSync(args.path, "utf8")
              .replace(
                "export function requestSync(",
                "export async function requestSync(",
              )
              .replace(
                "  const command = config.sshHost",
                `  await globalThis[${JSON.stringify(key)}].transport.beforeSync?.(request);\n  const command = config.sshHost`,
              ),
            loader: "ts",
          }));
        },
      },
    ],
  });
  return {
    ...require(output),
    values,
    toasts,
    opened,
    huds,
    supportPath,
    intervals,
    transport,
  };
}

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), "link-groups-storage-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("the storage adapter synchronizes groups, links, concurrent edits and deletions in both directions", async (t) => {
  const root = directory(t);
  const book = await mac(t, root, "book", db(group("book")));
  const mini = await mac(t, root, "mini", db(group("mini")));
  await book.readDB();
  assert.equal((await mini.readDB()).groups.length, 2);
  await Promise.all([
    book.updateDB((current) => db(...current.groups, group("book-added"))),
    mini.updateDB((current) => db(...current.groups, group("mini-added"))),
  ]);
  await Promise.all([book.readDB(), mini.readDB()]);
  assert.deepEqual(await book.readDB(), await mini.readDB());
  const backupFiles = readdirSync(join(book.supportPath, "backups"));
  assert.ok(backupFiles.length > 1);
  const originalBackup = JSON.parse(
    readFileSync(
      join(
        book.supportPath,
        "backups",
        backupFiles.find((name) => name.startsWith("revision-0-")),
      ),
      "utf8",
    ),
  );
  assert.deepEqual(originalBackup, db(group("book")));
  const bookStatus = JSON.parse(
    readFileSync(join(book.supportPath, "sync-status.json"), "utf8"),
  );
  const miniStatus = JSON.parse(
    readFileSync(join(mini.supportPath, "sync-status.json"), "utf8"),
  );
  assert.equal(bookStatus.hash, miniStatus.hash);
  assert.equal(bookStatus.revision, miniStatus.revision);
  await mini.updateDB((current) =>
    db(
      ...current.groups.map((g) =>
        g.id === "book-added"
          ? {
              ...g,
              title: "Edited on mini",
              links: [
                { id: "link", title: "Example", url: "https://example.com/" },
              ],
            }
          : g,
      ),
    ),
  );
  await mini.readDB();
  const observed = (await book.readDB()).groups.find(
    (g) => g.id === "book-added",
  );
  assert.equal(observed.title, "Edited on mini");
  assert.equal(observed.links.length, 1);
  await book.updateDB((current) =>
    db(...current.groups.filter((g) => g.id !== "mini-added")),
  );
  await book.readDB();
  assert.equal(
    (await mini.readDB()).groups.some((g) => g.id === "mini-added"),
    false,
  );
  assert.deepEqual(await book.readDB(), await mini.readDB());
  await book.replaceDB(originalBackup, await book.readDB());
  assert.deepEqual(await mini.readDB(), originalBackup);
});

test("overlapping automatic refreshes share one request instead of accumulating", async (t) => {
  const root = directory(t);
  const book = await mac(t, root, "polling", db(group("keep")));
  book.useLinkDB();
  book.useLinkDB();
  assert.equal(book.intervals.size, 1);
  for (let tick = 0; tick < 20; tick++) {
    for (const callback of book.intervals) callback();
  }
  await book.readDB();
  const requests = readFileSync(join(root, "shared", "requests.log"), "utf8")
    .trim()
    .split("\n");
  assert.equal(requests.length, 1);
});

test("a local edit survives a sync outage and a command restart", async (t) => {
  const root = directory(t);
  const initial = db(group("keep"));
  const book = await mac(t, root, "bookOffline", initial);
  await book.readDB();
  book.transport.beforeSync = () => {
    throw new Error("Simulated sync outage");
  };

  const edited = db(group("keep"), group("offline"));
  await book.updateDB(() => edited);
  const restarted = await mac(t, root, "restartOffline", initial, {
    supportName: "bookOffline",
    values: book.values,
  });
  restarted.transport.beforeSync = book.transport.beforeSync;
  const result = await restarted.readDBWithSyncStatus();
  assert.deepEqual(result.db, edited);
  assert.equal(result.syncStatus?.pending, true);
  assert.equal(result.syncStatus?.unavailable, true);

  delete restarted.transport.beforeSync;
  assert.equal(
    (await restarted.readDBWithSyncStatus()).syncStatus?.pending,
    false,
  );
  const otherMac = await mac(t, root, "otherOffline", initial);
  assert.deepEqual(await otherMac.readDB(), edited);
});

test("an offline URL conflict is reviewable after restarting and preserves independent edits", async (t) => {
  const root = directory(t);
  const initial = db({
    ...group("keep"),
    links: [
      { id: "link", title: "Original", url: "https://example.com/original" },
    ],
  });
  const book = await mac(t, root, "conflictBook", initial);
  const mini = await mac(t, root, "conflictMini", initial);
  await book.readDB();
  await mini.readDB();
  const localURL = "https://example.com/local";
  const sharedURL = "https://example.com/shared";
  await book.updateDB(() =>
    db(
      {
        ...initial.groups[0],
        links: [{ ...initial.groups[0].links[0], url: localURL }],
      },
      group("local-addition"),
    ),
  );
  await mini.updateDB(() =>
    db({
      ...initial.groups[0],
      links: [
        {
          ...initial.groups[0].links[0],
          title: "Remote title",
          url: sharedURL,
        },
      ],
    }),
  );
  await mini.readDB();

  const blocked = await book.readDBWithSyncStatus();
  assert.equal(blocked.syncStatus?.pending, true);
  assert.deepEqual(blocked.syncStatus?.review?.conflicts, [
    { field: "keep · Original · URL", local: localURL, shared: sharedURL },
  ]);
  assert.equal(blocked.db.groups[0].links[0].url, localURL);
  assert.equal((await mini.readDB()).groups[0].links[0].url, sharedURL);
  const restarted = await mac(t, root, "conflictRestart", initial, {
    supportName: "conflictBook",
    values: book.values,
  });
  const { syncStatus } = await restarted.readDBWithSyncStatus();
  assert.deepEqual(syncStatus?.review, blocked.syncStatus.review);
  await restarted.resolveSyncReview(syncStatus.review, true);
  const shared = await mini.readDB();
  assert.deepEqual(shared.groups[0].links, [
    { id: "link", title: "Remote title", url: sharedURL },
  ]);
  assert.ok(shared.groups.some(({ id }) => id === "local-addition"));
  const final = await restarted.readDBWithSyncStatus();
  assert.equal(final.syncStatus?.review, undefined);
  assert.equal(final.syncStatus?.pending, false);
  assert.deepEqual(final.db, shared);
});

test("a shared replacement cannot erase changes made after its confirmed revision", async (t) => {
  const root = directory(t);
  const initial = db(group("keep"));
  const book = await mac(t, root, "replaceBook", initial);
  const mini = await mac(t, root, "replaceMini", initial);
  await book.readDB();
  await mini.readDB();
  const remote = db(group("keep"), group("remote"));
  book.transport.beforeSync = async (request) => {
    if (request.action === "write") {
      delete book.transport.beforeSync;
      await mini.updateDB(() => remote);
      await mini.readDB();
    }
  };
  await assert.rejects(
    book.replaceDB(db(group("replace")), initial),
    /Shared groups changed/,
  );
  assert.deepEqual(await mini.readDB(), remote);
  assert.deepEqual(await book.readDB(), remote);
});

test("a failed transport preserves cached data and reports the outage", async (t) => {
  const root = directory(t);
  const book = await mac(t, root, "offline", db(group("keep")));
  await book.readDB();
  const { lastSuccess } = JSON.parse(
    readFileSync(join(book.supportPath, "sync-status.json"), "utf8"),
  );
  writeFileSync(
    join(book.supportPath, "sync-config.json"),
    JSON.stringify({
      sshHost: "unreachable.invalid",
      tailscalePath: "/nonexistent/link-groups-test",
    }),
  );
  const result = await book.readDBWithSyncStatus();
  assert.deepEqual(result.db, db(group("keep")));
  assert.equal(result.syncStatus?.unavailable, true);
  assert.equal(result.syncStatus?.pending, false);
  assert.equal(
    result.syncStatus?.lastSuccess,
    Math.floor(Date.parse(lastSuccess) / 60_000) * 60_000,
  );
  assert.equal(book.toasts.at(-1).title, "Group sync unavailable");
  writeFileSync(join(book.supportPath, "sync-config.json"), "{}");
  assert.deepEqual(await book.readDB(), db(group("keep")));
  await book.updateDB((current) => db(...current.groups, group("reconnected")));
  assert.deepEqual(
    await book.readDB(),
    db(group("keep"), group("reconnected")),
  );
});

test("a background Quicklink opens cached links in saved order without syncing", async (t) => {
  const root = directory(t);
  const urls = ["https://example.com/z", "https://example.com/a"];
  const browser = "com.apple.Safari";
  const cachedGroup = {
    ...group("cached"),
    browser,
    links: urls.map((url) => ({ id: url, title: url, url })),
  };
  const quicklink = await mac(t, root, "background", db(cachedGroup), {
    background: true,
  });
  let syncAttempts = 0;
  quicklink.transport.beforeSync = () => {
    syncAttempts++;
    throw new Error("Simulated sync outage");
  };

  await quicklink.default({
    arguments: { groupId: cachedGroup.id },
    launchType: LaunchType.Background,
  });

  assert.equal(syncAttempts, 0);
  assert.deepEqual(
    quicklink.opened,
    urls.map((url) => ({ url, browser })),
  );
  assert.deepEqual(quicklink.huds, ["Opened 2 links"]);
});

test("a background Quicklink syncs when its group is missing locally", async (t) => {
  const root = directory(t);
  const url = "https://example.com/remote";
  const remoteGroup = {
    ...group("remote"),
    links: [{ id: "link", title: "Remote link", url }],
  };
  const otherMac = await mac(t, root, "remote", db(remoteGroup));
  await otherMac.readDB();
  const quicklink = await mac(t, root, "background", db(), {
    background: true,
  });
  const props = {
    arguments: { groupId: remoteGroup.id },
    launchType: LaunchType.Background,
  };

  quicklink.transport.beforeSync = () => {
    throw new Error("Simulated sync outage");
  };
  await quicklink.default(props);
  assert.deepEqual(quicklink.opened, []);
  assert.deepEqual(quicklink.huds, ["Group unavailable. Sync failed."]);

  delete quicklink.transport.beforeSync;
  await quicklink.default(props);
  assert.deepEqual(quicklink.opened, [{ url, browser: undefined }]);
  await quicklink.default({
    ...props,
    arguments: { groupId: "missing" },
  });
  assert.deepEqual(quicklink.huds, [
    "Group unavailable. Sync failed.",
    "Opened 1 link",
    "Group not found",
  ]);
});

test("a background Quicklink respects a pending local deletion without contacting the host", async (t) => {
  const root = directory(t);
  const initial = db({
    ...group("keep"),
    links: [{ id: "link", title: "Local link", url: "https://example.com" }],
  });
  const book = await mac(t, root, "deletedBook", initial);
  await book.readDB();
  await book.updateDB(() => db());
  const quicklink = await mac(t, root, "deletedQuicklink", initial, {
    supportName: "deletedBook",
    values: book.values,
    background: true,
  });
  let calls = 0;
  quicklink.transport.beforeSync = () => calls++;
  await quicklink.default({
    arguments: { groupId: "keep" },
    launchType: LaunchType.Background,
  });
  assert.equal(calls, 0);
  assert.deepEqual(quicklink.opened, []);
  assert.deepEqual(quicklink.huds, ["Group not found"]);
});

test("a corrupt shared database cannot erase the local cache", async (t) => {
  const root = directory(t);
  const book = await mac(t, root, "corruption", db(group("keep")));
  await book.readDB();
  writeFileSync(join(root, "shared", "database.json"), "broken");
  assert.deepEqual(await book.readDB(), db(group("keep")));
  assert.match(book.toasts.at(-1).message, /shared database is damaged/);
  assert.doesNotMatch(book.toasts.at(-1).message, /Traceback/);
  const edited = db(group("keep"), group("pending"));
  await book.updateDB(() => edited);
  assert.deepEqual(await book.readDB(), edited);
  assert.equal(
    readFileSync(join(root, "shared", "database.json"), "utf8"),
    "broken",
  );
});

test("edits made while sync is switched off are merged when it is restored", async (t) => {
  const root = directory(t);
  const book = await mac(t, root, "book", db(group("shared")));
  const mini = await mac(t, root, "mini", db(group("shared")));
  await book.readDB();
  await mini.readDB();
  const config = join(book.supportPath, "sync-config.json");
  rmSync(config);
  await book.updateDB((current) => db(...current.groups, group("offline")));
  await mini.updateDB((current) => db(...current.groups, group("remote")));
  await mini.readDB();
  writeFileSync(config, "{}");
  assert.deepEqual((await book.readDB()).groups.map((g) => g.id).sort(), [
    "offline",
    "remote",
    "shared",
  ]);
  assert.deepEqual(await mini.readDB(), await book.readDB());
});

test("an unreadable sync configuration is reported by name", async (t) => {
  const root = directory(t);
  const book = await mac(t, root, "config", db(group("keep")));
  writeFileSync(join(book.supportPath, "sync-config.json"), "{not json");
  assert.deepEqual(await book.readDB(), db(group("keep")));
  assert.match(
    book.toasts.at(-1).message,
    /Invalid Link Groups sync configuration/,
  );
});

test("equivalent transport settings preserve pending offline edits", async (t) => {
  const root = directory(t);
  const initial = db(group("keep"), group("remove"));
  const book = await mac(t, root, "book", initial);
  const mini = await mac(t, root, "mini", initial);
  await book.readDB();
  await mini.readDB();
  const config = join(book.supportPath, "sync-config.json");
  rmSync(config);
  await book.updateDB(() => db({ ...group("keep"), title: "Offline title" }));
  await mini.updateDB((current) => db(group("remote"), ...current.groups));
  await mini.readDB();
  writeFileSync(
    config,
    JSON.stringify({ tailscalePath: "/usr/local/bin/tailscale" }),
  );
  const expected = db(group("remote"), {
    ...group("keep"),
    title: "Offline title",
  });
  assert.deepEqual(await book.readDB(), expected);
  assert.deepEqual(await mini.readDB(), expected);
});

test("a replaced shared database cannot receive another database's pending edits", async (t) => {
  const root = directory(t);
  const initial = db(group("keep"), group("remove"));
  const book = await mac(t, root, "book", initial);
  await book.readDB();
  const cached = db({ ...group("keep"), title: "Offline title" });
  await book.updateDB(() => cached);
  const file = join(root, "shared", "database.json");
  const oldState = readFileSync(file, "utf8");
  const changed = {
    ...JSON.parse(oldState),
    databaseId: "different",
    db: db(group("elsewhere")),
  };
  writeFileSync(file, JSON.stringify(changed));
  const blocked = await book.readDBWithSyncStatus();
  assert.deepEqual(blocked.db, cached);
  assert.equal(blocked.syncStatus?.pending, true);
  assert.match(blocked.syncStatus?.issue, /sync database changed/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), changed);
  writeFileSync(file, oldState);
  assert.deepEqual(await book.readDB(), cached);
});

test("restoring sync applies offline edits without resurrecting remote deletions", async (t) => {
  const root = directory(t);
  const link = (id) => ({ id, title: id, url: `https://example.com/${id}` });
  const initial = db(
    {
      ...group("keep"),
      links: [link("local-delete"), link("remote-delete"), link("keep")],
    },
    group("remote-delete"),
    group("local-delete"),
    group("remote-edit"),
  );
  const book = await mac(t, root, "book", initial);
  const mini = await mac(t, root, "mini", initial);
  await book.readDB();
  await mini.readDB();
  const config = join(book.supportPath, "sync-config.json");
  rmSync(config);
  await book.updateDB((current) =>
    db(...current.groups.filter((g) => g.id !== "local-delete")),
  );
  await book.updateDB((current) =>
    db(
      group("offline"),
      ...current.groups.map((g) =>
        g.id === "keep"
          ? {
              ...g,
              title: "Offline title",
              links: [
                link("offline"),
                ...g.links.filter((l) => l.id !== "local-delete"),
              ],
            }
          : g,
      ),
    ),
  );
  await mini.updateDB((current) =>
    db(
      group("remote"),
      ...current.groups
        .filter((g) => g.id !== "remote-delete")
        .map((g) =>
          g.id === "keep"
            ? {
                ...g,
                browser: "com.apple.Safari",
                links: [
                  link("remote"),
                  ...g.links.filter((l) => l.id !== "remote-delete"),
                ],
              }
            : g.id === "remote-edit"
              ? { ...g, title: "Remote title" }
              : g,
        ),
    ),
  );
  await mini.readDB();
  const expected = db(
    group("remote"),
    group("offline"),
    {
      ...group("keep"),
      title: "Offline title",
      browser: "com.apple.Safari",
      links: [link("remote"), link("offline"), link("keep")],
    },
    { ...group("remote-edit"), title: "Remote title" },
  );
  writeFileSync(config, "{}");
  // An unsuccessful reconnection must leave the pending offline changes intact.
  const sharedFile = join(root, "shared", "database.json");
  const shared = readFileSync(sharedFile, "utf8");
  writeFileSync(sharedFile, "broken");
  assert.ok((await book.readDB()).groups.some((g) => g.id === "offline"));
  writeFileSync(sharedFile, shared);
  assert.deepEqual(await book.readDB(), expected);
  const receivedBackup = readdirSync(join(book.supportPath, "backups")).find(
    (name) => name.startsWith(`revision-${JSON.parse(shared).revision}-`),
  );
  assert.ok(receivedBackup);
  assert.deepEqual(
    JSON.parse(
      readFileSync(join(book.supportPath, "backups", receivedBackup), "utf8"),
    ),
    JSON.parse(shared).db,
  );
  assert.deepEqual(await mini.readDB(), expected);
  await mini.updateDB((current) =>
    db(...current.groups.filter((g) => g.id !== "offline")),
  );
  await mini.readDB();
  assert.ok(!(await book.readDB()).groups.some((g) => g.id === "offline"));
});

test("legacy cache corruption cannot publish automatic recovery as shared deletions", async (t) => {
  for (const damage of ["both", "backup", "partial", "missing"]) {
    await t.test(damage, async (t) => {
      const root = directory(t);
      const initial = db(group("keep"), group("also-keep"));
      const seed = await mac(t, root, "seed", initial);
      await seed.readDB();
      const values = new Map([
        ["link-groups-sync-joined", "{}"],
        ["link-groups-db-backup", JSON.stringify(initial)],
        [
          "link-groups-sync-offline-base",
          JSON.stringify({
            db: initial,
            reconciliation: { clientId: "book", id: "offline" },
          }),
        ],
      ]);
      const book = await mac(t, root, "book", initial, { values });
      book.values.set("link-groups-db", "broken");
      if (damage === "both") book.values.set("link-groups-db-backup", "broken");
      if (damage === "partial")
        book.values.set(
          "link-groups-db",
          JSON.stringify(db({ id: "keep", links: [] })),
        );
      if (damage === "missing") book.values.delete("link-groups-db");
      assert.deepEqual(await book.readDB(), initial);
      assert.deepEqual(
        JSON.parse(readFileSync(join(root, "shared", "database.json"), "utf8"))
          .db,
        initial,
      );
    });
  }
});

test("a lost reconciliation response cannot replay acknowledged edits over later remote changes", async (t) => {
  const root = directory(t);
  const book = await mac(t, root, "book", db(group("keep")));
  const mini = await mac(t, root, "mini", db(group("keep")));
  await book.readDB();
  await mini.readDB();
  const config = join(book.supportPath, "sync-config.json");
  rmSync(config);
  await book.updateDB((current) => db(group("offline"), ...current.groups));
  writeFileSync(config, "{}");
  writeFileSync(join(root, "shared", "lose-response"), "");
  const cached = await book.readDB();
  assert.match(book.toasts.at(-1).message, /simulated lost response/);
  assert.deepEqual(
    (await mini.readDB()).groups.map((g) => g.id),
    ["offline", "keep"],
  );
  await mini.updateDB(() => db({ ...group("keep"), title: "Remote title" }));
  await mini.readDB();
  // More local work after the unknown outcome must be sent as a new operation.
  rmSync(config);
  await book.updateDB(() => db(group("later"), ...cached.groups));
  writeFileSync(config, "{}");
  const expected = db(group("later"), {
    ...group("keep"),
    title: "Remote title",
  });
  assert.deepEqual(await book.readDB(), expected);
  assert.deepEqual(await mini.readDB(), expected);
});

test("a migrated legacy batch keeps its receipt when newer edits are pending", async (t) => {
  const root = directory(t);
  const initial = db(group("keep"));
  const seed = await mac(t, root, "legacySeed", initial);
  await seed.readDB();
  const file = join(root, "shared", "database.json");
  const remote = {
    ...JSON.parse(readFileSync(file, "utf8")),
    revision: 2,
    reconciliations: { legacyClient: ["legacyReceipt"] },
    db: db({ ...group("keep"), title: "Latest shared title" }),
  };
  writeFileSync(file, JSON.stringify(remote));
  const acknowledged = db(group("keep"), group("acknowledged-and-deleted"));
  const local = db(...acknowledged.groups, group("newer-local"));
  const book = await mac(t, root, "legacyBook", local, {
    values: new Map([
      ["link-groups-db", JSON.stringify(local)],
      ["link-groups-sync-joined", "{}"],
      [
        "link-groups-sync-offline-base",
        JSON.stringify({
          db: initial,
          local: acknowledged,
          reconciliation: { clientId: "legacyClient", id: "legacyReceipt" },
        }),
      ],
    ]),
  });
  const expected = db(...remote.db.groups, group("newer-local"));
  assert.deepEqual(await book.readDB(), expected);
  assert.deepEqual(await seed.readDB(), expected);
});

test("corrupt offline metadata is archived and cannot block sync or recovery imports", async (t) => {
  for (const damage of ["{broken", "null", '{"db":{},"reconciliation":{}}']) {
    await t.test(damage, async (t) => {
      const root = directory(t);
      const initial = db(group("keep"));
      const seed = await mac(t, root, "seed", initial);
      await seed.readDB();
      const cached = db(group("offline"), group("keep"));
      const book = await mac(t, root, "book", cached, {
        values: new Map([
          ["link-groups-db", JSON.stringify(cached)],
          ["link-groups-sync-joined", "{}"],
          ["link-groups-sync-offline-base", damage],
        ]),
      });
      assert.deepEqual(await book.readDB(), initial);
      const backup = readdirSync(join(book.supportPath, "backups")).find(
        (name) => name.startsWith("offline-recovery-"),
      );
      assert.ok(backup);
      const recovered = book.parseImportedDB(
        readFileSync(join(book.supportPath, "backups", backup), "utf8"),
      );
      assert.deepEqual(recovered, cached);
      assert.equal(book.toasts.at(-1).title, "Offline sync state recovered");
      await book.updateDB(() => recovered);
      assert.deepEqual(await book.readDB(), cached);
    });
  }
});

test(
  "overlapping command runtimes serialize offline snapshots and release the lock after failures",
  { timeout: 10000 },
  async (t) => {
    const root = directory(t);
    const book = await mac(t, root, "book", db(group("keep")));
    const mini = await mac(t, root, "mini", db(group("keep")));
    await book.readDB();
    await mini.readDB();
    const config = join(book.supportPath, "sync-config.json");
    rmSync(config);
    await book.updateDB(() => db({ ...group("keep"), title: "offline-1" }));
    writeFileSync(config, "{}");
    writeFileSync(join(root, "shared", "lose-response"), "");
    await book.readDB();
    assert.match(book.toasts.at(-1).message, /simulated lost response/);
    rmSync(config);
    await book.updateDB(() => db({ ...group("keep"), title: "offline-2" }));
    writeFileSync(config, "{}");
    const quicklink = await mac(t, root, "quicklink", db(), {
      supportName: "book",
      values: book.values,
    });
    let release, started;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const reached = new Promise((resolve) => {
      started = resolve;
    });
    t.after(() => release());
    let first = true;
    book.transport.beforeSync = async (request) => {
      if (request.reconciliation && first) {
        first = false;
        started();
        await held;
      }
    };
    const delayed = book.readDB();
    await reached;
    let quicklinkRequests = 0;
    quicklink.transport.beforeSync = () => {
      quicklinkRequests++;
    };
    const waiting = quicklink.readDB();
    await quicklink.updateDB((current) =>
      db(...current.groups, group("during-sync")),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(quicklinkRequests, 0);
    release();
    assert.equal((await delayed).groups[0].title, "offline-2");
    assert.deepEqual(
      (await waiting).groups.map(({ id }) => id),
      ["keep", "during-sync"],
    );
    await mini.readDB();
    await mini.updateDB((current) =>
      db(
        { ...current.groups[0], title: "remote-3" },
        ...current.groups.slice(1),
      ),
    );
    await mini.readDB();
    assert.equal((await book.readDB()).groups[0].title, "remote-3");
    assert.equal((await mini.readDB()).groups[0].title, "remote-3");
    await assert.rejects(
      book.updateDB(() => {
        throw new Error("updater failed");
      }),
      /updater failed/,
    );
    assert.equal((await quicklink.readDB()).groups[0].title, "remote-3");
  },
);
