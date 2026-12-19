import fs from "node:fs";
import path from "node:path";

import { isRecord } from "../lib/json.ts";
import type { JsonObject } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { readManifest } from "../lib/session.ts";
import { artifactHash, artifactKind } from "./artifacts.ts";
import { briefSummary } from "./brief-shared.ts";
import { reviewId } from "./domain/ids.ts";
import { specStatusLine, withSpecApproval } from "./domain/spec.ts";
import { stableValue } from "./domain/stable-value.ts";
import { renderFixReviewLiteBrief } from "./fix-review-lite.ts";
import type { HandlerContext } from "./handler.ts";
import { readJsonPayload } from "./input.ts";
import { foldLedger, withLedger } from "./ledger.ts";
import {
  fixPlan,
  documentKind,
  lintArtifact,
  lintDocument,
  lintContextMapFile,
} from "./lint.ts";
import type { LockDeps } from "./lock.ts";
import { textValue } from "./narrow.ts";
import { inStep, stepPrefix, summaryWithItems, ToolError } from "./output.ts";
import { latest, validateRecord } from "./records.ts";
import type { Fold, Kind, LedgerRecord } from "./records.ts";
import {
  listRounds,
  readRound,
  reviewDirectory,
  reviewFindingsFile,
  reviewRoundDirectory,
} from "./review-state.ts";
import type { Round } from "./review-state.ts";

/** The artifact hash that the latest completed round of a review snapshotted as its target; a round is complete once its `findings.json` exists. */
const reviewedTarget = (session: string, review: string) => {
  const directory = reviewDirectory(session, review);

  for (const { name, number } of listRounds(directory).toReversed()) {
    const round = reviewRoundDirectory(directory, number);

    if (!fs.existsSync(reviewFindingsFile(round))) {
      continue;
    }

    let stored: Round | null;

    try {
      stored = readRound(round);
    } catch (error) {
      // A corrupt round snapshots nothing; the next older round decides.
      if (error instanceof ToolError && error.reason === "review-corrupt") {
        continue;
      }

      throw error;
    }

    if (typeof stored?.target === "string") {
      return { target: stored.target, round: `${review}/${name}` };
    }
  }

  // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the early-exit and valued branches.
  return undefined;
};

/** True when both paths resolve to one file; a missing or unreadable path matches nothing. */
const sameFile = (left: string, right: string) => {
  try {
    return path.relative(fs.realpathSync(left), fs.realpathSync(right)) === "";
  } catch {
    return false;
  }
};

// NOTE: a bound plan or design lints against its governing spec, so an omitted requirement fails the plain lint like the edit path.
const lintBound = (fold: Fold, file: string, repositoryRoot: string) => {
  const bind = latest(fold, "bind");

  return lintArtifact(file, { repositoryRoot, fold, ...(bind && { bind }) });
};

const appendLintEdit = async (
  session: string,
  artifactPath: string,
  fields: {
    class: string;
    affects: string[];
    rationale: string;
    diffRef: string;
    before?: string;
  },
  deps: LockDeps
) =>
  // oxlint-disable-next-line eslint/complexity -- lint-run branches per artifact errors, binding match, and prior record.
  await withLedger(session, deps, async (tx) => {
    const { repositoryRoot } = readManifest(session);
    const bind = latest(tx.fold, "bind");
    const value = lintBound(tx.fold, artifactPath, repositoryRoot);

    if (value.errors.length) {
      return { value };
    }

    const { kind: artifact, hash: after } = value;
    const bound: unknown = bind?.data[artifact];

    if (typeof bound !== "string" || bound === "") {
      throw new ToolError(
        1,
        "invalid-record",
        `Artifact kind is not bound: ${artifact}`
      );
    }

    const boundPath = path.resolve(repositoryRoot, bound);

    if (!sameFile(boundPath, artifactPath)) {
      throw new ToolError(
        1,
        "invalid-record",
        `Linted path must match the bound ${artifact} path: ${bound}`
      );
    }

    let matchingBinding = false;
    let editCount = 0;
    let previous: LedgerRecord | undefined;

    for (const row of tx.fold.records) {
      if (row.kind === "bind") {
        // Compare stored paths because an earlier target may have moved or been removed.
        const boundAtEdit: unknown = row.data[artifact];
        matchingBinding =
          Boolean(boundAtEdit) &&
          path.relative(
            boundPath,
            path.resolve(repositoryRoot, textValue(boundAtEdit))
          ) === "";
      } else if (row.kind === "edit" && row.data["artifact"] === artifact) {
        editCount += 1;

        if (matchingBinding) {
          previous = row;
        }
      }
    }

    const { before: explicitBefore, ...details } = fields;

    if (previous) {
      const earlierBefore = textValue(previous.data["before"]);

      const candidate = {
        artifact,
        before: explicitBefore ?? earlierBefore,
        after,
        ...details,
      };

      if (stableValue(previous.data) === stableValue(candidate)) {
        return {
          value,
          edit: {
            seq: previous.seq,
            deduped: true,
            before: earlierBefore,
            after,
          },
        };
      }
    }

    // The latest-sequenced of the previous edit, an approval and a confirmation starts the next edit.
    const headRow = tx.fold.records.findLast(
      (row) =>
        row === previous ||
        ((row.kind === "approval" || row.kind === "confirm") &&
          typeof row.data[artifact] === "string")
    );

    const head =
      headRow === undefined
        ? undefined
        : textValue(headRow.data[headRow === previous ? "after" : artifact]);

    // The first source that exists decides `before`: the chain head, else what the latest completed review round saw, else the hash stored when the path was bound.
    const review = reviewId(artifact, boundPath);

    const snapshot =
      head === undefined ? reviewedTarget(session, review) : undefined;

    const stored: unknown = bind?.data["hashes"];

    const bindHash =
      isRecord(stored) && typeof stored[artifact] === "string"
        ? stored[artifact]
        : undefined;

    const source = [
      { hash: head, label: `the ${artifact} chain head ${head}` },
      {
        hash: snapshot?.target,
        label: `the reviewed target ${snapshot?.target} of ${snapshot?.round}`,
      },
      { hash: bindHash, label: `the bind hash ${bindHash} of ${bound}` },
    ].find((candidate) => candidate.hash !== undefined);

    if (
      explicitBefore !== undefined &&
      source !== undefined &&
      explicitBefore !== source.hash
    ) {
      throw new ToolError(
        1,
        "invalid-input",
        `before ${explicitBefore} differs from ${source.label}; omit before to derive it`
      );
    }

    const before = source?.hash ?? explicitBefore;

    if (before === undefined) {
      throw new ToolError(
        1,
        "invalid-input",
        `--edit requires before for the first ${
          artifact
        } edit at the bound path: its bind stored no hash and no completed review round exists for ${review}; pass the value.hash of the last lint run before the edit`
      );
    }

    if (before === after) {
      throw new ToolError(
        1,
        "no-change",
        `Lint hash equals before for ${artifact}`
      );
    }

    const appended = await tx.append({
      kind: "edit",
      by: "orchestrator",
      key: `lint-edit:${artifact}:${editCount + 1}`,
      data: { artifact, before, after, ...details },
    });

    return { value, edit: { ...appended, before, after } };
  });

// SECTION: Lint modes
// Each mode bars the flags of the others; a plain artifact lint takes only the edit flags.
const DIRECT_EDIT = [
  { flag: "class", key: "class" },
  { flag: "rationale", key: "rationale" },
  { flag: "affects", key: "affects" },
  { flag: "diff-ref", key: "diffRef" },
];

const EDIT_FLAGS = ["edit", "json", ...DIRECT_EDIT.map(({ flag }) => flag)];

const LINT_BARRED_FLAGS = {
  claims: [...EDIT_FLAGS, "confirm", "fix", "fix-review-lite"],
  confirm: [...EDIT_FLAGS, "cycle", "fix", "fix-review-lite"],
  fix: [...EDIT_FLAGS, "cycle", "fix-review-lite"],
  artifact: ["cycle"],
};

const checkLintFlags = (
  values: HandlerContext["values"],
  mode: keyof typeof LINT_BARRED_FLAGS
) => {
  const clash = LINT_BARRED_FLAGS[mode].find(
    (flag) => values[flag] !== undefined && values[flag] !== false
  );

  if (clash !== undefined) {
    throw new ToolError(
      1,
      "invalid-input",
      mode === "artifact"
        ? `--${clash} is only for a claims or corrections file`
        : `--${clash} cannot combine with ${mode === "claims" ? "a claims or corrections file" : `--${mode}`}`
    );
  }
};

const planReviewed = (session: string, plan: string) => {
  const directory = reviewDirectory(session, reviewId("plan", plan));

  return listRounds(directory).some(({ number }) =>
    fs.existsSync(reviewFindingsFile(reviewRoundDirectory(directory, number)))
  );
};

/** Why `lint run --fix` must not move the plan: an approval or a completed review round binds its bytes. */
const planLock = (fold: Fold, session: string, plan: string) => {
  if (
    fold.records.some(
      (row) => row.kind === "approval" && Object.hasOwn(row.data, "plan")
    )
  ) {
    return "the session holds a plan approval";
  }

  return planReviewed(session, plan)
    ? "a review round of the plan is complete"
    : undefined;
};

// NOTE: --fix runs under the session lease so an approval cannot land between the guard and the write.
const lintFixed = async (ctx: HandlerContext, artifactPath: string) =>
  await withLedger(
    ctx.session,
    ctx.deps,
    // oxlint-disable-next-line eslint/require-await -- LedgerTransaction callbacks return a promise; the fix path is synchronous.
    async (tx) => ({
      fixed: fixPlan(artifactPath, () =>
        planLock(tx.fold, ctx.session, artifactPath)
      ),
      value: lintBound(
        foldLedger(ctx.session),
        artifactPath,
        ctx.manifest.repositoryRoot
      ),
    })
  );

const refuse = (message: string) =>
  new ToolError(1, "invalid-input", `--confirm ${message}`);

// A user gate covers only recorded text: the newest bind hash, edit `after` or approval since the bind (a confirm repeats one of them); a bind with none refuses.
const SPEC_HASH: Partial<Record<Kind, (data: JsonObject) => unknown>> = {
  bind: ({ hashes }) => isRecord(hashes) && hashes["spec"],
  edit: ({ artifact, after }) => artifact === "spec" && after,
  approval: ({ spec }) => spec,
};

const recordedSpecHash = (fold: Fold) =>
  fold.records
    .filter((row) => row.seq >= (latest(fold, "bind")?.seq ?? Infinity))
    .map((row) => SPEC_HASH[row.kind]?.(row.data))
    .findLast((hash) => typeof hash === "string");

// NOTE: the ledger append comes first, so a crash before the stamp leaves the ledger authoritative and a rerun with the same quote completes the stamp. The first confirm precedes any bind, since a bind needs a plan or design.
const confirmSpec = async (
  ctx: HandlerContext,
  artifactPath: string,
  quote: string
) => {
  if (quote.trim() === "" || /[\r\n]/u.test(quote)) {
    throw refuse("needs the user's quote as one nonblank line");
  }

  const { repositoryRoot } = ctx.manifest;

  return await withLedger(ctx.session, ctx.deps, async (tx) => {
    const bind = latest(tx.fold, "bind");
    const bound = bind?.data["spec"];

    if (
      bind === undefined
        ? artifactKind(artifactPath) !== "spec"
        : typeof bound !== "string" ||
          !sameFile(path.resolve(repositoryRoot, bound), artifactPath)
    ) {
      throw refuse("applies only to the bound spec, or a spec before any bind");
    }

    const value = lintBound(tx.fold, artifactPath, repositoryRoot);

    if (value.errors.length) {
      return { value };
    }

    if (bind && recordedSpecHash(tx.fold) !== value.hash) {
      throw refuse(
        "needs recorded text; run lint run --edit, or rebind with a fresh key when the bind stored no spec hash"
      );
    }

    const file = fs.realpathSync(artifactPath);
    const source = fs.readFileSync(file, "utf-8");
    const status = specStatusLine(source);

    const stamped = withSpecApproval(
      source,
      quote,
      new Date(ctx.deps.clock()).toISOString().slice(0, 10)
    );

    // `artifactHash` is the hash authority: refuse before any record if the stamp would move it.
    if (artifactHash("spec", stamped) !== value.hash) {
      throw refuse("would change the spec hash; drop line separators");
    }

    const confirm = await tx.append({
      kind: "confirm",
      by: "user",
      quote,
      key: `confirm:${value.hash}`,
      data: { spec: value.hash },
    });

    const needsStamp = specStatusLine(stamped) !== status;

    if (needsStamp) {
      writeAtomic(file, stamped);
    }

    return { value, confirm, stamped: needsStamp };
  });
};

interface LintEditFields {
  class: string;
  affects: string[];
  rationale: string;
  diffRef: string;
  before?: string;
}

const isLintEditFields = (value: unknown): value is LintEditFields =>
  isRecord(value) &&
  typeof value["class"] === "string" &&
  Array.isArray(value["affects"]) &&
  value["affects"].every((item) => typeof item === "string") &&
  typeof value["rationale"] === "string" &&
  typeof value["diffRef"] === "string" &&
  (value["before"] === undefined || typeof value["before"] === "string");

const readLintEditFields = (ctx: HandlerContext) => {
  const input = readJsonPayload(ctx, {
    fileFlag: "edit",
    inlineFlag: "json",
    direct: DIRECT_EDIT,
    optional: true,
    label: "--edit fields",
  });

  if (input === undefined) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the absent and validated branches.
    return undefined;
  }

  if (!isRecord(input)) {
    throw new ToolError(
      1,
      "invalid-input",
      "--edit fields must be a JSON object"
    );
  }

  // A direct flag carries the affected IDs as one comma-separated string.
  const fields =
    typeof ctx.values["affects"] === "string"
      ? {
          ...input,
          affects: ctx.values["affects"].split(",").map((id) => id.trim()),
        }
      : input;

  const allowed = ["class", "affects", "rationale", "diffRef", "before"];
  const unknownKey = Object.keys(fields).find((key) => !allowed.includes(key));

  if (unknownKey !== undefined) {
    throw new ToolError(
      1,
      "invalid-input",
      `Unknown --edit field: ${unknownKey}. Allowed fields: ${allowed.join(", ")}.`
    );
  }

  // The ledger supplies these fields under the session lease. Use valid placeholders to check caller fields now.
  const placeholder = `sha256:${"0".repeat(64)}`;

  try {
    validateRecord({
      kind: "edit",
      by: "orchestrator",
      key: "lint-edit:plan:1",
      data: {
        before: placeholder,
        ...fields,
        artifact: "plan",
        after: placeholder,
      },
    });
  } catch (error) {
    if (error instanceof ToolError) {
      throw new ToolError(1, "invalid-input", error.message);
    }

    throw error;
  }

  // validateRecord already refused a wrong shape; this carries that proof into the type.
  if (!isLintEditFields(fields)) {
    throw new ToolError(1, "invalid-input", "--edit fields are invalid");
  }

  return fields;
};

/** The `lint run` grammar; its arity refusal quotes it. */
export const LINT_RUN_ARGUMENTS =
  "lint run <artifact> --session <session> [--edit <fields.json|-> | --json <json|-> | --class <class> --rationale <text> --affects <id[,id...]> --diff-ref <ref>] [--confirm <quote>] [--fix-review-lite] [--fix] [--cycle <n>]";

// oxlint-disable-next-line eslint/complexity -- lint-run branches per artifact errors, edit payload, and brief flag.
export const lintRun = async (ctx: HandlerContext) => {
  const { args, manifest, session, deps } = ctx;
  const [target] = args;

  if (args.length !== 1 || target === undefined) {
    throw new ToolError(
      1,
      "invalid-input",
      `lint run takes one artifact path. Usage: ${LINT_RUN_ARGUMENTS}`
    );
  }

  const fix = ctx.values["fix"] === true;

  const kind = documentKind(target);

  if (kind !== undefined) {
    checkLintFlags(ctx.values, "claims");

    const document = lintDocument(
      kind,
      session,
      path.resolve(target),
      typeof ctx.values["cycle"] === "string" ? ctx.values["cycle"] : undefined
    );

    return {
      ok: true,
      value: { kind, errors: [], ...document },
      summary: `${kind}: ${document.rows} rows, cycle ${document.cycle}, 0 errors${
        document.warnings.length > 0
          ? `, ${document.warnings.length} warnings`
          : ""
      }; ${document.hash}`,
      exit: 0,
    };
  }

  const quote = ctx.values["confirm"];

  const mode =
    (["confirm", "fix"] as const).find(
      (flag) => ctx.values[flag] !== undefined && ctx.values[flag] !== false
    ) ?? "artifact";

  checkLintFlags(ctx.values, mode);
  const withBrief = ctx.values["fix-review-lite"] === true;
  let editFields: ReturnType<typeof readLintEditFields>;

  try {
    editFields = readLintEditFields(ctx);
  } catch (error) {
    throw withBrief ? inStep(error, "edit") : error;
  }

  if (withBrief && !editFields) {
    throw new ToolError(
      1,
      "invalid-input",
      "--fix-review-lite needs --edit, --json or --class with --rationale, --affects and --diff-ref"
    );
  }

  const artifactPath = path.resolve(target);
  const isContext = artifactKind(artifactPath) === "context";

  let checked: (
    | Awaited<ReturnType<typeof appendLintEdit>>
    | Awaited<ReturnType<typeof confirmSpec>>
  ) & { fixed?: string[] };

  try {
    if (editFields) {
      if (isContext) {
        throw new ToolError(
          1,
          "invalid-input",
          "--edit cannot record a context map"
        );
      }

      checked = await appendLintEdit(session, artifactPath, editFields, deps);
    } else if (typeof quote === "string") {
      checked = await confirmSpec(ctx, artifactPath, quote);
    } else if (fix) {
      checked = await lintFixed(ctx, artifactPath);
    } else {
      const { repositoryRoot } = manifest;

      checked = {
        value: isContext
          ? await lintContextMapFile(deps, artifactPath, repositoryRoot)
          : lintBound(foldLedger(session), artifactPath, repositoryRoot),
      };
    }
  } catch (error) {
    throw withBrief ? inStep(error, "edit") : error;
  }

  const { value } = checked;
  const ok = value.errors.length === 0;

  const { fixed = [] } = "fixed" in checked ? checked : {};

  const items = [
    ...fixed.map((entry) => `fixed: ${entry}`),
    ...[...value.errors, ...value.warnings].map(
      (defect) => `L${defect.line ?? "-"} ${defect.code}: ${defect.message}`
    ),
  ];

  const edit = "edit" in checked ? checked.edit : undefined;
  const { confirm, stamped } = "confirm" in checked ? checked : {};
  const step = edit ?? confirm;

  const recorded = step
    ? `${edit ? "edit" : "confirm"} seq ${step.seq} ${step.deduped ? "deduped" : "appended"}${stamped === true ? "; stamped" : ""}`
    : "";

  const head = `${value.kind}: ${value.errors.length} errors, ${
    value.warnings.length
  } warnings; ${value.hash}${recorded && `; ${recorded}`}${
    fix ? `; fixed ${fixed.length}` : ""
  }`;

  if (withBrief && ok && edit) {
    let rendered: Awaited<ReturnType<typeof renderFixReviewLiteBrief>>;

    try {
      // NOTE: pass the process-resolved path so a relative target is not re-resolved against the repository root.
      rendered = await renderFixReviewLiteBrief({
        ...ctx,
        args: [artifactPath],
      });
    } catch (error) {
      throw inStep(error, "fix-review-lite", recorded);
    }

    const { value: brief, postFold } = rendered;

    return {
      ok: true,
      value: { ...value, edit, brief },
      summary: briefSummary(
        `${head}; brief ${brief.review} round ${brief.round}: ${brief.citations} citations, ${brief.unresolved} unresolved, ${brief.withheld} withheld`,
        deps.orchestrator?.platform,
        brief,
        brief.briefPath,
        brief.bytes,
        `; skeleton ${JSON.stringify(brief.noteSkeleton)}`
      ),
      exit: 0,
      postFold,
    };
  }

  return {
    ok,
    value: {
      ...value,
      ...(edit && { edit }),
      ...(confirm && { confirm, stamped }),
      ...(fix && { fixed }),
    },
    summary: summaryWithItems(
      withBrief && !ok ? `lint-errors; ${head}` : head,
      items,
      withBrief && !ok ? Buffer.byteLength(stepPrefix("edit")) : 0
    ),
    exit: ok ? 0 : 4,
    ...(!ok && { reason: "lint-errors" }),
    ...(!ok && withBrief && { step: "edit" }),
  };
};
