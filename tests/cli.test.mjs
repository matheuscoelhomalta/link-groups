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
    const input = typeof args.at(-1) === "object" ? args.pop().input : "";
    const result = spawnSync(process.execPath, [cli, ...args], {
      env: { ...process.env, HOME: home },
      encoding: "utf8",
      input,
    });
    return {
      status: result.status,
      stderr: result.stderr.trim(),
      error: result.stderr.startsWith("{")
        ? JSON.parse(result.stderr).error
        : undefined,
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

test("keeps Ardia as the group browser across reads", (t) => {
  const { run } = fixture(t);
  assert.equal(run("set-browser", "Work", "Ardia").status, 0);
  assert.equal(run("show", "Work").json.group.browser, "com.ardia.browser");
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

test("applies a batch of operations as one revision", (t) => {
  const { run, stored } = fixture(t);
  const operations = [
    { op: "add-group", title: "Reading", browser: "Safari" },
    {
      op: "add-links",
      group: "Reading",
      links: [
        { url: "https://example.com/a", title: "First" },
        "https://example.com/b",
      ],
    },
    { op: "edit-link", group: "Work", link: "Docs", title: "Manual" },
  ];
  const preview = run("apply", "--dry-run", {
    input: JSON.stringify(operations),
  }).json;
  assert.equal(preview.changed, false);
  assert.equal(stored().revision, 3);

  const result = run("apply", { input: JSON.stringify(operations) }).json;
  assert.equal(result.revision, 4);
  assert.deepEqual(
    result.results.map(({ op }) => op),
    ["add-group", "add-links", "edit-link"],
  );
  assert.deepEqual(
    stored().db.groups.map(({ title, links }) => ({
      title,
      links: links.map((link) => link.title),
    })),
    [
      { title: "Reading", links: ["First", "b"] },
      { title: "Work", links: ["Manual"] },
    ],
  );
});

test("a failing operation leaves the whole batch unwritten", (t) => {
  const { run, stored } = fixture(t);
  const { status, error } = run("apply", {
    input: JSON.stringify([
      { op: "add-group", title: "Reading" },
      { op: "delete-group", group: "Missing" },
    ]),
  });
  assert.equal(status, 1);
  assert.equal(error.code, "not_found");
  assert.equal(error.operation, 2);
  assert.equal(stored().revision, 3);

  assert.equal(
    run("apply", { input: '[{"op": "add-group", "name": "X"}]' }).error.code,
    "invalid",
  );
  assert.equal(run("apply", { input: "not json" }).error.code, "invalid");
});

test("expect-revision refuses to write over a newer revision", (t) => {
  const { run, stored } = fixture(t);
  const { error } = run("delete-group", "Work", "--expect-revision", "2");
  assert.deepEqual(
    { code: error.code, expected: error.expected, actual: error.actual },
    { code: "revision_mismatch", expected: 2, actual: 3 },
  );
  assert.equal(stored().db.groups.length, 1);
  assert.equal(
    run("delete-group", "Work", "--expect-revision", "3").json.changed,
    true,
  );
});

test("ambiguous references list their candidates", (t) => {
  const { run } = fixture(t);
  run("add-links", "Work", "https://example.org/docs", "--title", "Docs");
  const { error } = run("delete-links", "Work", "Docs");
  assert.equal(error.code, "ambiguous");
  assert.deepEqual(
    error.candidates.map(({ url }) => url),
    ["https://example.org/docs", "https://example.com/docs"],
  );
});
