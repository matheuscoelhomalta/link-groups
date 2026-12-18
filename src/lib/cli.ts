import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { text as readStream } from "node:stream/consumers";
import { readSyncConfig, requestSync } from "./sync";
import type { SyncConfig } from "./sync";
import { BROWSER_OPTIONS } from "./types";
import type { Browser, LinkDB, LinkGroup, LinkItem } from "./types";
import { normalizeUrl, titleFromUrl } from "./url-utils";

const USAGE = `Usage: link-groups <command> [arguments] [--dry-run] [--expect-revision <n>]

  list                                   Groups with link counts
  show <group>                           One group with its links
  add-group <title> [--browser <browser>]
  rename-group <group> <title>
  set-browser <group> <browser>
  delete-group <group>
  add-links <group> <url>... [--title <title>]
  edit-link <group> <link> [--title <title>] [--url <url>]
  delete-links <group> <link>...
  apply                                  Run a JSON array of operations from stdin as one write

<group> is a group ID or title; <link> is a link ID, URL, or title.
<browser> is "default", a browser name, or a macOS bundle ID.
New links go to the top of the group in the order given.
--expect-revision refuses to write unless the database is still at that revision.

apply takes the write commands as objects with named fields, all applied or none:
  [{"op": "add-group", "title": "Reading", "browser": "Safari"},
   {"op": "add-links", "group": "Reading",
    "links": ["https://a.com", {"url": "https://b.com", "title": "B"}]},
   {"op": "edit-link", "group": "Work", "link": "Docs", "title": "Docs v2"},
   {"op": "delete-links", "group": "Work", "links": ["https://old.com"]}]
Fields: add-group title [browser]; rename-group group title; set-browser group browser;
delete-group group; add-links group links; edit-link group link [title] [url];
delete-links group links.

Errors are JSON on stderr: {"error": {"code", "message", ...}}.`;

/** An error with a stable code that agents can act on. */
export class CliError extends Error {
  // Plain fields, because Node's type stripping rejects parameter properties.
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function formatError(error: unknown) {
  const { code, message, details } =
    error instanceof CliError
      ? error
      : {
          code: "error",
          message: error instanceof Error ? error.message : String(error),
          details: {},
        };
  return JSON.stringify({ error: { code, message, ...details } }, null, 2);
}

type Parsed = {
  command: string;
  args: string[];
  options: Record<string, string>;
  dryRun: boolean;
  expectRevision?: number;
};

type LinkInput = { url: string; title?: string };

export type Operation =
  | { op: "add-group"; title: string; browser?: string }
  | { op: "rename-group"; group: string; title: string }
  | { op: "set-browser"; group: string; browser: string }
  | { op: "delete-group"; group: string }
  | { op: "add-links"; group: string; links: LinkInput[] }
  | {
      op: "edit-link";
      group: string;
      link: string;
      title?: string;
      url?: string;
    }
  | { op: "delete-links"; group: string; links: string[] };

// Each field maps to whether it is required.
const OPERATION_FIELDS: Record<Operation["op"], Record<string, boolean>> = {
  "add-group": { title: true, browser: false },
  "rename-group": { group: true, title: true },
  "set-browser": { group: true, browser: true },
  "delete-group": { group: true },
  "add-links": { group: true, links: true },
  "edit-link": { group: true, link: true, title: false, url: false },
  "delete-links": { group: true, links: true },
};

type Change = {
  db: LinkDB;
  before: LinkGroup | null;
  after: LinkGroup | null;
  skipped?: string[];
};

function parse(argv: string[]): Parsed {
  const [command = "help", ...rest] = argv;
  const args: string[] = [];
  const options: Record<string, string> = {};
  let dryRun = false;
  for (let index = 0; index < rest.length; index++) {
    const value = rest[index];
    if (value === "--dry-run") dryRun = true;
    else if (
      ["--browser", "--title", "--url", "--expect-revision"].includes(value)
    ) {
      const option = rest[++index];
      if (option === undefined) {
        throw new CliError("usage", `${value} needs a value.`);
      }
      options[value.slice(2)] = option;
    } else if (value.startsWith("--"))
      throw new CliError("usage", `Unknown option ${value}.`);
    else args.push(value);
  }
  const { "expect-revision": revision, ...commandOptions } = options;
  if (revision !== undefined && !/^\d+$/.test(revision)) {
    throw new CliError("usage", "--expect-revision needs a revision number.");
  }
  return {
    command,
    args,
    options: commandOptions,
    dryRun,
    expectRevision: revision === undefined ? undefined : Number(revision),
  };
}

function expectArgs(parsed: Parsed, count: number, variadic = false) {
  if (parsed.args.length < count || (!variadic && parsed.args.length > count)) {
    throw new CliError(
      "usage",
      `Wrong arguments for ${parsed.command}.\n\n${USAGE}`,
    );
  }
}

function fromArgs(parsed: Parsed): Operation {
  const { command, args, options } = parsed;
  switch (command) {
    case "add-group":
      expectArgs(parsed, 1);
      return { op: command, title: args[0], browser: options.browser };
    case "rename-group":
      expectArgs(parsed, 2);
      return { op: command, group: args[0], title: args[1] };
    case "set-browser":
      expectArgs(parsed, 2);
      return { op: command, group: args[0], browser: args[1] };
    case "delete-group":
      expectArgs(parsed, 1);
      return { op: command, group: args[0] };
    case "add-links":
      expectArgs(parsed, 2, true);
      if (options.title !== undefined && args.length !== 2) {
        throw new CliError(
          "usage",
          "--title can only be used with a single URL; use apply for several titled links.",
        );
      }
      return {
        op: command,
        group: args[0],
        links: args.slice(1).map((url) => ({ url, title: options.title })),
      };
    case "edit-link":
      expectArgs(parsed, 2);
      return {
        op: command,
        group: args[0],
        link: args[1],
        title: options.title,
        url: options.url,
      };
    case "delete-links":
      expectArgs(parsed, 2, true);
      return { op: command, group: args[0], links: args.slice(1) };
    default:
      throw new CliError("usage", `Unknown command "${command}".\n\n${USAGE}`);
  }
}

function fromJson(raw: unknown, index: number): Operation {
  const fail = (message: string) =>
    new CliError("invalid", `Operation ${index + 1}: ${message}`, {
      operation: index + 1,
    });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw fail("must be an object.");
  }
  const { op, ...fields } = raw as Record<string, unknown>;
  if (typeof op !== "string" || !Object.hasOwn(OPERATION_FIELDS, op)) {
    throw fail(`unknown op ${JSON.stringify(op)}.`);
  }
  const spec = OPERATION_FIELDS[op as Operation["op"]];
  for (const key of Object.keys(fields)) {
    if (!Object.hasOwn(spec, key)) throw fail(`unknown field "${key}".`);
  }
  for (const [key, required] of Object.entries(spec)) {
    const value = fields[key];
    if (value === undefined) {
      if (required) throw fail(`${op} needs "${key}".`);
    } else if (key === "links") {
      if (!Array.isArray(value) || value.length === 0) {
        throw fail(`"links" must be a non-empty array.`);
      }
      fields.links = value.map((link: unknown) => {
        if (typeof link === "string") {
          return op === "add-links" ? { url: link } : link;
        }
        if (op === "add-links" && link && typeof link === "object") {
          const { url, title, ...extra } = link as Record<string, unknown>;
          if (
            typeof url === "string" &&
            (title === undefined || typeof title === "string") &&
            Object.keys(extra).length === 0
          ) {
            return { url, title };
          }
        }
        throw fail(
          op === "add-links"
            ? `each link must be a URL or {"url", "title"}.`
            : "each link must be a link ID, URL, or title.",
        );
      });
    } else if (typeof value !== "string") {
      throw fail(`"${key}" must be a string.`);
    }
  }
  return { op, ...fields } as Operation;
}

function parseOperations(input: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(input);
  } catch {
    throw new CliError("invalid", "apply expects a JSON array on stdin.");
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new CliError("invalid", "apply expects a non-empty JSON array.");
  }
  return raw.map(fromJson);
}

function text(value: string, label: string) {
  const trimmed = value.trim();
  if (!trimmed) throw new CliError("invalid", `${label} cannot be empty.`);
  return trimmed;
}

function browser(value: string): Browser {
  const wanted = value.trim().toLowerCase();
  if (wanted === "default") return "";
  const option = BROWSER_OPTIONS.find(
    ({ value: id, title }) =>
      id.toLowerCase() === wanted || title.toLowerCase() === wanted,
  );
  if (!option) {
    const names = BROWSER_OPTIONS.map(({ title }) => title).join(", ");
    throw new CliError(
      "invalid",
      `Unknown browser "${value}". Use default or: ${names}.`,
    );
  }
  return option.value;
}

function url(value: string) {
  const normalized = normalizeUrl(value);
  if (!normalized) {
    throw new CliError("invalid", `Invalid http(s) URL: ${value}`);
  }
  return normalized;
}

function findOne<T>(
  items: T[],
  matches: (item: T) => boolean,
  kind: string,
  ref: string,
  describe: (item: T) => Record<string, string>,
) {
  const found = items.filter(matches);
  if (found.length === 1) return found[0];
  if (found.length === 0) {
    throw new CliError("not_found", `${kind} not found: ${ref}`);
  }
  throw new CliError(
    "ambiguous",
    `${kind} "${ref}" is ambiguous; use its ID.`,
    {
      candidates: found.map(describe),
    },
  );
}

function findGroup(db: LinkDB, ref: string) {
  const byId = db.groups.find(({ id }) => id === ref);
  if (byId) return byId;
  const wanted = ref.trim().toLowerCase();
  return findOne(
    db.groups,
    ({ title }) => title.toLowerCase() === wanted,
    "Group",
    ref,
    ({ id, title }) => ({ id, title }),
  );
}

function findLink(group: LinkGroup, ref: string) {
  const byId = group.links.find(({ id }) => id === ref);
  if (byId) return byId;
  const normalized = normalizeUrl(ref);
  const wanted = ref.trim().toLowerCase();
  return findOne(
    group.links,
    (link) => link.url === normalized || link.title.toLowerCase() === wanted,
    "Link",
    ref,
    ({ id, title, url }) => ({ id, title, url }),
  );
}

function assertUniqueTitle(db: LinkDB, title: string, except?: LinkGroup) {
  const wanted = title.toLowerCase();
  if (
    db.groups.some(
      (group) => group !== except && group.title.toLowerCase() === wanted,
    )
  ) {
    throw new CliError("exists", `A group named "${title}" already exists.`);
  }
}

function replaceGroup(db: LinkDB, next: LinkGroup): LinkDB {
  return {
    ...db,
    groups: db.groups.map((group) => (group.id === next.id ? next : group)),
  };
}

/** Applies one write operation to a database without side effects. */
export function applyOperation(db: LinkDB, operation: Operation): Change {
  switch (operation.op) {
    case "add-group": {
      const title = text(operation.title, "Group title");
      assertUniqueTitle(db, title);
      const after: LinkGroup = {
        id: randomUUID(),
        title,
        links: [],
        browser:
          operation.browser === undefined ? "" : browser(operation.browser),
      };
      return {
        db: { ...db, groups: [after, ...db.groups] },
        before: null,
        after,
      };
    }
    case "rename-group": {
      const before = findGroup(db, operation.group);
      const title = text(operation.title, "Group title");
      assertUniqueTitle(db, title, before);
      const after = { ...before, title };
      return { db: replaceGroup(db, after), before, after };
    }
    case "set-browser": {
      const before = findGroup(db, operation.group);
      const after = { ...before, browser: browser(operation.browser) };
      return { db: replaceGroup(db, after), before, after };
    }
    case "delete-group": {
      const before = findGroup(db, operation.group);
      return {
        db: { ...db, groups: db.groups.filter((group) => group !== before) },
        before,
        after: null,
      };
    }
    case "add-links": {
      const before = findGroup(db, operation.group);
      const existing = new Set(before.links.map((link) => link.url));
      const skipped: string[] = [];
      const added: LinkItem[] = [];
      for (const link of operation.links) {
        const value = url(link.url);
        if (existing.has(value)) {
          skipped.push(value);
          continue;
        }
        existing.add(value);
        added.push({
          id: randomUUID(),
          title:
            link.title === undefined
              ? titleFromUrl(value)
              : text(link.title, "Link title"),
          url: value,
        });
      }
      // New links go first, matching the extension's add actions.
      const after = { ...before, links: [...added, ...before.links] };
      return { db: replaceGroup(db, after), before, after, skipped };
    }
    case "edit-link": {
      if (operation.title === undefined && operation.url === undefined) {
        throw new CliError("usage", "edit-link needs a title and/or url.");
      }
      const before = findGroup(db, operation.group);
      const link = findLink(before, operation.link);
      const edited: LinkItem = {
        ...link,
        title:
          operation.title === undefined
            ? link.title
            : text(operation.title, "Link title"),
        url: operation.url === undefined ? link.url : url(operation.url),
      };
      const after = {
        ...before,
        links: before.links.map((item) => (item === link ? edited : item)),
      };
      return { db: replaceGroup(db, after), before, after };
    }
    case "delete-links": {
      const before = findGroup(db, operation.group);
      const removed = new Set(
        operation.links.map((ref) => findLink(before, ref)),
      );
      const after = {
        ...before,
        links: before.links.filter((link) => !removed.has(link)),
      };
      return { db: replaceGroup(db, after), before, after };
    }
  }
}

function applyAll(db: LinkDB, operations: Operation[], batch: boolean) {
  const results = operations.map((operation, index) => {
    let change: Change;
    try {
      change = applyOperation(db, operation);
    } catch (error) {
      if (!batch || !(error instanceof CliError)) throw error;
      throw new CliError(
        error.code,
        `Operation ${index + 1} (${operation.op}): ${error.message}`,
        { ...error.details, operation: index + 1 },
      );
    }
    db = change.db;
    return {
      op: operation.op,
      before: change.before,
      after: change.after,
      ...(change.skipped?.length ? { skipped: change.skipped } : {}),
    };
  });
  return { db, results };
}

async function read(config: SyncConfig) {
  let state;
  try {
    state = await requestSync(config, { action: "read" });
  } catch (error) {
    throw new CliError("sync_unavailable", (error as Error).message);
  }
  if ("conflict" in state) {
    throw new CliError("sync_error", "Unexpected sync response.");
  }
  return state;
}

function revisionMismatch(expected: number, actual?: number) {
  return new CliError(
    "revision_mismatch",
    `The database is no longer at revision ${expected}; read it again before writing.`,
    { expected, ...(actual === undefined ? {} : { actual }) },
  );
}

export async function main(
  argv: string[],
  supportPath = join(
    homedir(),
    "Library/Application Support/com.raycast.macos/extensions/link-groups",
  ),
  readInput = () => readStream(process.stdin),
): Promise<unknown> {
  const parsed = parse(argv);
  const { command } = parsed;
  if (command === "help" || command === "--help") return USAGE;

  let operations: Operation[] | undefined;
  if (command === "list" || command === "show") {
    expectArgs(parsed, command === "list" ? 0 : 1);
  } else if (command === "apply") {
    expectArgs(parsed, 0);
    operations = parseOperations(await readInput());
  } else {
    operations = [fromArgs(parsed)];
  }

  const config = await readSyncConfig(supportPath);
  if (!config) {
    throw new CliError(
      "not_configured",
      "Link Groups sync is not configured, so the groups live only in Raycast's LocalStorage, which this CLI cannot reach.",
    );
  }

  if (!operations) {
    const state = await read(config);
    if (command === "show") {
      return {
        revision: state.revision,
        group: findGroup(state.db, parsed.args[0]),
      };
    }
    return {
      revision: state.revision,
      groups: state.db.groups.map(({ id, title, browser, links }) => ({
        id,
        title,
        browser: browser ?? "",
        links: links.length,
      })),
    };
  }

  // Another Mac may write between the read and the write; recompute from the
  // newer revision unless the caller pinned the revision it reviewed.
  for (let attempt = 0; attempt < 5; attempt++) {
    const state = await read(config);
    const expected = parsed.expectRevision;
    if (expected !== undefined && state.revision !== expected) {
      throw revisionMismatch(expected, state.revision);
    }
    const batch = command === "apply";
    const { db, results } = applyAll(state.db, operations, batch);
    const result = {
      revision: state.revision,
      dryRun: parsed.dryRun,
      ...(batch ? { results } : { ...results[0], op: undefined }),
    };
    if (parsed.dryRun || JSON.stringify(db) === JSON.stringify(state.db)) {
      return { ...result, changed: false };
    }
    let written;
    try {
      written = await requestSync(config, {
        action: "write",
        revision: state.revision,
        databaseId: state.databaseId,
        db,
      });
    } catch (error) {
      throw new CliError("sync_unavailable", (error as Error).message, {
        writeMayHaveLanded: true,
      });
    }
    if (!("conflict" in written)) {
      return { ...result, revision: written.revision, changed: true };
    }
    if (expected !== undefined) throw revisionMismatch(expected);
  }
  throw new CliError(
    "conflict",
    "The shared database kept changing; try again.",
  );
}
