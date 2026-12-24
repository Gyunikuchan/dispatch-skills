import fs from "node:fs";

import { ToolError } from "../lib/tool-error.ts";
import type { HandlerContext } from "./handler.ts";
import { readJsonPayload } from "./input.ts";
import { assertHandWritten, withPostFold } from "./ledger-append.ts";
import { foldLedger, queryLedger } from "./ledger.ts";
import { assertLintClean } from "./lint.ts";
import { present } from "./narrow.ts";
import { summaryWithItems, warningCount } from "./output.ts";
import { isPhase, toolWrittenPhase } from "./records.ts";
import type { LedgerRecord } from "./records.ts";
import { boundReviews } from "./review-binding.ts";
import { refreshFindingsSection, rulingReview } from "./review-findings.ts";
import { reviewDirectory } from "./review-state.ts";

const warnedSummary = (outcome: string, warnings: string[]) =>
  summaryWithItems(`${outcome}${warningCount(warnings)}`, warnings);

const refreshedReviews = (
  session: string,
  repositoryRoot: string,
  record: LedgerRecord
) => {
  // A bind that follows a review renders the rounds its refreshes skipped; a bind before any review leaves the artifact alone.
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

  const { results, refreshed, stored, postFold, ...appended } =
    await withPostFold(session, deps, async ({ fold, appendBatch }) => {
      const batch = await appendBatch(items, admit);

      const records = batch.results.map(({ seq }) =>
        present(
          fold.records.find((row) => row.seq === seq),
          "an appended record"
        )
      );

      const reviews = new Set(
        records.flatMap((record) =>
          refreshedReviews(session, manifest.repositoryRoot, record)
        )
      );

      return {
        ...batch,
        // Refreshed inside the lease, so two appends cannot write the section out of order.
        refreshed: [...reviews]
          .map((review) => refreshFindingsSection(session, manifest, review))
          .at(-1),
        stored: present(records.at(-1), "an appended record"),
      };
    });

  const warnings = [...appended.warnings, ...repairWarnings];
  const deduped = results.every((row) => row.deduped);

  const value = {
    seq: stored.seq,
    deduped,
    ...(Array.isArray(input) && { count: items.length, results }),
    ...(warnings.length > 0 && { warnings }),
    ...(lintWarnings.length > 0 && { lintWarnings }),
    ...refreshed,
  };

  const outcome = Array.isArray(input)
    ? `${items.length} records (last seq ${stored.seq}${
        deduped ? ", all deduped" : ""
      })`
    : `seq ${stored.seq}${deduped ? " deduped" : " appended"}`;

  const verified = isPhase(stored, "integrate", "verification")
    ? `, outcome ${stored.data.outcome}`
    : "";

  return {
    ok: true,
    value,
    summary: warnedSummary(`${outcome}${verified}`, [
      ...warnings,
      ...lintWarnings,
    ]),
    exit: 0,
    postFold,
  };
};

// oxlint-disable-next-line eslint/require-await -- handlers return a promise; the query path is synchronous.
export const ledgerQuery = async ({ session, values }: HandlerContext) => {
  const fold = foldLedger(session);

  const value = queryLedger(fold, {
    kind: values["kind"],
    key: values["key"],
    since: values["since"],
  });

  return {
    ok: true,
    value,
    summary: `${value.length} records; last ${JSON.stringify(value.at(-1) ?? null)}`,
    exit: 0,
    postFold: fold,
  };
};
