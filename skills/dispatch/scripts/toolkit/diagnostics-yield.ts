import { isRecord } from "../lib/json.ts";
import type {
  ReviewedRound,
  SlotRunOf,
  RoundGeneration,
} from "./diagnostics-rounds.ts";
import { modelName } from "./diagnostics-rounds.ts";
import type {
  InvocationFacts,
  RunFacts,
  YieldRowFacts,
} from "./domain/diagnostics-facts.ts";
import { yieldRowKey } from "./domain/diagnostics-facts.ts";
import type { reviewKindOf } from "./domain/ids.ts";
import { FINDING_ID_SOURCE, reviewSubject } from "./domain/ids.ts";
import {
  matchFinding,
  parseReport,
  collectFindings,
  identityKey,
} from "./domain/report.ts";
import { isOmittedRating, SEVERITIES } from "./domain/severity.ts";
import type { Severity } from "./domain/types.ts";
import { isLaunchedCli } from "./domain/usage-math.ts";
import type { SlotOutcome } from "./fanout/state.ts";
import { present } from "./narrow.ts";
import type { Fold } from "./records.ts";
import { rowsOf } from "./records.ts";
import type { slotRecord } from "./review-state.ts";

/** The first finding id a `duplicate` ruling's rationale names. */
const RATIONALE_FINDING = new RegExp(FINDING_ID_SOURCE, "u");

/** A finding of one round generation, before its duplicate ruling or a later generation settles the issue it counts under. */
interface IssueDraft {
  key: string;
  severity: Severity;
  ruling?: "accepted" | "rejected";
  identity?: Parameters<typeof matchFinding>[0];
  rows: Set<string>;
  /** The issue this one repeats: its original when ruled `duplicate`, else the matching issue of a later generation. */
  next?: IssueDraft;
}

/** A completed slot's parsed reply; `null` when the slot has none. */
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

/** The CLI launch that answered for a slot: the last one of the responder's platform and model, or the last one when no responder is stored. */
const servedBy = (
  launches: readonly InvocationFacts[],
  responder: ReturnType<typeof slotRecord>["responder"]
) =>
  launches.findLast(
    (row) =>
      isLaunchedCli(row) &&
      (responder === undefined ||
        (row.platform === responder.platform &&
          (responder.model === null || row.model === responder.model)))
  );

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

  const rowOf = (
    row: Omit<YieldRowFacts, "attempts" | "rounds" | "raised">
  ) => {
    const found = rows.get(yieldRowKey(row)) ?? {
      ...row,
      attempts: [],
      rounds: 0,
      raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
    };

    rows.set(yieldRowKey(row), found);

    return found;
  };

  for (const i of invocations) {
    const native = i.surface === "native";

    if (
      i.reviewRound === undefined ||
      !(native ? i.nativeState === "completed" : i.launched)
    ) {
      continue;
    }

    const {
      usage,
      usageSource,
      reportedModels,
      reportedModelAmbiguous,
      coverage,
      startMs,
      endMs,
    } = i;

    rowOf({
      kind: native ? "native" : "platform",
      platform: i.platform,
      model: i.model,
      effort: i.effort ?? null,
    }).attempts.push({
      ...(usage && { usage }),
      ...(usageSource && { usageSource }),
      ...(reportedModels && { reportedModels }),
      ...(reportedModelAmbiguous && { reportedModelAmbiguous }),
      ...(coverage && { coverage }),
      ...(startMs !== undefined && { startMs }),
      ...(endMs !== undefined && { endMs }),
    });
  }

  const toolRow = () =>
    yieldRowKey(
      rowOf({ kind: "tool", platform: "tool", model: null, effort: null })
    );

  // NOTE: a reserve serves its target slot, so the answering row follows the responder, not the slot's first model.
  const voiceOf = (
    round: ReviewedRound,
    generation: RoundGeneration,
    slot: string
  ) => {
    const { target, outcome, responder, launches } = runOf(
      round,
      generation,
      slot
    );

    const native =
      responder?.native ??
      (outcome?.state === "native" || target?.native === true);

    const served = native ? undefined : servedBy(launches, responder);
    const actor = responder ?? served ?? target;

    return actor?.platform === undefined || actor.platform === ""
      ? []
      : [
          yieldRowKey(
            rowOf({
              kind: native ? "native" : "platform",
              platform: actor.platform,
              model: modelName(actor.model ?? served?.model),
              effort: served?.effort ?? responder?.effort ?? null,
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
    ) =>
      new Set(
        sources.flatMap((name) =>
          name === "tool" ? [toolRow()] : voiceOf(round, generation, name)
        )
      );

    for (const generation of round.generations.toSorted(
      (a, b) => b.generation - a.generation
    )) {
      const keyOf = (id: string) =>
        `${round.key}/${round.round}/g${generation.generation}/${id}`;

      if (generation === round.current) {
        for (const item of round.findings?.findings ?? []) {
          const severity = SEVERITIES.find((name) => name === item.severity);

          if (severity === undefined) {
            continue;
          }

          const subject = reviewSubject(round.review, item.id);

          const ruled = rulings.findLast(
            (record) => record.data.subject === subject
          )?.data;

          const verdict = ruled?.ruling;
          const rationale = ruled?.rationale;

          const issue: IssueDraft = {
            key: keyOf(item.id),
            severity,
            rows: voiceRows(generation, item.sources ?? []),
            ...((verdict === "accepted" || verdict === "rejected") && {
              ruling: verdict,
            }),
            ...(isRecord(item) &&
              typeof item["locus"] === "string" &&
              typeof item["category"] === "string" &&
              typeof item["defect"] === "string" && {
                identity: {
                  locus: item["locus"],
                  category: item["category"],
                  text: item["defect"],
                  ...(Array.isArray(item["alternateTags"]) &&
                    item["alternateTags"].every(
                      (tag) => typeof tag === "string"
                    ) && { alternateTags: item["alternateTags"] }),
                },
              }),
          };

          if (verdict === "duplicate") {
            const original = RATIONALE_FINDING.exec(rationale ?? "")?.[0];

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

      // An earlier generation's findings exist only in its slot texts; the same filters as `finalizeRound` keep them.
      const collected = collectFindings(
        round.round,
        generation.slots.flatMap(
          (outcome) => replyOf(round.kind, outcome)?.findings ?? []
        )
      );

      const kept = new Set(
        collected
          .filter((f) => !isOmittedRating(f.impact, f.trigger, f.category))
          .map((f) => f.dupOf ?? f.id)
      );

      const earlier = collected
        .filter((f) => f.dupOf === undefined && kept.has(f.id))
        .map((f): IssueDraft => {
          const identity = identityKey(f);

          const next = newer.find(
            (candidate) =>
              candidate.identity !== undefined &&
              matchFinding(identity, candidate.identity)
          );

          return {
            key: keyOf(f.id),
            severity: f.severity,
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
