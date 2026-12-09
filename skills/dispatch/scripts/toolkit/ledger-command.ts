import fs from "node:fs";
import path from "node:path";

import { errorMessage, stripBom } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { appendCleanupCheckpoint } from "./cleanup-checkpoint.ts";
import { reviewId } from "./domain/ids.ts";
import type { HandlerContext } from "./handler.ts";
import { appendRecords, foldLedger, queryLedger } from "./ledger.ts";
import { present, textValue } from "./narrow.ts";
import { summaryWithItems, ToolError } from "./output.ts";
import type { Fold } from "./records.ts";
import { refreshFindingsSection, rulingReview } from "./review-findings.ts";
import { reviewDirectory } from "./review-state.ts";

const warnedSummary = (outcome: string, warnings: string[]) =>
  summaryWithItems(
    warnings.length
      ? `${outcome}; ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`
      : outcome,
    warnings
  );

// oxlint-disable-next-line eslint/complexity -- ledger-append branches per arg shape, cleanup value, and stdin presence.
export const ledgerAppend = async ({
  session,
  manifest,
  args,
  values,
  deps,
}: HandlerContext) => {
  const [source] = args;

  if (args.length !== 1 || source === undefined) {
    throw new ToolError(
      1,
      "invalid-input",
      "ledger append takes one record file or -: ledger append <record.json|-> --session <session>"
    );
  }

  const stdin = source === "-";

  if (values["cleanup"] !== undefined && !stdin) {
    throw new ToolError(1, "invalid-input", "--cleanup requires stdin");
  }

  const file = stdin ? "" : path.resolve(source);
  let text: string;

  try {
    text = stdin
      ? present(deps.readStdin, "stdin reader")()
      : fs.readFileSync(file, "utf-8");
  } catch {
    throw new ToolError(
      1,
      "invalid-input",
      stdin
        ? "Cannot read records from stdin"
        : `Cannot read record file ${file}`
    );
  }

  let input: unknown;

  try {
    input = JSON.parse(stripBom(text));
  } catch (error) {
    throw new ToolError(
      1,
      "invalid-input",
      (stdin
        ? "Records from stdin are not valid JSON: "
        : `Record file ${file} is not valid JSON: `) + errorMessage(error)
    );
  }

  if (values["cleanup"] !== undefined) {
    const { result: value, fold: postFold } = await appendCleanupCheckpoint(
      session,
      values["cleanup"],
      input,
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

  let findingsSection: ReturnType<typeof refreshFindingsSection> | null = null;
  let findingsSectionReason: string | undefined;
  let postFold: Fold | undefined;

  const appended = await appendRecords(session, input, deps, {
    onCommit: (fold) => {
      postFold = fold;
      const reviews = new Set<string>();

      for (const item of Array.isArray(input) ? input : [input]) {
        if (!isRecord(item)) {
          continue;
        }

        const record = item;
        const { data } = record;

        if (!isRecord(data)) {
          continue;
        }

        // A bind that follows a review renders the rounds its refreshes skipped; a bind before any review leaves the artifact alone.
        if (record["kind"] === "bind") {
          for (const kind of ["plan", "design"] as const) {
            const relative = data[kind];

            if (typeof relative !== "string") {
              continue;
            }

            const review = reviewId(
              kind,
              path.resolve(manifest.repositoryRoot, relative)
            );

            if (fs.existsSync(reviewDirectory(session, review))) {
              reviews.add(review);
            }
          }

          continue;
        }

        if (record["kind"] !== "ruling") {
          continue;
        }

        const { subject } = data;

        const review =
          typeof subject === "string" ? rulingReview(subject) : null;

        if (review !== null) {
          reviews.add(review);
        }
      }

      for (const review of reviews) {
        findingsSection = refreshFindingsSection(
          session,
          manifest,
          review,
          // oxlint-disable-next-line eslint/no-loop-func -- the reason callback runs synchronously inside refreshFindingsSection; no deferred capture occurs.
          (reason) => {
            findingsSectionReason = reason;
          }
        );

        if (findingsSection !== "skipped") {
          findingsSectionReason = undefined;
        }
      }
    },
  });

  const value = {
    ...appended,
    ...(Boolean(findingsSection) && {
      findingsSection,
      ...(findingsSectionReason !== undefined &&
        findingsSectionReason !== "" && { findingsSectionReason }),
    }),
  };

  const outcome = Array.isArray(input)
    ? `${appended.count} records (last seq ${appended.seq}${
        appended.deduped ? ", all deduped" : ""
      })`
    : `seq ${value.seq}${value.deduped ? " deduped" : " appended"}`;

  // A verification record may omit its outcome, so the summary states the stored one.
  const last = postFold?.records.find((row) => row.seq === appended.seq);

  const stored =
    last?.kind === "integrate" && last.data.phase === "verification"
      ? `, outcome ${textValue(last.data["outcome"])}`
      : "";

  const summary = warnedSummary(`${outcome}${stored}`, appended.warnings ?? []);

  return { ok: true, value, summary, exit: 0, ...(postFold && { postFold }) };
};

// oxlint-disable-next-line eslint/require-await -- handlers return a promise; the query path is synchronous.
export const ledgerQuery = async ({
  session,
  values,
  args,
}: HandlerContext) => {
  if (args.length) {
    throw new ToolError(1, "invalid-input", "query takes only filters");
  }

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
