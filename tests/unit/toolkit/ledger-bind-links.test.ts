import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { normalizeBindPath } from "../../../skills/dispatch/scripts/toolkit/bind-path.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { appendOne } from "../../helpers/append-one.ts";
import { cleanPlan, cleanSpec } from "../../helpers/artifacts.ts";
import { defined, isError, narrow, refusal } from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { sessionFixture } from "../../helpers/session-world.ts";

test("ledger bind suffixes match their keys while prior retries stay write-free", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const input = f.artifact("record.json", "");
    f.artifact("s.spec.md", cleanSpec());
    f.artifact("p.plan.md", cleanPlan());
    f.artifact("d.design.md", "design");

    const append = async (record: JsonObject) => {
      f.lines.length = 0;
      fs.writeFileSync(input, JSON.stringify(record));

      return await main(
        ["ledger", "append", "--session", f.session, input],
        f.deps
      );
    };

    const bind = {
      kind: "bind",
      key: "bind",
      by: "orchestrator",
      data: { spec: "s.spec.md", plan: "p.plan.md", design: "d.design.md" },
    };

    for (const [kind, file] of [
      ["spec", "p.plan.md"],
      ["plan", "s.spec.md"],
      ["design", "p.plan.md"],
    ]) {
      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await append({
          ...bind,
          data: { ...bind.data, [defined(kind)]: file },
        }),
        1
      );
      assert.equal(f.output().reason, "invalid-record");
      assert.match(
        f.output().summary,
        new RegExp(String.raw`data\.` + kind, "u")
      );
      assert.deepEqual(foldLedger(f.session).records, []);
    }

    assert.equal(await append(bind), 0);
    const stored = foldLedger(f.session).records;
    fs.unlinkSync(path.join(f.root, "s.spec.md"));
    assert.equal(await append(bind), 0);
    assert.deepEqual(foldLedger(f.session).records, stored);

    const legacy = {
      ...bind,
      key: "legacy",
      data: { spec: "p.plan.md", plan: "p.plan.md" },
    };

    // The stored row holds a bind link that validateRecord now refuses, as an earlier version allowed.
    writeDb(f.session, (tx) => {
      insertLedgerRows(tx, [{ ...legacy, seq: 2, at: "now" }]);
    });

    const prior = foldLedger(f.session);
    assert.equal(await append(legacy), 0);
    assert.equal(
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")).deduped,
      true
    );
    assert.deepEqual(foldLedger(f.session), prior);
  } finally {
    f.cleanup();
  }
});

test("ledger bind stores the bound file hashes, refuses input hashes and dedupes a replay after a file change", async () => {
  const f = sessionFixture({ memory: true });

  try {
    f.artifact("s.spec.md", "spec");
    f.artifact("p.plan.md", "plan");

    const bind = {
      kind: "bind",
      key: "bind",
      by: "orchestrator",
      data: { spec: "s.spec.md", plan: "p.plan.md" },
    };

    const hashes = {
      spec: artifactHash("spec", "spec"),
      plan: artifactHash("plan", "plan"),
    };

    const first = await appendOne(f.session, bind, f.deps);
    assert.deepEqual(foldLedger(f.session).records[0]?.data, {
      ...bind.data,
      hashes,
    });

    // Input hashes refuse on a new key and on a replay of a stored key.
    for (const key of ["fresh", "bind"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe the refusal against each key
      await assert.rejects(
        appendRecords(
          f.session,
          { ...bind, key, data: { ...bind.data, hashes } },
          f.deps
        ),
        (error) =>
          narrow(error, refusal).reason === "invalid-record" &&
          narrow(error, isError).message.startsWith(
            "data.hashes is stored-only; the append records it"
          ),
        key
      );
    }

    // A replay after the plan changed dedupes and keeps the hashes of the first bind.
    f.artifact("p.plan.md", "plan edited");
    const replay = await appendOne(f.session, bind, f.deps);
    assert.deepEqual(
      { seq: replay.seq, deduped: replay.deduped },
      { seq: first.seq, deduped: true }
    );
    assert.deepEqual(
      rowsOf(foldLedger(f.session), "bind")[0]?.data.hashes,
      hashes
    );

    // A new bind key stores the hashes of the files as they are then.
    await appendRecords(f.session, { ...bind, key: "rebind" }, f.deps);
    assert.deepEqual(rowsOf(foldLedger(f.session), "bind")[1]?.data.hashes, {
      spec: hashes.spec,
      plan: artifactHash("plan", "plan edited"),
    });
  } finally {
    f.cleanup();
  }
});

test("a stored bind whose spec had no hash at bind time still folds", () => {
  const f = sessionFixture({ memory: true });

  try {
    const bind = {
      kind: "bind",
      key: "bind",
      by: "orchestrator",
      data: {
        spec: "s.spec.md",
        plan: "p.plan.md",
        hashes: { plan: artifactHash("plan", "plan") },
      },
    };

    writeDb(f.session, (tx) => {
      insertLedgerRows(tx, [{ ...bind, seq: 1, at: "now" }]);
    });

    assert.deepEqual(foldLedger(f.session).records[0]?.data, bind.data);
  } finally {
    f.cleanup();
  }
});

test("ledger records reject escaping links and allow contained links", async () => {
  const f = sessionFixture();
  const outside = sessionFixture();

  try {
    const input = f.artifact("record.json", "");
    const linked = path.join(f.root, "linked");
    // Junctions permit a linked-directory case on Windows without elevation.
    fs.symlinkSync(
      f.session,
      linked,
      process.platform === "win32" ? "junction" : "dir"
    );
    fs.writeFileSync(path.join(f.session, "s.spec.md"), cleanSpec());
    f.artifact("p.plan.md", cleanPlan());

    const append = async (key: string) => {
      f.lines.length = 0;
      fs.writeFileSync(
        input,
        JSON.stringify({
          kind: "bind",
          key,
          by: "orchestrator",
          data: { spec: "linked/s.spec.md", plan: "p.plan.md" },
        })
      );

      return await main(
        ["ledger", "append", "--session", f.session, input],
        f.deps
      );
    };

    assert.equal(await append("contained"), 0);
    outside.artifact("s.spec.md", "outside spec");
    fs.unlinkSync(linked);
    fs.symlinkSync(
      outside.root,
      linked,
      process.platform === "win32" ? "junction" : "dir"
    );
    assert.equal(await append("escaped"), 1);
    assert.equal(f.output().reason, "invalid-record");
    assert.match(f.output().summary, /data.spec/u);
    fs.unlinkSync(linked);
  } finally {
    f.cleanup();
    outside.cleanup();
  }
});

const docsBind = (spec: string, key = "bind") => ({
  kind: "bind",
  key,
  by: "orchestrator",
  data: { spec, plan: "docs/p.plan.md" },
});

test("ledger bind stores one repository-relative path for every contained form and dedups them", async () => {
  const f = sessionFixture({ memory: true });

  try {
    fs.mkdirSync(path.join(f.root, "docs"));
    f.artifact("docs/s.spec.md", "spec");
    f.artifact("docs/p.plan.md", "plan");
    const absolute = path.join(f.root, "docs", "s.spec.md");

    const stored = async (spec: string, key: string) => {
      await appendRecords(f.session, [docsBind(spec, key)], f.deps);

      return rowsOf(foldLedger(f.session), "bind").find(
        (row) => row.key === key
      )?.data.spec;
    };

    const forms = [
      absolute,
      absolute.replaceAll("\\", "/"),
      "./docs/s.spec.md",
      "docs//s.spec.md",
      String.raw`docs\s.spec.md`,
    ];

    for (const [index, form] of forms.entries()) {
      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await stored(form, `bind-${index}`),
        "docs/s.spec.md",
        form
      );
    }

    // One file in two forms is one record: the second append is a retry, not a key conflict.
    const first = await appendOne(
      f.session,
      docsBind("docs/s.spec.md"),
      f.deps
    );

    const second = await appendOne(f.session, docsBind(absolute), f.deps);
    assert.deepEqual(
      { seq: second.seq, deduped: second.deduped },
      { seq: first.seq, deduped: true }
    );

    // The retry still dedups once the file is gone.
    fs.unlinkSync(path.join(f.root, "docs", "s.spec.md"));
    const retry = await appendOne(f.session, docsBind(absolute), f.deps);
    assert.equal(retry.deduped, true);
  } finally {
    f.cleanup();
  }
});

test("ledger bind refuses a path that is not a contained existing artifact with the expected form", async () => {
  const f = sessionFixture({ memory: true });

  try {
    f.artifact("s.spec.md", "spec");
    f.artifact("p.plan.md", "plan");
    const root = f.root.replaceAll("\\", "/");

    const refused = [
      // A path outside the repository, a cross-form root, and a sibling that shares the root's name prefix.
      path.join(path.dirname(f.root), "other.spec.md"),
      "/outside-repository/s.spec.md",
      `${root}-sibling/s.spec.md`,
      "../s.spec.md",
      `${root}/../s.spec.md`,
      "s.spec.md\0",
      // `a:b.spec.md` is not a plain repository path on any OS.
      `${root}/a:b.spec.md`,
      `${root}/missing.spec.md`,
      root,
    ];

    for (const spec of refused) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await assert.rejects(
        appendRecords(
          f.session,
          {
            kind: "bind",
            key: "bind",
            by: "orchestrator",
            data: { spec, plan: "p.plan.md" },
          },
          f.deps
        ),
        (error) =>
          narrow(error, refusal).reason === "invalid-record" &&
          narrow(error, isError).message.startsWith(
            "data.spec must name an existing .spec.md file inside the repository (repository-relative or absolute path under "
          ),
        JSON.stringify(spec)
      );
    }

    assert.deepEqual(foldLedger(f.session).records, []);
  } finally {
    f.cleanup();
  }
});

/** A realpath that resolves only the listed paths, case-insensitively for Windows roots, so every OS can check any root form. */
const listedRealpath = (windows: boolean, links: [string, string][]) => {
  const mod = windows ? path.win32 : path.posix;

  const key = (file: string) =>
    windows ? mod.normalize(file).toLowerCase() : mod.normalize(file);

  const known = new Map(links.map(([from, to]) => [key(from), to]));

  return (file: string) => {
    const real = known.get(key(file));

    if (real === undefined) {
      throw new Error(`ENOENT: ${file}`);
    }

    return real;
  };
};

const identity = (...files: string[]): [string, string][] =>
  files.map((file) => [file, file]);

test("bind path normalization maps Windows drive, UNC and Git Bash forms to on-disk casing", () => {
  const real = listedRealpath(true, [
    ["c:/repo", "C:\\Repo"],
    ["C:\\Repo\\Docs", "C:\\Repo\\Docs"],
    ["C:\\Repo\\Docs\\s.spec.md", "C:\\Repo\\Docs\\s.spec.md"],
    ["C:\\", "C:\\"],
  ]);

  const normalize = (raw: string, os: NodeJS.Platform = "win32") =>
    normalizeBindPath(raw, "c:/repo", os, real);

  for (const raw of [
    String.raw`c:\REPO\docs\S.spec.md`,
    "C:/Repo/Docs/s.spec.md",
    "/c/repo/docs/s.spec.md",
    String.raw`docs\s.spec.md`,
    "./docs//s.spec.md",
  ]) {
    assert.deepEqual(normalize(raw), { path: "Docs/s.spec.md" }, raw);
  }

  // A missing file keeps its lexical form so a retry after deletion dedups.
  assert.deepEqual(normalize("C:/Repo/Docs/new.spec.md"), {
    path: "Docs/new.spec.md",
  });
  assert.deepEqual(normalize("docs/new.spec.md"), {
    path: "Docs/new.spec.md",
  });

  // A Git Bash path is a POSIX path off Windows, so it never matches a drive root.
  const reasonOf = (raw: string, os: NodeJS.Platform = "win32") => {
    const result = normalize(raw, os);

    return "reason" in result ? result.reason : "";
  };

  assert.match(reasonOf("/c/repo/docs/s.spec.md", "linux"), /form differs/u);
  assert.match(reasonOf("/home/repo/s.spec.md"), /form differs/u);
  assert.match(reasonOf(String.raw`\repo\s.spec.md`), /form differs/u);

  for (const raw of [
    String.raw`D:\Repo\Docs\s.spec.md`,
    String.raw`\\server\share\s.spec.md`,
    String.raw`C:\Repo-other\s.spec.md`,
    String.raw`C:\Repo\a:b.spec.md`,
  ]) {
    assert.ok("reason" in normalize(raw), raw);
  }
});

test("bind path normalization canonicalizes POSIX paths through linked ancestors and refuses others", () => {
  const real = listedRealpath(false, [
    ...identity("/repo", "/repo/docs", "/repo/docs/s.spec.md", "/"),
    ["/link", "/repo"],
  ]);

  const normalize = (raw: string) =>
    normalizeBindPath(raw, "/repo", "linux", real);

  for (const raw of [
    "/repo/docs/s.spec.md",
    "/repo//docs/./s.spec.md",
    "/link/docs/s.spec.md",
    String.raw`docs\s.spec.md`,
    "docs/s.spec.md",
  ]) {
    assert.deepEqual(normalize(raw), { path: "docs/s.spec.md" }, raw);
  }

  for (const raw of [
    "/other/s.spec.md",
    "/repo-sibling/s.spec.md",
    "/repo/a:b.spec.md",
    "/repo",
    String.raw`C:\repo\docs\s.spec.md`,
    "docs/../s.spec.md",
    "s.spec.md\0",
    "",
  ]) {
    assert.ok("reason" in normalize(raw), JSON.stringify(raw));
  }

  // An unresolvable root refuses with a reason, never a raw filesystem error.
  assert.ok(
    "reason" in
      normalizeBindPath("docs/s.spec.md", "/missing-root", "linux", real)
  );
});
