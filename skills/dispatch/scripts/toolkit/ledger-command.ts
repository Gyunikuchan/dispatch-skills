import fs from "node:fs";

import { ToolError } from "../lib/tool-error.ts";
import { STEERING_KEY } from "./domain/ids.ts";
import { pendingSteeringCount } from "./follow-up.ts";
import type { HandlerContext } from "./handler.ts";
import { readJsonPayload } from "./input.ts";
import { assertHandWritten, withPostFold } from "./ledger-append.ts";
import { foldLedger, queryLedger } from "./ledger.ts";
import { assertLintClean } from "./lint.ts";
import { present } from "./narrow.ts";
import { warnedSummary } from "./output.ts";
import { isPhase, toolWrittenPhase } from "./records.ts";
import type { LedgerRecord } from "./records.ts";
import { boundReviews } from "./review-binding.ts";
import { refreshFindingsSection, rulingReview } from "./review-findings.ts";
import { reviewDirectory } from "./review-state.ts";

const refreshedReviews = (
  session: string,
  repositoryRoot: string,
  record: LedgerRecord
) => {
  // A bind that follows a review renders the rounds its refreshes skipped.
  if (record.kind === "bind") {
    return boundReviews(record.data, repositoryRoot).flatMap(({ review }) =>
      fs.existsSync(reviewDirectory(session, review)) ? [review] : []
    );
  }

  const review =
    record.kind === "ruling" ? rulingReview(record.data.subject) : null;

  return review === null ? [] : [review];
};

export const ledgerAppend = async ({
  session,
  manifest,
  args,
  values,
  deps,
}: HandlerContext) => {
  const input = readJsonPayload(
    { args, values, deps },
    {
      positional: "record.json|-",
      inlineFlag: "json",
      label: "ledger append record",
    }
  );

  const items: readonly unknown[] = Array.isArray(input) ? input : [input];

  if (items.length === 0) {
    throw new ToolError(
      "invalid-record",
      "record batch must be a non-empty array"
    );
  }

  const lintWarnings: string[] = [];
  const repairWarnings: string[] = [];

  const admit = (record: LedgerRecord) => {
    assertHandWritten(record);

    const toolPhase = toolWrittenPhase(record);

    if (toolPhase !== undefined) {
      repairWarnings.push(
        `the toolkit writes ${toolPhase}; append it only to repair a missing record, because later steps trust it`
      );
    }

    if (record.kind !== "bind") {
      return;
    }

    const { repositoryRoot } = manifest;
    const [document] = boundReviews(record.data, repositoryRoot);

    if (document !== undefined) {
      lintWarnings.push(
        ...assertLintClean(document.artifact, {
          repositoryRoot,
          binding: record.data,
        })
      );
    }
  };

  const { results, refreshed, stored, steered, postFold, ...appended } =
    await withPostFold(session, deps, async ({ appendBatch }) => {
      const { rows, ...batch } = await appendBatch(items, admit);

      const reviews = new Set(
        rows.flatMap((record) =>
          refreshedReviews(session, manifest.repositoryRoot, record)
        )
      );

      return {
        ...batch,
        // Refreshed inside the lease, so two appends cannot write the section out of order.
        refreshed: [...reviews]
          .map((review) => refreshFindingsSection(session, manifest, review))
          .at(-1),
        stored: present(rows.at(-1), "an appended record"),
        steered: rows.some(
          ({ kind, key }) => kind === "note" && STEERING_KEY.has(key)
        ),
      };
    });

  const warnings = [...appended.warnings, ...repairWarnings];
  const deduped = results.every((row) => row.deduped);

  const verification = isPhase(stored, "integrate", "verification")
    ? stored.data.outcome
    : undefined;

  const pendingSteering = steered
    ? await pendingSteeringCount(deps, manifest, postFold)
    : null;

  const value = {
    seq: stored.seq,
    deduped,
    ...(verification !== undefined && { outcome: verification }),
    ...(Array.isArray(input) && { count: items.length, results }),
    ...(warnings.length > 0 && { warnings }),
    ...(lintWarnings.length > 0 && { lintWarnings }),
    ...refreshed,
    ...(pendingSteering !== null && { pendingSteering }),
  };

  const outcome = Array.isArray(input)
    ? `${items.length} records (last seq ${stored.seq}${
        deduped ? ", all deduped" : ""
      })`
    : `seq ${stored.seq}${deduped ? " deduped" : " appended"}`;

  const verified =
    verification === undefined ? "" : `, outcome ${verification}`;

  return {
    ok: true as const,
    value,
    summary: warnedSummary(`${outcome}${verified}`, [
      ...warnings,
      ...lintWarnings,
    ]),
    postFold,
  };
};

// oxlint-disable-next-line eslint/require-await -- handlers return a promise; the query path is synchronous.
export const ledgerQuery = async ({ session, values }: HandlerContext) => {
  const fold = foldLedger(session);

  const value = queryLedger(fold, {
    kind: values.kind,
    key: values.key,
    since: values.since,
  });

  return {
    ok: true as const,
    value,
    summary: `${value.length} records`,
    postFold: fold,
  };
};
