import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { reviewBase } from "../../../skills/dispatch/scripts/toolkit/integration-state.ts";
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
import {
  callerCommit,
  gitHook,
  head,
  integrationHead,
  refused,
  resume,
  succeeds,
} from "./delivery-run.ts";
import { snapshot } from "./repo-snapshot.ts";
import { DELIVER, ruleFixesUnaffected } from "./toolkit-repo.ts";
import type { ToolkitRepo } from "./toolkit-repo.ts";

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

export const reopen = async (r: ToolkitRepo, ...args: string[]) =>
  narrow(await succeeds(r, [...REOPEN, ...args]), reopenedGuard);

export const drop = async (r: ToolkitRepo) =>
  narrow(await succeeds(r, DROP), droppedGuard);

export const squash = async (r: ToolkitRepo) =>
  narrow(await succeeds(r, SQUASH), squashedGuard);

export const resumesAt = async (r: ToolkitRepo, reason: string) => {
  const step = await resume(r);

  assert.equal(step.reason, reason);
};

/** Expects a refusal for a malformed or impossible request, and returns its message. */
export const rejects = async (r: ToolkitRepo, args: string[]) => {
  const { exit, output } = await r.run(args);

  assert.equal(output.reason, "invalid-input", JSON.stringify(output));
  assert.equal(exit, 1);

  return output.summary ?? "";
};

export const stopAt = async (r: ToolkitRepo, args: string[], point: string) => {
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
export const reviewRound = (r: ToolkitRepo, round: number) => {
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
        base: reviewBase(fold),
        head: integrationHead(r),
      },
      roster: [{ slot, platform: "codex", native: false, reserve: false }],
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
const recordLanding = async (r: ToolkitRepo) => {
  const from = head(r);
  const source = integrationHead(r);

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

/** A direct commit after a delivery and the note that records it, with the number that the append returns. */
export const steer = async (
  r: ToolkitRepo,
  files: Readonly<Record<string, string>>,
  subject: string
) => {
  const commit = callerCommit(r, files, subject);
  const value = await note(r, commit);

  return { commit, pending: value.pendingSteering };
};

export const note = async (r: ToolkitRepo, commit: string) =>
  narrow(
    await succeeds(r, [
      "ledger",
      "append",
      "--json",
      JSON.stringify({
        kind: "note",
        by: "orchestrator",
        key: `steering:${commit}`,
        data: { text: "steered" },
      }),
    ]),
    withFields({ pendingSteering: numeric })
  );

/** The proof decision for commits that no verification tested. */
export const ruleUnaffected = async (
  r: ToolkitRepo,
  commits: readonly string[]
) => {
  await appendRecords(
    r.session,
    commits.map((commit) => ({
      kind: "ruling",
      by: "orchestrator",
      key: `late-fix-ruling:${commit}`,
      data: {
        subject: `late-fix:${commit}`,
        ruling: "unaffected",
        rationale: "The proof still holds",
      },
    })),
    r.deps
  );
};

export const tweak = async (r: ToolkitRepo, content: string) => {
  writeFiles(r.integration, { "src/file.ts": content });
  await succeeds(r, ["worktree", "commit", "--reason", "tweak the file"]);

  return integrationHead(r);
};

/** Gives the follow-up its checks, light review, proof rulings and story. */
export const settle = async (r: ToolkitRepo) => {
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
export const state = async (r: ToolkitRepo) => ({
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
export const failCommit = async (r: ToolkitRepo) => {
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
