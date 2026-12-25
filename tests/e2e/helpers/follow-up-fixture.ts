// Sessions whose delivery landed, and what the follow-up tests do with them.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { currentBase } from "../../../skills/dispatch/scripts/toolkit/integration-state.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { binding } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { writeFiles } from "../../helpers/files.ts";
import {
  flag,
  listOf,
  narrow,
  numeric,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { doneSlot, saveRound } from "../../helpers/review-round.ts";
import { writeStory } from "../../helpers/story.ts";
import { prepared, ref as sourceRef } from "./deliver-fixture.ts";
import type { Repo } from "./deliver-fixture.ts";
import { gitHook, head, refused } from "./delivery-run.ts";
import { snapshot } from "./repo-snapshot.ts";
import { DELIVER, ruleFixesUnaffected } from "./toolkit-repo.ts";

export const REOPEN = ["worktree", "reopen"];
export const DROP = ["worktree", "drop", "--reason", "not wanted"];

export const SQUASH = ["worktree", "squash", "--message", "one commit for all"];

const reopenedGuard = withFields({
  path: text,
  followUp: numeric,
  base: text,
  included: listOf(withFields({ commit: text, reason: text })),
  others: listOf(withFields({ commit: text, reason: text })),
  othersTotal: numeric,
  reused: optional(flag),
});

const squashedGuard = withFields({
  commit: text,
  replaced: listOf(text),
  ref: text,
});

const droppedGuard = withFields({
  dropped: numeric,
  ref: text,
  restored: listOf(text),
  removed: listOf(text),
});

const resumeGuard = withFields({
  reason: text,
  action: optional(text),
  guide: optional(text),
});

export const succeeds = async (
  r: Repo,
  args: string[],
  hook?: Parameters<Repo["run"]>[1]
) => {
  const result = await r.run(args, hook);

  assert.equal(result.exit, 0, JSON.stringify(result.output));

  return result.value;
};

export const reopen = async (r: Repo, ...args: string[]) =>
  narrow(await succeeds(r, [...REOPEN, ...args]), reopenedGuard);

export const drop = async (r: Repo) =>
  narrow(await succeeds(r, DROP), droppedGuard);

export const squash = async (r: Repo) =>
  narrow(await succeeds(r, SQUASH), squashedGuard);

export const resume = async (r: Repo) => {
  const { reason, action, guide } = narrow(
    await succeeds(r, ["status", "show", "--resume"]),
    resumeGuard
  );

  return { reason, action, guide };
};

export const resumesAt = async (r: Repo, reason: string) => {
  const step = await resume(r);

  assert.equal(step.reason, reason);
};

/** Expects a refusal for a malformed or impossible request, and returns its message. */
export const rejects = async (r: Repo, args: string[]) => {
  const { exit, output } = await r.run(args);

  assert.equal(output.reason, "invalid-input", JSON.stringify(output));
  assert.equal(exit, 1);

  return output.summary ?? "";
};

/** Runs `args` and stops the call at the hook `point`, as a crash there does. */
export const stopAt = async (r: Repo, args: string[], point: string) => {
  let reached = false;

  const stopped = await r.run(args, (name) => {
    if (name === point) {
      reached = true;

      throw new Error(`stop at ${point}`);
    }
  });

  assert.ok(reached, `${point}: ${JSON.stringify(stopped.output)}`);
  assert.equal(stopped.exit, 2);
};

/** Saves a clean integration review round that `status show --resume` can read, reviewed at the integration HEAD. */
export const reviewRound = (r: Repo, round: number) => {
  const fold = foldLedger(r.session);
  const hashes = currentHashes(r.root, binding(fold));
  const slot = "codex[0]";

  saveRound(r.session, "code-integration", round, {
    metadata: {
      cap: 3,
      level: "low",
      pins: null,
      startSeq: fold.lastSeq,
      scope: "Full review",
      spec: { path: path.join(r.root, "work.spec.md"), hash: hashes.spec },
      artifacts: hashes,
      target: {
        base: currentBase(fold),
        head: r.git(["rev-parse", "HEAD"], r.integration),
      },
      roster: [
        { slot, platform: "codex", index: 0, native: false, reserve: false },
      ],
    },
    slots: [
      doneSlot(slot, {
        responder: { slot, platform: "codex", model: null, native: false },
      }),
    ],
    findings: [],
  });
};

/** Lands the integration as `worktree deliver` leaves it: one caller commit, the source ref and the records. The real call takes about 70 Git processes, and the tests make it where they judge it. */
export const recordLanding = async (r: Repo) => {
  const from = head(r);
  const source = r.git(["rev-parse", "HEAD"], r.integration);

  r.git(["read-tree", "-m", "-u", "HEAD", source]);
  r.git(["commit", "-qm", "deliver the increment"]);
  r.git(["update-ref", sourceRef, source]);

  const data = { dest: { path: r.root, branch: "main" }, from, source };

  await appendRecords(
    r.session,
    [
      { phase: "deliver-started", ...data },
      { phase: "delivered", ...data },
      { phase: "committed", commit: head(r), source },
    ].map((row) => ({ kind: "integrate", by: "tool", data: row })),
    r.deps
  );
};

/** A session whose delivery landed and that has no page or completion note yet. */
export const delivered = snapshot("follow-up-delivered", async () => {
  const { r } = await prepared();

  reviewRound(r, 1);
  await r.seedDeliverable();
  await recordLanding(r);

  return { r };
});

/** A completed session whose worktrees are cleaned up. */
export const finished = snapshot("follow-up-finished", async () => {
  const { r } = await delivered();

  await succeeds(r, ["report", "render"]);
  await succeeds(r, ["report", "complete"]);
  await succeeds(r, ["worktree", "cleanup"]);

  return { r };
});

/** Commits `files` on the caller's branch, outside Dispatch. */
export const callerCommit = (
  r: Repo,
  message: string,
  files: Record<string, string>
) => {
  writeFiles(r.root, files);
  r.git(["add", "--", ...Object.keys(files)]);
  r.git(["commit", "-qm", message]);

  return head(r);
};

export const tweak = async (r: Repo, content: string) => {
  writeFiles(r.integration, { "src/file.ts": content });
  await succeeds(r, ["worktree", "commit", "--reason", "tweak the file"]);

  return r.git(["rev-parse", "HEAD"], r.integration);
};

/** Gives the follow-up its checks, light review, proof rulings and story. */
export const settle = async (r: Repo) => {
  await ruleFixesUnaffected(r);
  await writeStory(r);
};

const ARTIFACTS = [
  "../work.spec.md",
  "../work.plan.md",
  "work.story.json",
  "work.walkthrough.html",
  "verification-summary.md",
];

export const read = (file: string) =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : null;

/** What a drop must bring back: the next step, the live records, the artifacts and the integration position. */
export const state = async (r: Repo) => ({
  resume: await resume(r),
  records: foldLedger(r.session).records.map(({ seq }) => seq),
  files: ARTIFACTS.map((name) => read(path.join(r.session, name))),
  source: r.git(["rev-parse", sourceRef]),
});

/** A finished session with a proved follow-up at `work`; `before` is its state at the reopening. */
export const settled = snapshot("follow-up-settled", async () => {
  const { r } = await finished();
  const before = JSON.stringify(await state(r));

  await reopen(r);

  const work = await tweak(r, "tweaked\n");

  await settle(r);
  await succeeds(r, ["report", "render"]);

  return { r, before, work };
});

/** Delivers `settled` work up to a caller commit that a hook refuses, which leaves its files in the caller. */
export const failCommit = async (r: Repo) => {
  gitHook(r, "pre-commit", "exit 1");
  refused(await r.run(DELIVER), "commit-failed");
  fs.rmSync(path.join(r.root, ".git/hooks/pre-commit"));
  assert.equal(read(path.join(r.root, "src/file.ts")), "tweaked\n");
};

/** A session with two landed commits, one on the other. */
export const twice = snapshot("squash-twice", async () => {
  const { r } = await delivered();
  const first = head(r);

  await reopen(r);
  await tweak(r, "tweaked\n");
  await settle(r);
  await recordLanding(r);

  return { r, first, second: head(r) };
});
