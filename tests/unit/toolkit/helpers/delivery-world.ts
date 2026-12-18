import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { JsonObject } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { readManifest } from "../../../../skills/dispatch/scripts/lib/session.ts";
import { main } from "../../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  checks as planChecks,
  loadPlan,
} from "../../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { latest } from "../../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  abandonedRef,
  candidateRef,
} from "../../../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  contextMapSource,
  planSource,
} from "../../../e2e/helpers/toolkit-repo.ts";
import {
  defined,
  parseJson,
  listOf,
  optional,
  text,
  withFields,
} from "../../../helpers/guards.ts";
import { gitModel } from "./git-model.ts";
import { sessionFixture } from "./session.ts";

export const BRANCH = "dispatch/test/integration";
export const INTEGRATION = ".state/worktrees/integration";
export const HASH = `sha256:${"a".repeat(64)}`;

const cleanupValue = withFields({
  removed: listOf(text),
  kept: listOf(
    withFields({
      path: text,
      reason: text,
      code: optional(text),
      message: optional(text),
      recoveryPath: optional(text),
      paths: optional(listOf(text)),
    })
  ),
});

const slash = (file: string) => file.replaceAll("\\", "/");

/**
 * A repository on the Git model with the integration worktree opened and the session ledger of a delivery in flight.
 * Worktrees are registered the way Git leaves them: model registration, `.git/worktrees/<name>` control files and the `.git` link file.
 */
export type World = Awaited<ReturnType<typeof world>>;

export const world = async (options: { bound?: boolean } = {}) => {
  const f = sessionFixture({ memory: true });
  // A test may push more prefixes after the commits it wants to keep tracked.
  const ignored = [".scratch", "ignored"];
  const model = gitModel(ignored);
  const { root, session } = f;

  f.deps.run = model.run;
  // NOTE: the memory FS cannot rename a directory, so the Windows move probe stays out of these rows.
  f.deps.hostOs = "linux";
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/file.ts"), "initial\n");

  if (options.bound === true) {
    fs.writeFileSync(path.join(root, "work.plan.md"), planSource);
    fs.writeFileSync(path.join(root, "work.plan.context.md"), contextMapSource);
    fs.writeFileSync(
      path.join(root, "work.spec.md"),
      "# Spec\n\n> **Status:** draft\n\n## Requirements\n### REQ-1 — Work\n- Acceptance: works\n"
    );
  }

  const base = model.commit(root, "base");

  const git = async (cwd: string, ...args: string[]) => {
    const out = await model.run(["git", ...args], { cwd });

    assert.equal(out.exit, 0, out.stderr);

    return out.stdout.trim();
  };

  const control = (dir: string) => {
    const admin = path.join(root, ".git", "worktrees", path.basename(dir));

    fs.mkdirSync(admin, { recursive: true });
    fs.writeFileSync(path.join(admin, "commondir"), "../..\n");
    fs.writeFileSync(path.join(admin, "gitdir"), `${slash(dir)}/.git\n`);
    fs.writeFileSync(path.join(admin, "HEAD"), "0".repeat(40));
    fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${slash(admin)}\n`);
  };

  const add = async (
    kind: string,
    data: JsonObject,
    key?: string,
    by = "tool"
  ) => {
    await appendRecords(
      session,
      { kind, by, ...(key !== undefined && { key }), data },
      f.deps
    );
  };

  if (options.bound === true) {
    await appendRecords(
      session,
      {
        kind: "bind",
        by: "orchestrator",
        key: "bind",
        data: { spec: "work.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );

    const bound = currentHashes(root, latest(foldLedger(session), "bind"));

    await appendRecords(
      session,
      {
        kind: "confirm",
        by: "user",
        quote: "confirmed",
        key: "confirm",
        data: { spec: bound.spec },
      },
      f.deps
    );
    await appendRecords(
      session,
      {
        kind: "level",
        by: "orchestrator",
        key: "level:3",
        data: { level: "low" },
      },
      f.deps
    );
  }

  const dest = { path: root, branch: "main" };
  const integration = path.join(session, INTEGRATION);

  const registered = async () => {
    const listing = await git(root, "worktree", "list", "--porcelain");

    return listing
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => path.resolve(line.slice(9)));
  };

  const isRegistered = async (dir: string) => {
    const dirs = await registered();

    return dirs.some(
      (one) => one.toLowerCase() === path.resolve(dir).toLowerCase()
    );
  };

  await git(root, "worktree", "add", "-b", BRANCH, integration, base);
  control(integration);
  await add("integrate", {
    phase: "opened",
    path: INTEGRATION,
    branch: BRANCH,
    base,
    dest,
  });

  let launches = 0;

  /** Launches T1 into its own detached worktree at the base commit. */
  const launch = async () => {
    launches += 1;

    const relative = `.state/worktrees/T1-${launches}`;
    const dir = path.join(session, relative);

    model.worktree(dir, base);
    control(dir);
    await add("writer", {
      phase: "launched",
      task: "T1",
      path: relative,
      base: { commit: base, taskSection: HASH, seq: 4 },
    });

    return { relative, dir, number: launches };
  };

  type Writer = Awaited<ReturnType<typeof launch>>;

  /** The commit `worktree abandon` keeps for a writer: its working tree on a temporary index, parented on the base. */
  const snapshot = async (dir: string) => {
    const env = {
      GIT_INDEX_FILE: path.join(session, ".state/tmp", "snapshot.index"),
    };

    const step = async (...args: string[]) => {
      const out = await model.run(["git", ...args], { cwd: dir, env });

      assert.equal(out.exit, 0, out.stderr);

      return out.stdout.trim();
    };

    await step("read-tree", "HEAD");
    await step("add", "-A");

    const tree = await step("write-tree");

    return await git(root, "commit-tree", tree, "-p", base, "-m", "snapshot");
  };

  const setRef = async (name: string, commit: string) => {
    await git(root, "update-ref", name, commit);
  };

  /** The writer edits `src/file.ts` and finishes with a candidate; `integrated` adds the cherry-pick records and the integration commit. */
  const finish = async (
    writer: Writer,
    content = `work ${writer.number}\n`
  ) => {
    fs.writeFileSync(path.join(writer.dir, "src/file.ts"), content);

    const candidate = model.commit(writer.dir, `T1 ${writer.number}`);

    await setRef(candidateRef("test", "T1", writer.number), candidate);
    await add("writer", {
      phase: "finished",
      task: "T1",
      launch: writer.number,
      candidate,
    });

    return candidate;
  };

  const integrate = async (writer: Writer, candidate: string) => {
    await add(
      "integrate",
      { phase: "started", task: "T1", candidate },
      `integrate-started:T1:${writer.number}:${candidate}`
    );
    fs.writeFileSync(
      path.join(integration, "src/file.ts"),
      `work ${writer.number}\n`
    );

    const commit = model.commit(integration, `integrated ${writer.number}`);

    await add("integrate", { phase: "done", task: "T1", commit });

    return commit;
  };

  /** Records a landed delivery of the integration head and the caller commit that followed it. */
  const deliver = async () => {
    const source = await git(integration, "rev-parse", "HEAD");

    await add("integrate", {
      phase: "verification",
      cycle: 1,
      outcome: "no-op",
      head: base,
      reason: "fixture",
      open: [],
    });
    await add("integrate", {
      phase: "deliver-started",
      dest,
      from: base,
      source,
    });
    await add("integrate", { phase: "delivered", dest, from: base, source });
    await add("integrate", { phase: "committed", commit: source, source });

    return source;
  };

  const abandon = async (writer: Writer, reason = "preserve snapshot") => {
    const saved = await snapshot(writer.dir);

    await setRef(abandonedRef("test", "T1", writer.number), saved);
    await add("writer", {
      phase: "abandoned",
      task: "T1",
      launch: writer.number,
      reason,
    });

    return saved;
  };

  const close = async () => {
    await add("integrate", { phase: "closed", reason: "stop" });
  };

  const cleanup = async () => {
    f.lines.length = 0;

    const exit = await main(
      ["worktree", "cleanup", "--session", session],
      f.deps
    );

    const output = f.output();

    return {
      exit,
      reason: output.reason,
      value: parseJson(output.summary, cleanupValue),
    };
  };

  const has = async (name: string) => (await ref(name)) !== undefined;

  const setRefAlias = setRef;

  /** A finished clean review round of the integration at its current head, as `review run` leaves it. */
  const review = async (round = 1, findings: JsonObject[] = []) => {
    const dir = path.join(
      session,
      `.state/reviews/code-integration/round-${round}`
    );

    fs.mkdirSync(path.join(dir, "gen-1/slots"), { recursive: true });

    const hashes = currentHashes(root, latest(foldLedger(session), "bind"));
    const head = await git(integration, "rev-parse", "HEAD");

    fs.writeFileSync(
      path.join(dir, "round.json"),
      JSON.stringify({
        round,
        startSeq: foldLedger(session).lastSeq,
        generation: 1,
        cap: 3,
        roster: [
          { slot: "reviewer" },
          { slot: "unused-reserve", reserve: true },
        ],
        scope: "Full review",
        artifacts: hashes,
        spec: { path: path.join(root, "work.spec.md"), hash: hashes.spec },
        target: { base, head },
      })
    );
    fs.writeFileSync(
      path.join(dir, "gen-1/slots/reviewer.json"),
      JSON.stringify({
        slot: "reviewer",
        state: "done",
        text: '{"status":"CLEAN","findings":[]}',
      })
    );
    fs.writeFileSync(
      path.join(dir, "findings.json"),
      JSON.stringify({
        review: "code-integration",
        round,
        failed: [],
        findings,
      })
    );
  };

  /** Current check evidence for every automated criterion on the integration head tree. */
  const evidence = async () => {
    const tree = await git(integration, "rev-parse", "HEAD^{tree}");

    const rows = planChecks(
      loadPlan(foldLedger(session), readManifest(session))
    ).filter(
      (c) => c.evidenceClass !== "review" && c.evidenceClass !== "inspect"
    );

    for (const check of rows) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep one order
      await add(
        "evidence",
        {
          criterion: check.criterion,
          commandDigest: check.commandDigest,
          tree,
          clean: true,
          before: tree,
          after: tree,
          exit: 0,
          path: `.state/evidence/${check.criterion}.json`,
        },
        `ev-${check.criterion}-${tree}`
      );
    }
  };

  /** The check evidence and the verification outcome a delivery needs, recorded by the orchestrator. */
  const prove = async () => {
    await evidence();
    await add(
      "integrate",
      {
        phase: "verification",
        cycle: 1,
        outcome: "no-op",
        head: base,
        reason: "fixture",
        open: [],
      },
      undefined,
      "orchestrator"
    );
  };

  const deliverCli = async (args: string[] = []) => {
    f.lines.length = 0;

    const exit = await main(
      [
        "worktree",
        "deliver",
        "--message",
        "deliver the increment",
        ...args,
        "--session",
        session,
      ],
      f.deps
    );

    return { exit, ...f.output() };
  };

  const ref = async (name: string) => {
    const out = await model.run(
      ["git", "rev-parse", "--verify", "--quiet", name],
      {
        cwd: root,
      }
    );

    return out.exit === 0 ? out.stdout.trim() : undefined;
  };

  return {
    f,
    model,
    ignored,
    root,
    session,
    base,
    integration,
    git,
    add,
    launch,
    finish,
    integrate,
    deliver,
    abandon,
    close,
    cleanup,
    ref,
    review,
    prove,
    evidence,
    deliverCli,
    has,
    setRef: setRefAlias,
    isRegistered,
    registered,
    relative: (dir: string) => slash(path.relative(session, dir)),
  };
};

/** A writer that landed and an integration that holds its commit, undelivered: what `worktree land` leaves. */
export const landed = async (options: { bound?: boolean } = {}) => {
  const w = await world(options);
  const writer = await w.launch();
  const candidate = await w.finish(writer);

  await w.integrate(writer, candidate);

  return { w, writer, candidate };
};

interface Kept {
  kept: readonly {
    path: string;
    reason: string;
    code?: string | undefined;
    message?: string | undefined;
    recoveryPath?: string | undefined;
  }[];
}

export const row = (value: Kept, relative: string) =>
  defined(
    value.kept.find((one) => one.path === relative),
    `kept row of ${relative}`
  );

export const same = (left: string, right: string) =>
  path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
