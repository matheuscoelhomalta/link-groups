import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const cli = new URL("../scripts/link-groups.mjs", import.meta.url).pathname;

// Without an sshHost the CLI runs the sync server locally; HOME isolates both
// the Raycast support folder and the server's database.
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "link-groups-cli-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const support = join(
    home,
    "Library/Application Support/com.raycast.macos/extensions/link-groups",
  );
  const server = join(home, "Library/Application Support/Link Groups Sync");
  mkdirSync(support, { recursive: true });
  mkdirSync(server, { recursive: true });
  writeFileSync(join(support, "sync-config.json"), "{}");
  const database = join(server, "database.json");
  writeFileSync(
    database,
    JSON.stringify({
      version: 1,
      revision: 3,
      databaseId: "test",
      db: {
        version: 1,
        groups: [
          {
            id: "g1",
            title: "Work",
            browser: "",
            links: [
              { id: "l1", title: "Docs", url: "https://example.com/docs" },
            ],
          },
        ],
      },
    }),
  );
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      env: { ...process.env, HOME: home },
      encoding: "utf8",
    });
    return {
      status: result.status,
      stderr: result.stderr.trim(),
      json:
        result.status === 0 && result.stdout.startsWith("{")
          ? JSON.parse(result.stdout)
          : undefined,
    };
  };
  const stored = () => JSON.parse(readFileSync(database, "utf8"));
  return { run, stored };
}

test("lists and shows groups", (t) => {
  const { run } = fixture(t);
  assert.deepEqual(run("list").json, {
    revision: 3,
    groups: [{ id: "g1", title: "Work", browser: "", links: 1 }],
  });
  assert.equal(
    run("show", "work").json.group.links[0].url,
    "https://example.com/docs",
  );
});

test("writes group and link changes through the sync server", (t) => {
  const { run, stored } = fixture(t);
  const created = run("add-group", "Reading", "--browser", "safari").json;
  assert.equal(created.revision, 4);
  assert.equal(created.after.browser, "com.apple.Safari");

  const added = run(
    "add-links",
    "Work",
    "https://example.com/new",
    "https://example.com/docs",
  ).json;
  assert.deepEqual(added.skipped, ["https://example.com/docs"]);
  assert.deepEqual(
    added.after.links.map((link) => link.title),
    ["new", "Docs"],
  );

  run("edit-link", "Work", "https://example.com/new", "--title", "New page");
  run("delete-links", "Work", "docs");
  run("rename-group", "Work", "Office");
  run("set-browser", "Office", "com.google.Chrome");
  run("delete-group", "Reading");

  const state = stored();
  assert.equal(state.revision, 10);
  assert.deepEqual(
    state.db.groups.map(({ title, browser, links }) => ({
      title,
      browser,
      links: links.map((link) => link.title),
    })),
    [{ title: "Office", browser: "com.google.Chrome", links: ["New page"] }],
  );
});

test("dry runs and no-op writes leave the database untouched", (t) => {
  const { run, stored } = fixture(t);
  const preview = run("delete-group", "Work", "--dry-run").json;
  assert.equal(preview.changed, false);
  assert.equal(preview.after, null);
  assert.equal(
    run("add-links", "Work", "https://example.com/docs").json.changed,
    false,
  );
  assert.equal(stored().revision, 3);
});

test("rejects unknown, duplicate, and invalid input", (t) => {
  const { run, stored } = fixture(t);
  assert.match(run("show", "Missing").stderr, /Group not found: Missing/);
  assert.match(run("add-group", "work").stderr, /already exists/);
  assert.match(
    run("add-links", "Work", "ftp://example.com").stderr,
    /Invalid http\(s\) URL/,
  );
  assert.match(
    run("set-browser", "Work", "Netscape").stderr,
    /Unknown browser/,
  );
  assert.equal(run("delete-group").status, 1);
  assert.equal(stored().revision, 3);
});
