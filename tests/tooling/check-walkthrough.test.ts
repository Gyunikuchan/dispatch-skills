import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { main } from "../../scripts/check-walkthrough.ts";
import type { Ports } from "../../scripts/check-walkthrough.ts";
import { diagnosticSubject } from "../../skills/dispatch/scripts/toolkit/domain/diagnostic-events.ts";

const PAGE =
  '<dl class="kpi"><div><dt>Estimated cost</dt><dd>~$3.90</dd></div><div><dt>Total time</dt><dd>15m 2s</dd></div><div><dt>Waiting for you</dt><dd class="gap">not measured</dd></div></dl>' +
  "<h3>Changes after delivery</h3><ul><li>Change 1, delivered: cost ~$1.00, no commit</li></ul>" +
  "<details><summary>2 findings (1 duplicate) in 1 review round</summary></details>";

const CONFIG = "skills/dispatch/config.local.jsonc";

const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });

const snapshot = (dir: string) =>
  fs
    .readdirSync(dir, { recursive: true, encoding: "utf-8" })
    .toSorted()
    .map((name) => {
      const file = path.join(dir, name);

      return [
        name,
        fs.statSync(file).isFile() ? fs.readFileSync(file, "base64") : null,
      ];
    });

const launchRecord = (...folders: string[]) =>
  JSON.stringify({
    invocations: folders.map((folder) => ({
      subject: diagnosticSubject(folder),
    })),
  });

const fixture = (override: Partial<Ports> = {}, page = PAGE) => {
  const base = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "check-walkthrough-test-"))
  );

  const root = path.join(base, "root");
  const session = path.join(root, ".scratch/dispatch-skills/run-one");
  const tmpRoot = path.join(base, "tmp");
  const output = path.join(root, ".scratch/out");
  const out: string[] = [];
  const err: string[] = [];
  const copied: string[] = [];
  const git: string[] = [];
  const records: { copy: string; body: string }[] = [];

  for (const file of [
    "controller/a.ts",
    ".state/worktrees/w/a.ts",
    ".state/briefs/a.md",
  ]) {
    fs.mkdirSync(path.join(session, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(session, file), "x");
  }

  fs.mkdirSync(tmpRoot);
  fs.mkdirSync(path.join(root, "skills/dispatch"), { recursive: true });
  fs.writeFileSync(path.join(root, CONFIG), "prices");
  const db = new DatabaseSync(path.join(session, "session.db"));
  db.exec("CREATE TABLE manifest (body TEXT)");
  db.exec("CREATE TABLE docs (store TEXT, key TEXT, body TEXT)");
  db.prepare("INSERT INTO manifest VALUES (?)").run(
    JSON.stringify({ repositoryRoot: root })
  );
  db.close();

  const ports: Ports = {
    root,
    tmpRoot,
    git: async (args) => {
      git.push(args.join(" "));

      if (args[0] === "clone") {
        fs.mkdirSync(String(args.at(-1)), { recursive: true });
      }

      return ok(args.includes("rev-parse") ? "resolved-id\n" : "");
    },
    render: async (clone, copy) => {
      const opened = new DatabaseSync(path.join(copy, "session.db"));
      const row = opened.prepare("SELECT body FROM manifest").get();

      for (const doc of opened.prepare("SELECT body FROM docs").all()) {
        records.push({ copy, body: String(doc["body"]) });
      }

      opened.close();
      copied.push(
        String(row?.["body"]),
        ...fs.readdirSync(copy, { recursive: true, encoding: "utf-8" })
      );
      assert.equal(
        path.relative(clone, copy),
        path.join(".scratch", "dispatch-skills", "run-one")
      );
      assert.equal(
        fs.readFileSync(path.join(clone, CONFIG), "utf-8"),
        "prices"
      );
      fs.writeFileSync(path.join(copy, "run.walkthrough.html"), page);

      return ok(
        JSON.stringify({
          ok: true,
          value: {
            path: "run.walkthrough.html",
            story: { state: "valid", notice: "story notice" },
          },
        })
      );
    },
    screenshot: async () => false,
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
    ...override,
  };

  return {
    ports,
    session,
    output,
    tmpRoot,
    copied,
    git,
    records,
    text: () => out.join(""),
    errors: () => err.join(""),
    remove: () => {
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
};

test("renders in a copy, prints the figures and leaves the live session alone", async () => {
  const run = fixture();

  try {
    const before = snapshot(run.session);

    const code = await main(["abc", run.session, run.output], run.ports);

    assert.equal(code, 0);

    for (const figure of [
      "valid",
      "story notice",
      "~$3.90",
      "15m 2s",
      "Waiting for you: not measured",
      "Change 1, delivered: cost ~$1.00, no commit",
      "2 findings (1 duplicate) in 1 review round",
      "Took no screenshots",
    ]) {
      assert.ok(run.text().includes(figure), figure);
    }

    const [manifest = "", ...files] = run.copied;
    const names = new Set(files.map((name) => name.replaceAll("\\", "/")));

    assert.match(String(run.git.at(-1)), / checkout .*resolved-id$/u);
    assert.ok(
      run.git.some((call) => call.endsWith("+refs/dispatch/*:refs/dispatch/*"))
    );
    assert.ok(manifest.includes("check-walkthrough-"));
    assert.ok(manifest.includes("/clone"));
    assert.ok(names.has(".state/briefs/a.md"));
    assert.ok(!names.has("controller"));
    assert.ok(!names.has(".state/worktrees"));
    assert.ok(fs.existsSync(path.join(run.output, "run.walkthrough.html")));
    assert.deepEqual(snapshot(run.session), before);
    assert.deepEqual(fs.readdirSync(run.tmpRoot), []);
  } finally {
    run.remove();
  }
});

test("names the working time where the page holds that figure", async () => {
  const run = fixture({}, PAGE.replace("Total time", "Working time"));

  try {
    assert.equal(await main(["abc", run.session, run.output], run.ports), 0);
    assert.ok(run.text().includes("Working time: 15m 2s"));
    assert.ok(!run.text().includes("Total time"));
  } finally {
    run.remove();
  }
});

test("names the copy's review folders in the copy's launch records", async () => {
  const run = fixture();
  const round = path.join(".state", "reviews", "code", "round-1", "gen-1");
  const linked = path.join(run.tmpRoot, "..", "linked-session");

  try {
    fs.mkdirSync(path.join(run.session, round), { recursive: true });
    fs.symlinkSync(run.session, linked, "junction");
    const db = new DatabaseSync(path.join(run.session, "session.db"));
    db.prepare("INSERT INTO docs VALUES ('diagnostics', 'launch', ?)").run(
      launchRecord(
        path.join(run.session, round),
        path.join(linked, round),
        "no review folder"
      )
    );
    db.close();
    const before = snapshot(run.session);

    assert.equal(await main(["abc", linked, run.output], run.ports), 0);

    const [{ copy, body } = { copy: "", body: "" }] = run.records;
    const copied = path.join(copy, round);

    assert.equal(body, launchRecord(copied, copied, "no review folder"));
    assert.deepEqual(snapshot(run.session), before);
  } finally {
    run.remove();
  }
});

test("removes its copy and names the cause when a step fails", async () => {
  const failures: [string, Partial<Ports>][] = [
    [
      "unknown revision",
      {
        git: async () => ({
          status: 128,
          stdout: "",
          stderr: "unknown revision",
        }),
      },
    ],
    [
      "story broke",
      {
        render: async () => ({
          status: 1,
          stdout: JSON.stringify({ ok: false, summary: "story broke" }),
          stderr: "",
        }),
      },
    ],
    [
      "interrupted",
      {
        render: async () => {
          throw new Error("interrupted");
        },
      },
    ],
  ];

  for (const [cause, override] of failures) {
    const run = fixture(override);

    try {
      assert.equal(
        await main(["abc", run.session, run.output], run.ports),
        1,
        cause
      );
      assert.ok(run.errors().includes(cause), cause);
      assert.deepEqual(fs.readdirSync(run.tmpRoot), [], cause);
    } finally {
      run.remove();
    }
  }
});

test("refuses wrong arguments and output folders that it must not write", async () => {
  const run = fixture();

  try {
    const before = snapshot(run.session);

    for (const argv of [
      ["abc", run.session],
      ["abc", run.session, path.join(run.session, "shots")],
      ["abc", run.session, path.join(run.ports.root, "shots")],
    ]) {
      assert.equal(await main(argv, run.ports), 2, argv.join(" "));
    }

    assert.deepEqual(snapshot(run.session), before);
    assert.ok(!fs.existsSync(path.join(run.ports.root, "shots")));
    assert.deepEqual(fs.readdirSync(run.tmpRoot), []);
  } finally {
    run.remove();
  }
});
