import fs from "node:fs";

import { isRecord } from "../lib/json.ts";
import type { Manifest } from "../lib/session.ts";
import { appendCleanupCheckpoint } from "./cleanup-checkpoint.ts";
import { isGitObjectId } from "./domain/ids.ts";
import type { HandlerContext } from "./handler.ts";
import { readJsonPayload } from "./input.ts";
import { assertHandWritten, withPostFold } from "./ledger-append.ts";
import { foldLedger, queryLedger } from "./ledger.ts";
import { assertLintClean } from "./lint.ts";
import { present } from "./narrow.ts";
import { summaryWithItems, ToolError } from "./output.ts";
import { isPhase } from "./records.ts";
import type { LedgerRecord } from "./records.ts";
import { boundReviews } from "./review-binding.ts";
import { refreshFindingsSection, rulingReview } from "./review-findings.ts";
import { reviewDirectory } from "./review-state.ts";

const warnedSummary = (outcome: string, warnings: string[]) =>
  summaryWithItems(
    warnings.length
      ? `${outcome}; ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`
      : outcome,
    warnings
  );

/** The document reviews whose findings section a record changes. */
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

const refreshReview = (session: string, manifest: Manifest, review: string) => {
  let reason = "";

  const findingsSection = refreshFindingsSection(
    session,
    manifest,
    review,
    (why) => {
      reason = why;
    }
  );

  return {
    findingsSection,
    ...(reason !== "" && { findingsSectionReason: reason }),
  };
};

/** The head of a `--cleanup skip` payload, which holds nothing else. */
const skippedHead = (mode: unknown, value: unknown) => {
  if (
    mode !== "skip" ||
    !isRecord(value) ||
    Object.keys(value).join(",") !== "head" ||
    !isGitObjectId(value["head"])
  ) {
    throw new ToolError(
      1,
      "invalid-input",
      "Cleanup requires --cleanup skip with {head}; `brief test-cleanup` appends the skip on a diff that touches no test path, and `worktree commit --test-cleanup-json` records zero counts"
    );
  }

  return value["head"];
};

export const ledgerAppend = async ({
  session,
  manifest,
  args,
  values,
  deps,
}: HandlerContext) => {
  // The checkpoint reads stdin only, so a file or inline source never reaches it.
  if (values["cleanup"] !== undefined && args[0] !== "-") {
    throw new ToolError(1, "invalid-input", "--cleanup requires stdin");
  }

  const input = readJsonPayload(
    { args, values, deps },
    {
      positional: "record.json|-",
      inlineFlag: "json",
      label: "ledger append record",
    }
  );

  if (values["cleanup"] !== undefined) {
    const { result: value, fold: postFold } = await appendCleanupCheckpoint(
      session,
      skippedHead(values["cleanup"], input),
      manifest,
      deps
    );

    return {
      ok: true,
      value,
      summary: warnedSummary(
        `seq ${value.seq}${value.deduped ? " deduped" : " appended"}`,
        value.warnings ?? []
      ),
      exit: 0,
      postFold,
    };
  }

  const items: readonly unknown[] = Array.isArray(input) ? input : [input];

  if (items.length === 0) {
    throw new ToolError(
      1,
      "invalid-record",
      "record batch must be a non-empty array"
    );
  }

  const lintWarnings: string[] = [];

  const admit = (record: LedgerRecord) => {
    assertHandWritten(record);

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

  const { results, warnings, refreshed, stored, postFold } = await withPostFold(
    session,
    deps,
    async ({ fold, appendBatch }) => {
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
          .map((review) => refreshReview(session, manifest, review))
          .at(-1),
        stored: present(records.at(-1), "an appended record"),
      };
    }
  );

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

  // A verification record may omit its outcome, so the summary states the stored one.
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
