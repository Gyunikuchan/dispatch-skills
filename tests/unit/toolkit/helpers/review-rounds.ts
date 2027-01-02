import { foldLedger } from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { admission } from "../../../../skills/dispatch/scripts/toolkit/review-admission.ts";
import { createReviewCache } from "../../../../skills/dispatch/scripts/toolkit/review-round-view.ts";
import { gitId } from "../../../helpers/git-id.ts";
import {
  flag,
  jsonObject,
  listOf,
  narrow,
  numeric,
  optional,
  parseJson,
  text,
  withFields,
} from "../../../helpers/guards.ts";
import type { ReviewFixture } from "../../../helpers/review-fixture.ts";
import { CLEAN, promptOf, report } from "../../../helpers/review-fixture.ts";

export const roundCheck = withFields({
  round: numeric,
  scope: text,
  startSeq: numeric,
  roster: listOf(withFields({ slot: text, platform: text, reserve: flag })),
  coverage: optional(text),
  mode: text,
  rulingSnapshot: text,
  interRound: optional(
    withFields({
      diff: optional(text),
      accepted: listOf(jsonObject),
      citations: optional(listOf(text)),
      fixes: optional(listOf(jsonObject)),
    })
  ),
});

const findingsCheck = withFields({
  asOfSeq: numeric,
  cause: optional(
    withFields({
      primary: text,
      counts: withFields({
        fixInduced: numeric,
        recurring: numeric,
        unknownOrigin: numeric,
        new: numeric,
        failed: numeric,
      }),
    })
  ),
  stepBack: optional(
    withFields({
      units: listOf(text),
      fixInduced: optional(listOf(numeric)),
    })
  ),
  findings: listOf(withFields({ id: text, origin: optional(text) })),
  units: listOf(
    withFields({
      unit: text,
      hot: optional(flag),
      hotStreak: optional(numeric),
      delta: optional(numeric),
    })
  ),
});

export const readRound = (f: ReviewFixture, round: number) =>
  narrow(f.read(round, "round.json"), roundCheck);

export const readFindings = (f: ReviewFixture, round: number) =>
  narrow(f.read(round, "findings.json"), findingsCheck);

export const roundBudget = (f: { session: string }, review: string) =>
  admission(f.session, foldLedger(f.session), review).budget;

export const rejectionStates = (f: { session: string }, review: string) =>
  createReviewCache(f.session, review)
    .rejections()
    .map(({ state }) => state);

export const targetSlots = (metadata: {
  roster: { slot: string; reserve: boolean }[];
}) => metadata.roster.filter((slot) => !slot.reserve).map((slot) => slot.slot);

export const promptsOf = (f: ReviewFixture) =>
  f.launches.map(({ request }) => promptOf(request));

export const rangeGit = (
  f: ReviewFixture,
  state: { feature: string },
  diffs: Record<string, string[]>
) => {
  f.deps.run = async (argv) => {
    await Promise.resolve();

    if (argv[1] === "rev-parse") {
      return {
        exit: 0,
        stdout:
          argv.at(-1) === "feature^{commit}" ? state.feature : gitId("main-id"),
        stderr: "",
      };
    }

    if (argv[1] === "diff") {
      const [from, to] = argv.slice(2).filter((arg) => !arg.startsWith("-"));

      return {
        exit: 0,
        stdout: (diffs[`${from}..${to}`] ?? [])
          .map((file) => `${file}\0`)
          .join(""),
        stderr: "",
      };
    }

    return { exit: 0, stdout: "", stderr: "" };
  };
};

export const CORRECTIONS = {
  consider: {
    impact: "minor",
    trigger: "contrived",
    rationale: "impact and trigger: a cosmetic point on a contrived path",
  },
  should: {
    impact: "degrades",
    trigger: "realistic",
    rationale: "impact: the Verify gate surfaces this gap",
  },
  must: {
    impact: "blocks",
    trigger: "realistic",
    rationale: "impact: the promised outcome fails",
  },
} as const;

export const outcomeRuling = (ruling: string, round = 3) => ({
  subject: `step-back:plan-work.plan:${round}`,
  ruling,
  rationale: "Checked the shared cause",
});

export const correct = async (
  f: ReviewFixture,
  id: string,
  to: keyof typeof CORRECTIONS
) =>
  await f.add("ruling", {
    subject: `review:plan-work.plan:${id}`,
    ruling: "accepted",
    fix: "proposed",
    ...CORRECTIONS[to],
  });

export const replyOf = (
  ...items: readonly (readonly [string, string, string])[]
) =>
  JSON.stringify({
    status: "FINDINGS",
    findings: items.flatMap(
      ([locus, defect, severity]) =>
        parseJson(
          report(locus, defect, severity),
          withFields({ findings: listOf(jsonObject) })
        ).findings
    ),
  });

export const oneReviewer = (body: string) => (platform: string) =>
  platform === "agy" ? body : CLEAN;

export const bytes = (value: string) => Buffer.byteLength(value, "utf-8");
