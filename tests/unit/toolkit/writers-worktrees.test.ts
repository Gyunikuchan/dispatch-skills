import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { refusalMessage } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-gates.ts";
import type { CliDeps } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  isPhase,
  rowsOf,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { submit } from "../../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  cleanPlan,
  warnedPlan,
  addCriterion,
  FILE_PLAN,
  minimalSpec,
} from "../../helpers/artifacts.ts";
import {
  defined,
  flag,
  narrow,
  numeric,
  jsonObject,
  listOf,
  optional,
  parseJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { taskStep } from "../../helpers/task-step.ts";
import { checkRepo } from "./helpers/check-fixture.ts";
import type { CheckRepo } from "./helpers/check-fixture.ts";
import { write } from "./helpers/land-fixture.ts";
import { skipLowApproval } from "./helpers/session.ts";

const blobId = (content: string) =>
  crypto
    .createHash("sha1")
    .update(`blob ${Buffer.byteLength(content)}\0${content}`)
    .digest("hex");

const isMessage = withFields({ message: text });

const assertOutOfScope = (value: unknown) => {
  const { message } = narrow(value, isMessage);

  assert.ok(message.includes('["outside"]'), message);
  assert.match(message, /lint run --edit.*--ack-stale.*revert/u);
  assert.doesNotMatch(refusalMessage(message) ?? "", /outside/u);
};

const submitStep = async (r: CheckRepo, hook?: CliDeps["hook"]) =>
  await r.run(["worktree", "land", "T1"], hook, { handler: taskStep(submit) });

const records = (r: CheckRepo) => rowsOf(foldLedger(r.session), "writer");

const launchRows = (r: CheckRepo) =>
  rowsOf(foldLedger(r.session), "writer", "launched");

const launchPath = (r: CheckRepo) =>
  path.resolve(
    r.session,
    defined(launchRows(r).at(-1), "launched writer").data.path
  );

const crash = (point: string) => (at: string) => {
  if (at === point) {
    throw new Error("crash");
  }
};

const twoTaskPlan = (prerequisite: string) =>
  addCriterion(
    FILE_PLAN.replace(
      "| T1 | File | Works | none | SC1 |",
      `| T1 | File | Works | none | SC1 |\n| T2 | Other | Works | ${prerequisite} | SC2 |`
    ).replace(
      "## Success Criteria",
      "### T2 — Other\n#### [MODIFY] other\n- Purpose: other.\n\n## Success Criteria"
    ),
    {
      id: "SC2",
      title: "Other works",
      evidence: "check",
    }
  );

const readyRepo = async (
  source = FILE_PLAN,
  files: Record<string, string> = {}
) => {
  const r = await checkRepo(source, files);

  r.script("node check", () => ({ exit: 0 }));

  const baseline = await r.run(["check", "run"]);

  assert.equal(baseline.exit, 0, JSON.stringify(baseline.output));

  return r;
};

const noCheckPlan = FILE_PLAN.replace(
  "(REQ-1 · check)",
  "(REQ-1 · review)\n  - Review: artifact: src/file.ts; scenario: read the change; pass: it behaves as described"
).replace(
  '- `node -e "process.exit(0)"`\n- `node -e "process.stdout.write(\'contract\')"`',
  "- None: no checks needed for gate fixture."
);

assert.notEqual(noCheckPlan, FILE_PLAN, "the checks block is in FILE_PLAN");

describe("writer worktrees on the Git model", () => {
  it("creates records, refuses duplicate work, restores missing paths and uses fresh abandoned paths", async () => {
    const r = await readyRepo();
    const created = await r.run(["worktree", "create", "T1"]);

    assert.equal(created.exit, 0);

    const cwd = launchPath(r);
    const base = await r.gitOut(["rev-parse", "HEAD"], cwd);

    assert.equal(base, await r.gitOut(["rev-parse", "HEAD"], r.integration));

    const duplicate = await r.run(["worktree", "create", "T1"]);

    assert.equal(duplicate.output.reason, "writer-open");

    fs.rmSync(cwd, { recursive: true, force: true });

    const restored = await r.run(["worktree", "create", "T1"]);

    assert.equal(restored.exit, 0);
    assert.equal(records(r).length, 1);
    assert.equal(await r.gitOut(["rev-parse", "HEAD"], cwd), base);

    const noChanges = await submitStep(r);

    assert.equal(noChanges.output.reason, "no-changes");

    fs.writeFileSync(path.join(cwd, "src/file.ts"), "changed\n");

    const relaunched = await r.run(["worktree", "create", "T1", "--relaunch"]);

    assert.equal(relaunched.exit, 0);
    assert.equal(launchPath(r), cwd);
    assert.equal(records(r).length, 2);
    assert.equal(
      defined(launchRows(r)[1], "second launch").data.base.commit,
      base
    );
    assert.equal(
      fs.readFileSync(path.join(cwd, "src/file.ts"), "utf-8"),
      "changed\n"
    );

    fs.writeFileSync(path.join(cwd, "extra"), "untracked");

    const abandoned = await r.run([
      "worktree",
      "abandon",
      "T1",
      "--reason",
      "stop",
    ]);

    assert.equal(abandoned.exit, 0);

    const ref = "refs/dispatch/test/abandoned/T1-2";

    const snapshot = await r.gitOut(["ls-tree", "-r", ref]);

    assert.ok(snapshot.includes(`${blobId("untracked")}\textra`));
    assert.ok(snapshot.includes(`${blobId("changed\n")}\tsrc/file.ts`));
    assert.equal(await r.gitOut(["rev-parse", "HEAD"], cwd), base);
    assert.equal(
      fs.readFileSync(path.join(cwd, "extra"), "utf-8"),
      "untracked"
    );

    const fresh = await r.run(["worktree", "create", "T1"]);

    assert.equal(fresh.exit, 0);
    assert.notEqual(launchPath(r), cwd);
  });

  it("adopts only the predicted crash worktree despite other ledger records and launches", async () => {
    const r = await readyRepo(twoTaskPlan("none"));
    const first = await r.run(["worktree", "create", "T1"]);

    assert.equal(first.exit, 0);

    const abandoned = await r.run([
      "worktree",
      "abandon",
      "T1",
      "--reason",
      "stop",
    ]);

    assert.equal(abandoned.exit, 0);

    const interrupted = await r.run(
      ["worktree", "create", "T1"],
      crash("create:after-add")
    );

    assert.equal(interrupted.exit, 2, JSON.stringify(interrupted));
    assert.equal(
      narrow(interrupted.value, isMessage).message,
      "crash",
      JSON.stringify(interrupted)
    );

    const predicted = path.join(r.session, ".state/worktrees/T1-2");
    const head = await r.gitOut(["rev-parse", "HEAD"], predicted);

    await appendRecords(
      r.session,
      {
        kind: "note",
        by: "orchestrator",
        key: "intervening",
        data: { text: "intervening" },
      },
      r.deps
    );

    const other = await r.run(["worktree", "create", "T2"]);

    assert.equal(other.exit, 0);

    const adopted = await r.run(["worktree", "create", "T1"]);

    assert.equal(adopted.exit, 0);
    assert.equal(launchPath(r), predicted);
    assert.equal(
      launchRows(r).filter(
        (record) => record.data.path === ".state/worktrees/T1-2"
      ).length,
      1
    );

    const last = defined(records(r).at(-1), "adopted writer record");

    assert.ok(isPhase(last, "writer", "launched"));
    assert.equal(last.data.base.commit, head);
  });
});

const briefFiles = (r: CheckRepo) => {
  const directory = path.join(r.session, ".state/briefs");

  return fs.existsSync(directory) ? fs.readdirSync(directory).toSorted() : [];
};

const failAfterGate = (at: string) => {
  if (at === "brief:after-gate") {
    throw new Error("render crash");
  }
};

describe("toolkit writer worktrees with a brief", () => {
  const BRIEF = ["worktree", "create", "T1", "--brief", "--host", "codex"];

  const isCreated = withFields({
    task: text,
    launch: numeric,
    path: text,
    briefPath: text,
    brief: withFields({ briefPath: text, task: text, launch: numeric }),
  });

  it("creates the worktree, renders its brief and returns briefPath in one call", async () => {
    const r = await readyRepo();
    skipLowApproval(r);
    await r.level();

    const made = await r.run(BRIEF);

    assert.equal(made.exit, 0, JSON.stringify(made));

    const value = narrow(made.value, isCreated);

    assert.equal(value.launch, 1);
    assert.equal(value.briefPath, value.brief.briefPath);
    assert.equal(path.basename(value.briefPath), "T1-1.md");
    assert.equal(fs.existsSync(value.briefPath), true);
    assert.equal(fs.existsSync(launchPath(r)), true);
    assert.equal(records(r).length, 1);
    assert.ok(
      fs.readFileSync(value.briefPath, "utf-8").includes(launchPath(r)),
      "the brief names the new worktree"
    );
  });

  it("renders on rerun after a render failure without a second worktree or launch, and relaunches a launch that has its brief file", async () => {
    const r = await readyRepo();
    skipLowApproval(r);
    await r.level();

    const failed = await r.run(BRIEF, failAfterGate);

    assert.equal(failed.exit, 2, JSON.stringify(failed));
    assert.equal(records(r).length, 1);
    assert.deepEqual(briefFiles(r), []);

    const cwd = launchPath(r);
    const rerun = await r.run(BRIEF);

    assert.equal(rerun.exit, 0, JSON.stringify(rerun));
    assert.equal(narrow(rerun.value, isCreated).launch, 1);
    assert.equal(records(r).length, 1);
    assert.equal(launchPath(r), cwd);
    assert.deepEqual(briefFiles(r), ["T1-1.md"]);

    const relaunchFailed = await r.run([...BRIEF, "--relaunch"], failAfterGate);

    assert.equal(relaunchFailed.exit, 2, JSON.stringify(relaunchFailed));
    assert.equal(records(r).length, 2);
    assert.deepEqual(briefFiles(r), ["T1-1.md"]);
  });

  it("refuses a rerun whose directory moved on or went missing", async () => {
    const r = await readyRepo();
    skipLowApproval(r);
    await r.level();
    await r.run(BRIEF, failAfterGate);

    const cwd = launchPath(r);

    fs.writeFileSync(path.join(cwd, "src/file.ts"), "moved\n");
    r.git.commit(cwd, "moved");

    const moved = await r.run(BRIEF);

    assert.equal(moved.exit, 4);
    assert.equal(moved.output.reason, "writer-open");

    fs.rmSync(cwd, { recursive: true, force: true });

    const missing = await r.run(BRIEF);

    assert.equal(missing.exit, 4);
    assert.equal(missing.output.reason, "stale-worktree");
    assert.equal(
      narrow(missing.value, isMessage).message,
      "restore with worktree create T1, then rerun with --brief"
    );

    const restored = await r.run(["worktree", "create", "T1"]);

    assert.equal(restored.exit, 0, JSON.stringify(restored));

    const rendered = await r.run(BRIEF);

    assert.equal(rendered.exit, 0, JSON.stringify(rendered));
    assert.equal(records(r).length, 1);
  });

  it("refuses until prerequisites integrate except relaunch or restore of an open launch", async () => {
    const r = await readyRepo(twoTaskPlan("none"));
    const created = await r.run(["worktree", "create", "T2"]);

    assert.equal(created.exit, 0);

    const cwd = launchPath(r);

    fs.writeFileSync(path.join(r.root, "work.plan.md"), twoTaskPlan("T1"));

    const relaunched = await r.run(["worktree", "create", "T2", "--relaunch"]);

    assert.equal(relaunched.exit, 0, JSON.stringify(relaunched));

    fs.rmSync(cwd, { recursive: true, force: true });

    const restored = await r.run(["worktree", "create", "T2"]);

    assert.equal(restored.exit, 0, JSON.stringify(restored));
    assert.equal(
      narrow(restored.value, withFields({ restored: flag })).restored,
      true
    );
    assert.equal(fs.existsSync(cwd), true);

    const abandoned = await r.run([
      "worktree",
      "abandon",
      "T2",
      "--reason",
      "stop",
    ]);

    assert.equal(abandoned.exit, 0);

    skipLowApproval(r);
    await r.level();

    const before = foldLedger(r.session).lastSeq;

    const refused = await r.run(["worktree", "create", "T2"]);

    assert.equal(refused.exit, 4, JSON.stringify(refused));
    assert.equal(
      refused.output.reason,
      "prerequisite-pending",
      JSON.stringify(refused)
    );
    assert.match(narrow(refused.value, isMessage).message, /\bT1\b/u);
    assert.equal(foldLedger(r.session).lastSeq, before);
    assert.equal(
      fs.existsSync(path.join(r.session, ".state/worktrees/T2-2")),
      false
    );

    const first = await r.run(["worktree", "create", "T1"]);

    assert.equal(first.exit, 0);

    fs.writeFileSync(path.join(launchPath(r), "src/file.ts"), "integrated\n");

    const landed = await r.run(["worktree", "land", "T1"]);

    assert.equal(landed.exit, 0, JSON.stringify(landed.output));

    const second = await r.run(["worktree", "create", "T2"]);

    assert.equal(second.exit, 0);
    assert.equal(
      fs.readFileSync(path.join(launchPath(r), "src/file.ts"), "utf-8"),
      "integrated\n"
    );
  });

  it("refuses to adopt a crash worktree that predates a prerequisite and keeps it until removed", async () => {
    const r = await readyRepo(twoTaskPlan("none"));

    const crashed = await r.run(
      ["worktree", "create", "T2"],
      crash("create:after-add")
    );

    assert.equal(crashed.exit, 2);

    const stale = path.join(r.session, ".state/worktrees/T2-1");

    fs.writeFileSync(path.join(r.root, "work.plan.md"), twoTaskPlan("T1"));

    skipLowApproval(r);
    await r.level();

    const first = await r.run(["worktree", "create", "T1"]);

    assert.equal(first.exit, 0);

    fs.writeFileSync(path.join(launchPath(r), "src/file.ts"), "integrated\n");

    const landed = await r.run(["worktree", "land", "T1"]);

    assert.equal(landed.exit, 0, JSON.stringify(landed.output));

    const refused = await r.run(["worktree", "create", "T2"]);

    assert.equal(refused.exit, 4, JSON.stringify(refused));
    assert.equal(
      refused.output.reason,
      "stale-worktree",
      JSON.stringify(refused)
    );
    assert.match(
      narrow(refused.value, isMessage).message,
      /untracked or ignored/u
    );
    assert.equal(fs.existsSync(stale), true);

    await r.gitOut(["worktree", "remove", stale]);

    const created = await r.run(["worktree", "create", "T2"]);

    assert.equal(created.exit, 0);
    assert.equal(
      fs.readFileSync(path.join(stale, "src/file.ts"), "utf-8"),
      "integrated\n"
    );
  });

  it("refuses out of scope changes before committing and recovers committed submissions", async () => {
    const r = await readyRepo();
    const created = await r.run(["worktree", "create", "T1"]);

    assert.equal(created.exit, 0);

    const cwd = launchPath(r);
    const base = await r.gitOut(["rev-parse", "HEAD"], cwd);

    fs.writeFileSync(path.join(cwd, "outside"), "outside");

    const refused = await submitStep(r);

    assert.equal(
      refused.output.reason,
      "out-of-scope",
      JSON.stringify(refused)
    );
    assertOutOfScope(refused.value);
    assert.equal(await r.gitOut(["rev-parse", "HEAD"], cwd), base);

    fs.unlinkSync(path.join(cwd, "outside"));
    fs.writeFileSync(path.join(cwd, "src/file.ts"), "submitted");

    const interrupted = await submitStep(r, (at) => {
      if (at === "submit:after-commit") {
        fs.writeFileSync(path.join(cwd, "src/file.ts"), "later");

        throw new Error("crash");
      }
    });

    assert.equal(interrupted.exit, 2, JSON.stringify(interrupted));
    assert.equal(
      narrow(interrupted.value, isMessage).message,
      "crash",
      JSON.stringify(interrupted)
    );

    const committed = await r.gitOut(["rev-parse", "HEAD"], cwd);

    const relaunched = await r.run(["worktree", "create", "T1", "--relaunch"]);

    assert.equal(
      relaunched.output.reason,
      "submit-pending",
      JSON.stringify(relaunched)
    );

    const recovered = await submitStep(r);

    assert.equal(recovered.exit, 0, JSON.stringify(recovered));
    assert.equal(await r.gitOut(["rev-parse", "HEAD"], cwd), committed);

    const last = defined(records(r).at(-1), "recovered writer record");

    assert.ok(isPhase(last, "writer", "finished"));
    assert.equal(last.data.candidate, committed);
    assert.equal(
      fs.readFileSync(path.join(cwd, "src/file.ts"), "utf-8"),
      "later"
    );
    assert.notEqual(await r.gitOut(["status", "--porcelain"], cwd), "");
  });

  it("soft resets an unrecorded submit whose committed diff exceeds ownership", async () => {
    const r = await readyRepo();
    await r.run(["worktree", "create", "T1"]);

    const cwd = launchPath(r);
    const base = await r.gitOut(["rev-parse", "HEAD"], cwd);

    fs.writeFileSync(path.join(cwd, "src/file.ts"), "submitted");

    const interrupted = await submitStep(r, crash("submit:after-commit"));

    assert.equal(interrupted.exit, 2, JSON.stringify(interrupted));
    assert.equal(
      narrow(interrupted.value, isMessage).message,
      "crash",
      JSON.stringify(interrupted)
    );

    fs.writeFileSync(path.join(cwd, "outside"), "outside");

    await r.gitOut(["add", "outside"], cwd);
    await r.gitOut(["commit", "--amend", "--no-edit"], cwd);

    const refused = await submitStep(r);

    assert.equal(refused.output.reason, "out-of-scope");
    assertOutOfScope(refused.value);
    assert.equal(await r.gitOut(["rev-parse", "HEAD"], cwd), base);
    assert.equal(
      fs.readFileSync(path.join(cwd, "outside"), "utf-8"),
      "outside"
    );
    assert.equal(
      records(r).filter((record) => record.data.phase === "finished").length,
      0
    );
  });

  it("lands undeclared tests and refuses other unlisted paths, before and after the commit", async () => {
    const r = await readyRepo(
      twoTaskPlan("none").replace(
        "#### [MODIFY] other",
        "#### [MODIFY] tests/other.test.ts"
      ),
      {
        "tests/old.test.ts": "old\n",
        "tests/gone.test.ts": "gone\n",
        "tests/other.test.ts": "other\n",
      }
    );

    await r.run(["worktree", "create", "T1"]);

    const cwd = launchPath(r);
    const base = await r.gitOut(["rev-parse", "HEAD"], cwd);

    const put = (file: string) => {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), "changed\n");
    };

    const blocked = async () => {
      const refused = await submitStep(r);

      assert.equal(refused.output.reason, "out-of-scope");

      const { message } = narrow(refused.value, isMessage);
      const [listed] = defined(/\[.*\]/u.exec(message), message);

      return parseJson(listed, listOf(text)).toSorted();
    };

    const expected = [
      "src/helpers/load.ts",
      "tests/other.test.ts (listed by T2)",
    ];

    put("tests/new.test.ts");
    put("tests/old.test.ts");
    fs.unlinkSync(path.join(cwd, "tests/gone.test.ts"));
    put("tests/other.test.ts");
    put("src/helpers/load.ts");

    assert.deepEqual(await blocked(), expected);
    assert.equal(await r.gitOut(["rev-parse", "HEAD"], cwd), base);

    fs.unlinkSync(path.join(cwd, "src/helpers/load.ts"));
    fs.writeFileSync(path.join(cwd, "tests/other.test.ts"), "other\n");

    await submitStep(r, crash("submit:after-commit"));
    put("tests/other.test.ts");
    put("src/helpers/load.ts");
    await r.gitOut(["add", "-A"], cwd);
    await r.gitOut(["commit", "--amend", "--no-edit"], cwd);

    assert.deepEqual(await blocked(), expected);

    fs.unlinkSync(path.join(cwd, "src/helpers/load.ts"));
    fs.writeFileSync(path.join(cwd, "tests/other.test.ts"), "other\n");

    const landed = await submitStep(r);

    assert.equal(landed.exit, 0, JSON.stringify(landed));
  });

  it("renders the brief of an open launch that has none on a briefed relaunch", async () => {
    const r = await readyRepo();
    skipLowApproval(r);
    await r.level();

    const made = await r.run(["worktree", "create", "T1"]);

    assert.equal(made.exit, 0);

    const briefed = await r.run([
      "worktree",
      "create",
      "T1",
      "--brief",
      "--host",
      "codex",
      "--relaunch",
    ]);

    assert.equal(briefed.exit, 0, JSON.stringify(briefed));
    assert.equal(records(r).length, 1);
    assert.equal(
      fs.existsSync(path.join(r.session, ".state/briefs/T1-1.md")),
      true
    );
  });
});

const utilityPlan = FILE_PLAN.replace(
  "### T1 — File\n",
  "### T1 — File\n- Tier: utility\n"
);

const lastTier = (r: CheckRepo) => launchRows(r).at(-1)?.data.tier;

const created = withFields({ launch: numeric });

const briefed = withFields({
  launch: numeric,
  restored: optional(flag),
  brief: withFields({ launch: numeric, tier: text }),
});

const TIER = ["worktree", "create", "T1", "--tier", "coding"];
const HOST = ["--brief", "--host", "codex"];
const ABANDON = ["worktree", "abandon", "T1", "--reason", "stop"];

/** A repository on the plan whose T1 declares `Tier: utility`, ready for a briefed launch on a host without a utility entry. */
const utilityRepo = async () => {
  const r = await readyRepo(utilityPlan);

  skipLowApproval(r);
  await r.level();

  return r;
};

describe("writer tier escalation", () => {
  it("launches a fresh utility task on coding and carries the tier past abandon", async () => {
    const r = await utilityRepo();
    const refused = await r.run(["worktree", "create", "T1", ...HOST]);

    assert.equal(refused.output.reason, "config-invalid");

    const fresh = await r.run([...TIER, ...HOST]);

    assert.equal(fresh.exit, 0, JSON.stringify(fresh));
    assert.equal(narrow(fresh.value, briefed).brief.tier, "coding");
    assert.equal(lastTier(r), "coding");

    const abandoned = await r.run(ABANDON);

    assert.equal(abandoned.exit, 0);

    const again = await r.run(["worktree", "create", "T1", ...HOST]);

    assert.equal(again.exit, 0, JSON.stringify(again));
    assert.equal(narrow(again.value, briefed).brief.tier, "coding");
    assert.equal(lastTier(r), "coding");
  });

  it("escalates on relaunch and a later relaunch keeps the tier without the flag", async () => {
    const r = await utilityRepo();
    await r.run(["worktree", "create", "T1"]);
    assert.equal(lastTier(r), undefined);

    const escalated = await r.run([...TIER, "--relaunch"]);

    assert.equal(narrow(escalated.value, created).launch, 2);
    assert.equal(lastTier(r), "coding");

    await r.run(["worktree", "create", "T1", "--relaunch"]);
    assert.equal(launchRows(r).length, 3);
    assert.equal(lastTier(r), "coding");
  });

  for (const extra of [[], ["--relaunch"]]) {
    it(`supersedes the open launch once on a briefed rerun ${extra.join(" ")}`, async () => {
      const r = await utilityRepo();
      await r.run(["worktree", "create", "T1"]);

      for (let call = 0; call < 2; call += 1) {
        const rerun = await r.run([...TIER, ...HOST, ...(call ? [] : extra)]);
        const value = narrow(rerun.value, briefed);

        assert.equal(rerun.exit, 0, JSON.stringify(rerun));
        assert.deepEqual([value.launch, value.brief.launch], [2, 2]);
        assert.equal(value.brief.tier, "coding");
        assert.equal(launchRows(r).length, 2);
        assert.equal(lastTier(r), "coding");
      }

      assert.deepEqual(briefFiles(r), ["T1-2.md"]);
    });
  }

  it("supersedes the launch once when it restores a missing directory", async () => {
    const r = await utilityRepo();
    await r.run(["worktree", "create", "T1"]);

    for (let call = 0; call < 2; call += 1) {
      fs.rmSync(launchPath(r), { recursive: true, force: true });
      const restored = await r.run(TIER);

      const value = narrow(
        restored.value,
        withFields({ launch: numeric, restored: flag })
      );

      assert.equal(value.restored, true);
      assert.equal(value.launch, 2);
      assert.equal(launchRows(r).length, 2);
      assert.equal(lastTier(r), "coding");
    }
  });

  it("keeps the tier after an abort of a finished candidate", async () => {
    const r = await utilityRepo();
    await r.run(TIER);
    fs.writeFileSync(path.join(launchPath(r), "src/file.ts"), "done\n");
    const submitted = await submitStep(r);

    assert.equal(submitted.exit, 0);

    const aborted = await r.run([
      "worktree",
      "abort",
      "T1",
      "--reason",
      "reject",
    ]);

    assert.equal(aborted.exit, 0, JSON.stringify(aborted));
    const fresh = await r.run(["worktree", "create", "T1"]);

    assert.equal(fresh.exit, 0);
    assert.equal(launchRows(r).length, 2);
    assert.equal(lastTier(r), "coding");
  });

  it("refuses any other tier value before a worktree or record", async () => {
    const r = await utilityRepo();

    const refused = await r.run([
      "worktree",
      "create",
      "T1",
      "--tier",
      "utility",
    ]);

    assert.equal(refused.output.reason, "invalid-input");
    assert.equal(records(r).length, 0);
    assert.equal(
      fs.existsSync(path.join(r.session, ".state/worktrees/T1-1")),
      false
    );
  });
});

describe("worktree abandon keeps committed and uncommitted work", () => {
  const ref = "refs/dispatch/test/abandoned/T1-1";

  for (const commits of [0, 1]) {
    for (const dirty of [false, true]) {
      it(`${commits ? "a commit" : "no commit"} beyond base, ${dirty ? "dirty" : "clean"}`, async () => {
        const r = await readyRepo();
        await r.run(["worktree", "create", "T1"]);

        const cwd = launchPath(r);

        if (commits > 0) {
          fs.writeFileSync(path.join(cwd, "src/file.ts"), "committed\n");
          r.git.commit(cwd, "committed");
        }

        if (dirty) {
          fs.writeFileSync(path.join(cwd, "src/file.ts"), "modified\n");
          fs.writeFileSync(path.join(cwd, "extra"), "untracked");
        }

        const head = await r.gitOut(["rev-parse", "HEAD"], cwd);
        const abandoned = await r.run(ABANDON);

        assert.equal(abandoned.exit, 0, JSON.stringify(abandoned));

        if (commits === 0 && !dirty) {
          await assert.rejects(r.gitOut(["rev-parse", "--verify", ref]));
        } else {
          assert.equal(
            await r.gitOut(["rev-parse", dirty ? `${ref}^` : ref]),
            head
          );
        }

        if (dirty) {
          const tree = await r.gitOut(["ls-tree", "-r", ref]);

          assert.ok(tree.includes(`${blobId("modified\n")}\tsrc/file.ts`));
          assert.ok(tree.includes(`${blobId("untracked")}\textra`));
        }

        const fresh = await r.run(["worktree", "create", "T1"]);

        assert.equal(fresh.exit, 0);
        assert.notEqual(launchPath(r), cwd);
      });
    }
  }
});

const briefedCreate = (task: string) => [
  "worktree",
  "create",
  task,
  "--brief",
  "--host",
  "codex",
];

const lintWarned = withFields({
  lintWarnings: optional(listOf(text)),
});

const briefReady = async (source: string, files = {}, baseline = true) => {
  const r = baseline
    ? await readyRepo(source, files)
    : await checkRepo(source, files);

  skipLowApproval(r);
  await r.level();

  return r;
};

describe("writer brief lint gate", () => {
  it("refuses a briefed create on a plan with lint errors and leaves no worktree, record or brief", async () => {
    const r = await briefReady(
      FILE_PLAN.replace("implements behavior.", "see `src/file.ts:9`."),
      {},
      false
    );

    const refused = await r.run(briefedCreate("T1"));

    assert.equal(refused.exit, 4, JSON.stringify(refused));
    assert.equal(refused.output.reason, "lint-errors");
    assert.match(refused.output.summary, /broken-citation/u);
    assert.deepEqual(records(r), []);
    assert.deepEqual(briefFiles(r), []);
    assert.equal(
      fs.existsSync(path.join(r.session, ".state/worktrees")),
      false
    );
  });

  it("returns every lint warning from a briefed create and brief render, and no key for a clean plan", async () => {
    for (const [source, codes] of [
      [warnedPlan(), ["missing-seams", "missing-section"]],
      [cleanPlan(), []],
    ] as const) {
      const r = await briefReady(source);

      for (const args of [
        briefedCreate("T1"),
        ["brief", "render", "T1", "--host", "codex"],
      ]) {
        const result = await r.run(args);

        assert.equal(result.exit, 0, JSON.stringify(result));
        const value = narrow(result.value, jsonObject);
        const { lintWarnings = [] } = narrow(value, lintWarned);

        assert.equal("lintWarnings" in value, codes.length > 0);
        assert.equal(lintWarnings.length, codes.length);

        for (const code of codes) {
          assert.ok(lintWarnings.some((line) => line.includes(` ${code}: `)));
        }
      }
    }
  });

  it("briefs a later task after a landed task shortened a file that the plan cites by line", async () => {
    const r = await briefReady(
      twoTaskPlan("T1").replace("other.", "follows `src/file.ts:3`."),
      { "src/file.ts": "one\ntwo\nthree\n" }
    );

    await write(r);
    const landed = await r.run(["worktree", "land", "T1", "--no-check"]);

    assert.equal(landed.exit, 0, JSON.stringify(landed));
    assert.equal(
      fs.readFileSync(path.join(r.integration, "src/file.ts"), "utf-8"),
      "writer\n"
    );

    const next = await r.run(briefedCreate("T2"));

    assert.equal(next.exit, 0, JSON.stringify(next));
  });
});

const approvedRepo = async (source = noCheckPlan) => {
  const r = await checkRepo(source);
  skipLowApproval(r);
  await r.level();

  return r;
};

const createT1 = async (r: CheckRepo, brief = false) =>
  await r.run([
    "worktree",
    "create",
    "T1",
    ...(brief ? ["--brief", "--host", "claude"] : []),
  ]);

describe("toolkit writer creation behind a plan review", () => {
  const REVIEW = "plan-work.plan";

  const mustFinding = {
    id: "R1-F001",
    severity: "MUST",
    category: "correctness",
    locus: "§ Work",
    defect: "Defect",
    proposedFix: "Fix",
    sources: ["claude[0]"],
    scope: "in",
  };

  const planRound = (
    r: CheckRepo,
    findings?: JsonObject[],
    reviewed: string = noCheckPlan
  ) => {
    const root = (name: string) =>
      fs.realpathSync.native(path.join(r.root, name));

    saveRound(r.session, REVIEW, 1, {
      metadata: {
        cap: 3,
        startSeq: 0,
        rulingSnapshot: "[]",
        target: artifactHash("plan", reviewed),
        roster: [],
        spec: {
          path: root("work.spec.md"),
          hash: artifactHash("spec", minimalSpec()),
        },
        artifactPath: root("work.plan.md"),
      },
      findings,
    });
  };

  for (const brief of [false, true]) {
    it(`refuses the first writer while the review is open ${brief ? "with" : "without"} --brief and leaves nothing behind`, async () => {
      const r = await approvedRepo();
      planRound(r);

      const worktrees = await r.gitOut(["worktree", "list", "--porcelain"]);
      const refused = await createT1(r, brief);

      assert.equal(refused.exit, 4);
      assert.equal(refused.output.reason, "plan-review-open");
      assert.equal(rowsOf(foldLedger(r.session), "writer").length, 0);
      assert.equal(rowsOf(foldLedger(r.session), "integrate").length, 0);
      assert.equal(
        await r.gitOut(["worktree", "list", "--porcelain"]),
        worktrees
      );
      assert.equal(
        fs.existsSync(path.join(r.session, ".state/worktrees")),
        false
      );

      planRound(r, []);

      const launched = await createT1(r, brief);

      assert.equal(launched.exit, 0, JSON.stringify(launched));
    });
  }

  it("holds the first writer for an accepted MUST despite a lite note, until the user closes", async () => {
    const r = await approvedRepo();
    // The round read the plan before its fix, so only the lite note names the current one.
    planRound(r, [mustFinding], noCheckPlan.replace("Works", "Broken"));

    const add = async (record: JsonObject) =>
      await appendRecords(r.session, record, r.deps);

    await add({
      kind: "ruling",
      key: "ruling:accepted",
      by: "orchestrator",
      data: {
        subject: `review:${REVIEW}:R1-F001`,
        ruling: "accepted",
        rationale: "Confirmed",
        fix: "proposed",
      },
    });
    await add({
      kind: "note",
      key: `fix-review-lite:${REVIEW}:1:1`,
      by: "orchestrator",
      data: {
        text: `mode=reviewed; hash=${artifactHash("plan", noCheckPlan)}; kind plan`,
      },
    });
    const held = await createT1(r);
    assert.equal(held.output.reason, "plan-review-open");

    await add({
      kind: "escalation",
      key: "ceiling:close",
      by: "user",
      quote: "close it",
      data: {
        id: `ceiling:${REVIEW}:5`,
        state: "resolved",
        summary: "close: go on",
      },
    });

    const launched = await createT1(r);
    assert.equal(launched.exit, 0, JSON.stringify(launched));
  });

  it("creates the writer after a ceiling is resolved with defer:", async () => {
    const r = await approvedRepo();
    planRound(r, [mustFinding]);

    const add = async (record: JsonObject) =>
      await appendRecords(r.session, record, r.deps);

    await add({
      kind: "escalation",
      key: "ceiling:open",
      by: "tool",
      data: { id: `ceiling:${REVIEW}:3`, state: "open", summary: "ceiling" },
    });
    const held = await createT1(r);
    assert.equal(held.output.reason, "plan-review-open");

    await add({
      kind: "escalation",
      key: "ceiling:defer",
      by: "user",
      quote: "defer them",
      data: {
        id: `ceiling:${REVIEW}:3`,
        state: "resolved",
        summary: "defer: follow up",
      },
    });
    await add({
      kind: "ruling",
      key: "ruling:deferred",
      by: "orchestrator",
      data: {
        subject: `review:${REVIEW}:R1-F001`,
        ruling: "deferred",
        rationale: "Deferred by the user",
      },
    });

    const launched = await createT1(r);
    assert.equal(launched.exit, 0);
  });

  it("never refuses for an open review after the first launch", async () => {
    const r = await approvedRepo();
    const first = await createT1(r);
    assert.equal(first.exit, 0);
    planRound(r);

    // The open launch refuses on its own, so the call passed the review gate.
    const again = await createT1(r);
    assert.equal(again.output.reason, "writer-open");
  });
});

describe("worktree create baseline gate", () => {
  for (const brief of [false, true]) {
    it(`refuses baseline-pending on first launch ${brief ? "with" : "without"} --brief and leaves nothing behind`, async () => {
      const r = await approvedRepo(FILE_PLAN);
      const worktrees = await r.gitOut(["worktree", "list", "--porcelain"]);

      const refused = await createT1(r, brief);

      assert.equal(refused.exit, 4, JSON.stringify(refused));
      assert.equal(refused.output.reason, "baseline-pending");
      assert.equal(refused.output.help, "check run");
      assert.equal(rowsOf(foldLedger(r.session), "writer").length, 0);
      assert.equal(
        await r.gitOut(["worktree", "list", "--porcelain"]),
        worktrees
      );
      assert.equal(
        fs.existsSync(path.join(r.session, ".state/worktrees")),
        false
      );

      const baseline = await r.run(["check", "run"]);

      assert.equal(baseline.exit, 0, JSON.stringify(baseline.output));

      const launched = await createT1(r, brief);

      assert.equal(launched.exit, 0, JSON.stringify(launched));
    });
  }

  it("refuses unapproved --brief before baseline-pending", async () => {
    const r = await checkRepo(FILE_PLAN);

    const refused = await createT1(r, true);

    assert.equal(refused.exit, 4, JSON.stringify(refused));
    assert.equal(refused.output.reason, "missing-approval");
    assert.equal(rowsOf(foldLedger(r.session), "writer").length, 0);
  });

  it("allows first launch without baseline when the plan declares no checks", async () => {
    const r = await approvedRepo(noCheckPlan);

    const launched = await createT1(r, true);

    assert.equal(launched.exit, 0, JSON.stringify(launched));
  });

  it("does not block subsequent launches after the first writer launch even when HEAD moves", async () => {
    const r = await readyRepo(twoTaskPlan("none"));
    skipLowApproval(r);
    await r.level();

    const first = await createT1(r, true);

    assert.equal(first.exit, 0, JSON.stringify(first));

    // Move integration HEAD so baseline evidence is now stale.
    r.commitInIntegration("src/file.ts", "moved\n");

    const second = await r.run(briefedCreate("T2"));

    assert.equal(second.exit, 0, JSON.stringify(second));
  });
});
