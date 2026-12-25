import fs from "node:fs";
import path from "node:path";

import { foldLedger } from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { admission } from "../../../../skills/dispatch/scripts/toolkit/review-admission.ts";
import {
  defined,
  dictionaryOf,
  flag,
  jsonObject,
  listOf,
  narrow,
  numeric,
  optional,
  parseJson,
  readJson,
  text,
  withFields,
} from "../../../helpers/guards.ts";
import type { fixture } from "../../../helpers/review-fixture.ts";
import { CLEAN, report } from "../../../helpers/review-fixture.ts";

export type RoundFixture = Awaited<ReturnType<typeof fixture>>;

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
      diff: text,
      accepted: listOf(jsonObject),
      citations: optional(listOf(text)),
      fixes: optional(listOf(jsonObject)),
    })
  ),
});

export const findingsCheck = withFields({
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
  clusters: listOf(jsonObject),
  units: listOf(
    withFields({
      unit: text,
      hot: optional(flag),
      hotStreak: optional(numeric),
      delta: optional(numeric),
    })
  ),
});

export const readRound = (f: RoundFixture, round: number) =>
  narrow(f.read(round, "round.json"), roundCheck);

export const readFindings = (f: RoundFixture, round: number) =>
  narrow(f.read(round, "findings.json"), findingsCheck);

export const roundBudget = (f: { session: string }, review: string) =>
  admission(f.session, foldLedger(f.session), review).budget;

export const setPlanRounds = (
  f: Pick<RoundFixture, "deps">,
  level: string,
  rounds: number
) => {
  const file = path.join(f.deps.skillRoot, "config.jsonc");

  const config = readJson(
    file,
    withFields({
      phases: dictionaryOf(
        withFields({
          rounds: optional(dictionaryOf(numeric)),
          targets: optional(dictionaryOf(numeric)),
        })
      ),
    })
  );

  defined(defined(config.phases["plan-review"]).rounds)[level] = rounds;
  fs.writeFileSync(file, JSON.stringify(config));
};

export const targetSlots = (metadata: {
  roster: { slot: string; reserve: boolean }[];
}) => metadata.roster.filter((slot) => !slot.reserve).map((slot) => slot.slot);

export const promptsOf = (f: RoundFixture) =>
  f.launches.map((launch) =>
    fs.readFileSync(launch.request.promptPath, "utf-8")
  );

export const rangeGit = (
  f: Awaited<ReturnType<typeof fixture>>,
  state: { feature: string },
  diffs: Record<string, string[]>
) => {
  f.deps.run = async (argv) => {
    await Promise.resolve();

    if (argv[1] === "rev-parse") {
      return {
        exit: 0,
        stdout: argv.at(-1) === "feature^{commit}" ? state.feature : "main-id",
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
  f: Awaited<ReturnType<typeof fixture>>,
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

export const oneReviewerDelegate =
  (body: string) => async (platform: string) => ({
    outcome: {
      status: "ok" as const,
      text: platform === "agy" ? body : CLEAN,
      sessionId: null,
    },
    invocations: [],
  });

export const script = (
  f: RoundFixture,
  reply: (platform: string, prompt: string) => string
) => {
  f.deps.delegate = async (platform, request, mode) => {
    await Promise.resolve();

    f.launches.push({ platform, request, mode });

    return {
      outcome: {
        status: "ok",
        text: reply(platform, fs.readFileSync(request.promptPath, "utf-8")),
        resume: null,
        sessionId: null,
      },
      invocations: [],
    };
  };
};

export const roomy = (f: RoundFixture, providers = ["claude", "agy"]) => {
  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      reasoning: Object.fromEntries(
        providers.map((provider) => [
          provider,
          { targets: [{ low: { model: "fake" } }] },
        ])
      ),
      phases: {
        "plan-review": {
          targets: { low: 0, medium: 2 },
          rounds: { low: 0, medium: 6 },
        },
        "code-review": { targets: { low: 2 }, rounds: { low: 6 } },
      },
    })
  );
};

export const bytes = (value: string) => Buffer.byteLength(value, "utf-8");
