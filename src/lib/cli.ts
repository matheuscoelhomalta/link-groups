import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { readSyncConfig, requestSync } from "./sync";
import { BROWSER_OPTIONS } from "./types";
import type { Browser, LinkDB, LinkGroup, LinkItem } from "./types";
import { normalizeUrl, titleFromUrl } from "./url-utils";

const USAGE = `Usage: link-groups <command> [arguments] [--dry-run]

  list                                   Groups with link counts
  show <group>                           One group with its links
  add-group <title> [--browser <browser>]
  rename-group <group> <title>
  set-browser <group> <browser>
  delete-group <group>
  add-links <group> <url>... [--title <title>]
  edit-link <group> <link> [--title <title>] [--url <url>]
  delete-links <group> <link>...

<group> is a group ID or title; <link> is a link ID, URL, or title.
<browser> is "default", a browser name, or a macOS bundle ID.`;

type Parsed = {
  command: string;
  args: string[];
  options: Record<string, string>;
  dryRun: boolean;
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
    else if (["--browser", "--title", "--url"].includes(value)) {
      const option = rest[++index];
      if (option === undefined) throw new Error(`${value} needs a value.`);
      options[value.slice(2)] = option;
    } else if (value.startsWith("--"))
      throw new Error(`Unknown option ${value}.`);
    else args.push(value);
  }
  return { command, args, options, dryRun };
}

function expectArgs(parsed: Parsed, count: number, variadic = false) {
  if (parsed.args.length < count || (!variadic && parsed.args.length > count)) {
    throw new Error(`Wrong arguments for ${parsed.command}.\n\n${USAGE}`);
  }
}

function text(value: string, label: string) {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${label} cannot be empty.`);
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
    throw new Error(`Unknown browser "${value}". Use default or: ${names}.`);
  }
  return option.value;
}

function url(value: string) {
  const normalized = normalizeUrl(value);
  if (!normalized) throw new Error(`Invalid http(s) URL: ${value}`);
  return normalized;
}

function findOne<T>(
  items: T[],
  matches: (item: T) => boolean,
  kind: string,
  ref: string,
) {
  const found = items.filter(matches);
  if (found.length === 1) return found[0];
  throw new Error(
    found.length === 0
      ? `${kind} not found: ${ref}`
      : `${kind} "${ref}" is ambiguous; use its ID.`,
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
  );
}

function replaceGroup(db: LinkDB, next: LinkGroup): LinkDB {
  return {
    ...db,
    groups: db.groups.map((group) => (group.id === next.id ? next : group)),
  };
}

/** Applies one write command to the current database without side effects. */
export function applyCommand(db: LinkDB, parsed: Parsed): Change {
  const { command, args, options } = parsed;
  switch (command) {
    case "add-group": {
      expectArgs(parsed, 1);
      const title = text(args[0], "Group title");
      if (
        db.groups.some(
          (group) => group.title.toLowerCase() === title.toLowerCase(),
        )
      ) {
        throw new Error(`A group named "${title}" already exists.`);
      }
      const after: LinkGroup = {
        id: randomUUID(),
        title,
        links: [],
        browser: options.browser === undefined ? "" : browser(options.browser),
      };
      return {
        db: { ...db, groups: [after, ...db.groups] },
        before: null,
        after,
      };
    }
    case "rename-group": {
      expectArgs(parsed, 2);
      const before = findGroup(db, args[0]);
      const title = text(args[1], "Group title");
      if (
        db.groups.some(
          (group) =>
            group !== before &&
            group.title.toLowerCase() === title.toLowerCase(),
        )
      ) {
        throw new Error(`A group named "${title}" already exists.`);
      }
      const after = { ...before, title };
      return { db: replaceGroup(db, after), before, after };
    }
    case "set-browser": {
      expectArgs(parsed, 2);
      const before = findGroup(db, args[0]);
      const after = { ...before, browser: browser(args[1]) };
      return { db: replaceGroup(db, after), before, after };
    }
    case "delete-group": {
      expectArgs(parsed, 1);
      const before = findGroup(db, args[0]);
      return {
        db: { ...db, groups: db.groups.filter((group) => group !== before) },
        before,
        after: null,
      };
    }
    case "add-links": {
      expectArgs(parsed, 2, true);
      const before = findGroup(db, args[0]);
      const urls = args.slice(1).map(url);
      if (options.title !== undefined && urls.length !== 1) {
        throw new Error("--title can only be used with a single URL.");
      }
      const existing = new Set(before.links.map((link) => link.url));
      const skipped: string[] = [];
      const added: LinkItem[] = [];
      for (const value of urls) {
        if (existing.has(value)) {
          skipped.push(value);
          continue;
        }
        existing.add(value);
        added.push({
          id: randomUUID(),
          title:
            options.title === undefined
              ? titleFromUrl(value)
              : text(options.title, "Link title"),
          url: value,
        });
      }
      // New links go first, matching the extension's add actions.
      const after = { ...before, links: [...added, ...before.links] };
      return { db: replaceGroup(db, after), before, after, skipped };
    }
    case "edit-link": {
      expectArgs(parsed, 2);
      if (options.title === undefined && options.url === undefined) {
        throw new Error("edit-link needs --title and/or --url.");
      }
      const before = findGroup(db, args[0]);
      const link = findLink(before, args[1]);
      const edited: LinkItem = {
        ...link,
        title:
          options.title === undefined
            ? link.title
            : text(options.title, "Link title"),
        url: options.url === undefined ? link.url : url(options.url),
      };
      const after = {
        ...before,
        links: before.links.map((item) => (item === link ? edited : item)),
      };
      return { db: replaceGroup(db, after), before, after };
    }
    case "delete-links": {
      expectArgs(parsed, 2, true);
      const before = findGroup(db, args[0]);
      const removed = new Set(
        args.slice(1).map((ref) => findLink(before, ref)),
      );
      const after = {
        ...before,
        links: before.links.filter((link) => !removed.has(link)),
      };
      return { db: replaceGroup(db, after), before, after };
    }
    default:
      throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
  }
}

export async function main(
  argv: string[],
  supportPath = join(
    homedir(),
    "Library/Application Support/com.raycast.macos/extensions/link-groups",
  ),
): Promise<unknown> {
  const parsed = parse(argv);
  if (parsed.command === "help" || parsed.command === "--help") return USAGE;

  const config = await readSyncConfig(supportPath);
  if (!config) {
    throw new Error(
      "Link Groups sync is not configured, so the groups live only in Raycast's LocalStorage, which this CLI cannot reach.",
    );
  }

  if (parsed.command === "list" || parsed.command === "show") {
    expectArgs(parsed, parsed.command === "list" ? 0 : 1);
    const state = await requestSync(config, { action: "read" });
    if ("conflict" in state) throw new Error("Unexpected sync response.");
    if (parsed.command === "show") {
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
  // newer revision instead of overwriting it.
  for (let attempt = 0; attempt < 5; attempt++) {
    const state = await requestSync(config, { action: "read" });
    if ("conflict" in state) throw new Error("Unexpected sync response.");
    const change = applyCommand(state.db, parsed);
    const result = {
      revision: state.revision,
      dryRun: parsed.dryRun,
      before: change.before,
      after: change.after,
      ...(change.skipped?.length ? { skipped: change.skipped } : {}),
    };
    if (
      parsed.dryRun ||
      JSON.stringify(change.db) === JSON.stringify(state.db)
    ) {
      return { ...result, changed: false };
    }
    const written = await requestSync(config, {
      action: "write",
      revision: state.revision,
      databaseId: state.databaseId,
      db: change.db,
    });
    if (!("conflict" in written)) {
      return { ...result, revision: written.revision, changed: true };
    }
  }
  throw new Error("The shared database kept changing; try again.");
}
