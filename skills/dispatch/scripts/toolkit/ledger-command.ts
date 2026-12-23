import fs from "node:fs";
import path from "node:path";

import { isRecord } from "../lib/json.ts";
import { appendCleanupCheckpoint } from "./cleanup-checkpoint.ts";
import { isGitObjectId, reviewId } from "./domain/ids.ts";
import type { HandlerContext } from "./handler.ts";
import { readJsonPayload } from "./input.ts";
import { appendRecords, foldLedger, queryLedger } from "./ledger.ts";
import { assertLintClean } from "./lint.ts";
import { textValue } from "./narrow.ts";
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

  let findingsSection: ReturnType<typeof refreshFindingsSection> | null = null;
  let findingsSectionReason: string | undefined;
  let postFold: Fold | undefined;
  const lintWarnings: string[] = [];

  const appended = await appendRecords(session, input, deps, {
    checkBind: (bind) => {
      const bound = bind.data.plan ?? bind.data.design;

      if (bound !== undefined) {
        const { repositoryRoot } = manifest;

        lintWarnings.push(
          ...assertLintClean(path.resolve(repositoryRoot, bound), {
            repositoryRoot,
            binding: bind.data,
          })
        );
      }
    },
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
    ...(lintWarnings.length > 0 && { lintWarnings }),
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
      ? `, outcome ${textValue(last.data.outcome)}`
      : "";

  const summary = warnedSummary(`${outcome}${stored}`, [
    ...(appended.warnings ?? []),
    ...lintWarnings,
  ]);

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
