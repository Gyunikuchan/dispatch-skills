import { isRecord } from "../lib/json.ts";
import type {
  ReviewedRound,
  SlotRunOf,
  RoundGeneration,
} from "./diagnostics-rounds.ts";
import { recordedAsNative, recordedModel } from "./diagnostics-rounds.ts";
import { opt } from "./domain/defined.ts";
import { yieldIssueKeyOf } from "./domain/diagnostic-events.ts";
import type {
  InvocationFacts,
  RunFacts,
  YieldRowFacts,
} from "./domain/diagnostics-facts.ts";
import { issueCategory } from "./domain/diagnostics-facts.ts";
import {
  matchFinding,
  collectFindings,
  identityKey,
  splitOmitted,
} from "./domain/finding-identity.ts";
import type { reviewKindOf } from "./domain/ids.ts";
import { reviewSubject } from "./domain/ids.ts";
import {
  isLaunchedCli,
  yieldRowKey,
  yieldRowOf,
} from "./domain/launch-facts.ts";
import { parseReport } from "./domain/review-reply.ts";
import {
  duplicateOriginal,
  effectiveSeverity,
  findingRulings,
  isDecisiveRuling,
  isOmittedRating,
  isSeverity,
  noSeverities,
} from "./domain/severity.ts";
import type { DecisiveRuling, Severity } from "./domain/severity.ts";
import type { SlotOutcome } from "./fanout/store.ts";
import { present } from "./narrow.ts";
import type { Fold } from "./records.ts";
import { rowsOf } from "./records.ts";
import type { slotRecord } from "./review-state.ts";

interface IssueDraft {
  key: string;
  severity: Severity;
  ruling?: DecisiveRuling;
  category?: ReturnType<typeof issueCategory>;
  /** Only a superseded generation holds it, so it can never get a ruling. */
  replaced?: true;
  identity?: Parameters<typeof matchFinding>[0];
  rows: Set<string>;
  /** The issue this one repeats: its original when ruled `duplicate`, else the matching issue of a later generation. */
  next?: IssueDraft;
}

const replyOf = (
  kind: ReturnType<typeof reviewKindOf>,
  outcome: SlotOutcome
) => {
  // NOTE: `isSlotOutcome` checks no field but the state, so a stored text may be missing.
  if (
    outcome.state !== "done" ||
    kind === undefined ||
    typeof outcome.text !== "string"
  ) {
    return null;
  }

  const parsed = parseReport({
    kind,
    source: outcome.slot,
    text: outcome.text,
  });

  return parsed.ok ? parsed : null;
};

/** The launch that ended `done` served the reply, whatever model name its platform reports; without one, the exact model name decides. */
const servedBy = (
  launches: readonly InvocationFacts[],
  responder: ReturnType<typeof slotRecord>["responder"]
) => {
  const launched = launches.filter(
    (row) =>
      isLaunchedCli(row) &&
      (responder === undefined || row.platform === responder.platform)
  );

  return (
    launched.findLast((row) => row.slotState === "done") ??
    launched.findLast(
      (row) =>
        responder === undefined ||
        responder.model === null ||
        row.model === responder.model
    )
  );
};

/**
 * Reviewer rows and issues. A row is one platform, model and effort that launched or answered in a review round; an issue is one finding of one round generation.
 * Credit follows the attempt that answered: each source slot maps to its generation's responder, so a reserve or fallback credits its own model.
 */
// oxlint-disable-next-line eslint/complexity -- the fold branches per generation, ruling value, source kind and responder shape.
export const reviewYieldFacts = (
  rounds: readonly ReviewedRound[],
  invocations: readonly InvocationFacts[],
  runOf: SlotRunOf,
  fold: Fold
): Pick<RunFacts, "reviewYield" | "yieldIssues"> => {
  const rows = new Map<string, YieldRowFacts>();

  const rowOf = (row: Omit<YieldRowFacts, "rounds" | "raised">) => {
    const found = rows.get(yieldRowKey(row)) ?? {
      ...row,
      rounds: 0,
      raised: noSeverities(),
    };

    rows.set(yieldRowKey(row), found);

    return found;
  };

  for (const row of invocations.flatMap((i) => yieldRowOf(i) ?? [])) {
    rowOf(row);
  }

  const voiceOf = (
    round: ReviewedRound,
    generation: RoundGeneration,
    slot: string
  ) => {
    const run = runOf(round, generation, slot);
    const { target, responder, launches } = run;
    const native = recordedAsNative(run);

    const served = native ? undefined : servedBy(launches, responder);
    // The row takes the identity of the launch, so that its rounds and its cost meet.
    const actor = served ?? responder ?? target;

    return actor?.platform === undefined || actor.platform === ""
      ? []
      : [
          yieldRowKey(
            rowOf({
              kind: native ? "native" : "platform",
              platform: actor.platform,
              model:
                served?.model ??
                recordedModel(responder ? responder.model : target?.models[0]),
              effort: served
                ? (served.effort ?? null)
                : (responder?.effort ?? null),
            })
          ),
        ];
  };

  // Raised counts each reply as its reviewer wrote it, before dedup and rulings.
  const answered = new Set<string>();

  for (const round of rounds) {
    for (const generation of round.generations) {
      for (const outcome of generation.slots) {
        if (outcome.state !== "done") {
          continue;
        }

        const reply = replyOf(round.kind, outcome);

        const drafts = [
          ...(reply?.findings ?? []),
          ...(reply?.repeats ?? []),
        ].filter((f) => !isOmittedRating(f.impact, f.trigger, f.category));

        for (const key of voiceOf(round, generation, outcome.slot)) {
          const row = present(rows.get(key), "yield row");
          const turn = `${key}\0${round.review}\0${round.round}`;

          if (!answered.has(turn)) {
            answered.add(turn);
            row.rounds += 1;
          }

          for (const draft of drafts) {
            row.raised[draft.severity] += 1;
          }
        }
      }
    }
  }

  const issues: IssueDraft[] = [];
  const current = new Map<string, IssueDraft>();
  const rulings = rowsOf(fold, "ruling");
  const duplicates: { issue: IssueDraft; original: string | undefined }[] = [];

  for (const round of rounds) {
    const newer: IssueDraft[] = [];

    const voiceRows = (
      generation: RoundGeneration,
      sources: readonly string[]
    ) => new Set(sources.flatMap((slot) => voiceOf(round, generation, slot)));

    for (const generation of round.generations.toSorted(
      (a, b) => b.generation - a.generation
    )) {
      const keyOf = (id: string) =>
        yieldIssueKeyOf(round.key, round.round, generation.generation, id);

      if (generation === round.current) {
        for (const item of round.findings?.findings ?? []) {
          const { severity } = item;

          if (!isSeverity(severity)) {
            continue;
          }

          const subject = reviewSubject(round.review, item.id);

          const history = findingRulings(rulings, round.review, item.id);
          const ruled = history.at(-1)?.data;

          const verdict = ruled?.ruling;
          const rationale = ruled?.rationale;

          const issue: IssueDraft = {
            key: keyOf(item.id),
            severity: effectiveSeverity({ ...item, severity }, history),
            ...opt(
              "category",
              issueCategory(isRecord(item) ? item["category"] : undefined)
            ),
            rows: voiceRows(generation, item.sources ?? []),
            ...(isDecisiveRuling(verdict) && { ruling: verdict }),
            ...(isRecord(item) &&
              typeof item["locus"] === "string" &&
              typeof item["category"] === "string" &&
              typeof item.defect === "string" && {
                identity: {
                  locus: item["locus"],
                  category: item["category"],
                  text: item.defect,
                  ...(Array.isArray(item["alternateTags"]) &&
                    item["alternateTags"].every(
                      (tag) => typeof tag === "string"
                    ) && { alternateTags: item["alternateTags"] }),
                },
              }),
          };

          if (verdict === "duplicate") {
            const original = duplicateOriginal(rationale ?? "", item.id);

            duplicates.push({
              issue,
              original:
                original === undefined
                  ? undefined
                  : reviewSubject(round.review, original),
            });
          }

          current.set(subject, issue);
          issues.push(issue);
          newer.push(issue);
        }

        continue;
      }

      // An earlier generation's findings exist only in its slot texts.
      const { findings } = splitOmitted(
        collectFindings(
          round.round,
          generation.slots.flatMap(
            (outcome) => replyOf(round.kind, outcome)?.findings ?? []
          )
        )
      );

      const earlier = findings.map((f): IssueDraft => {
        const identity = identityKey(f);

        const next = newer.find(
          (candidate) =>
            candidate.identity !== undefined &&
            matchFinding(identity, candidate.identity)
        );

        return {
          key: keyOf(f.id),
          severity: f.severity,
          ...opt("category", issueCategory(f.category)),
          replaced: true,
          identity,
          rows: voiceRows(generation, f.sources),
          ...(next && { next }),
        };
      });

      issues.push(...earlier);
      newer.push(...earlier);
    }
  }

  let unresolved = 0;

  for (const { issue, original } of duplicates) {
    const next = original === undefined ? undefined : current.get(original);

    if (next === undefined || next === issue) {
      unresolved += 1;
    } else {
      issue.next = next;
    }
  }

  const canonicalOf = (issue: IssueDraft) => {
    const seen = new Set<IssueDraft>();
    let end = issue;

    while (end.next && !seen.has(end)) {
      seen.add(end);
      end = end.next;
    }

    return end;
  };

  const sorted = [...rows].toSorted(([a], [b]) => a.localeCompare(b));
  const index = new Map(sorted.map(([key], position) => [key, position]));

  const facts = issues.map((issue) => {
    const canonical = canonicalOf(issue);

    return {
      key: issue.key,
      canonical: canonical.key,
      severity: canonical.severity,
      ...(canonical.ruling && { ruling: canonical.ruling }),
      ...opt("category", canonical.category),
      ...opt("replaced", canonical.replaced),
      rows: [...issue.rows]
        .map((key) => present(index.get(key), "yield row"))
        .toSorted((a, b) => a - b),
    };
  });

  return {
    ...(rows.size > 0 && {
      reviewYield: { rows: sorted.map(([, row]) => row), issues: facts },
    }),
    ...(facts.length > 0 && {
      yieldIssues: {
        distinct: new Set(facts.map((issue) => issue.canonical)).size,
        unresolved,
      },
    }),
  };
};
