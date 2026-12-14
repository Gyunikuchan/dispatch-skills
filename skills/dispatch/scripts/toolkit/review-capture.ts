import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { statePath } from "../lib/session-paths.ts";
import { artifactHash } from "./artifacts.ts";
import { governedText } from "./domain/document-lint.ts";
import { isArtifactReviewKind } from "./domain/ids.ts";
import { parsePlan, selectTaskBrief, taskMarkdown } from "./domain/plan.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import type { ReviewKind } from "./domain/types.ts";
import { git, gitOk, gitPaths, withTempIndex } from "./git.ts";
import type { GitDeps } from "./git.ts";
import type { SessionScope } from "./handler.ts";
import {
  currentBase,
  integratedTasks,
  integrationRecord,
  openingSeq,
} from "./integration-state.ts";
import { currentHashes, foldLedger } from "./ledger.ts";
import { textValue } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { artifactSections } from "./prompts.ts";
import { isPhase, latest } from "./records.ts";
import type { Fold } from "./records.ts";
import {
  reviewerInputPath,
  specSnapshotFile,
  targetSnapshotFile,
} from "./review-state.ts";
import type { ReviewSnapshot } from "./review-state.ts";
import { launchBase, launches } from "./writers.ts";

// NOTE: shared by every target rejection so the host can correct its target in one turn.
export const CODE_TARGETS =
  "code targets are integration, a bound-plan task ID, worktree, <a>..<b> or <rev>";

/** The code-review target form; plan and design reviews have none. */
export type CodeTarget =
  | "integration"
  | "task"
  | "worktree"
  | "range"
  | "revision";

/** Classifies a code-review target; `isTask` runs only for a name that no other form claims. */
export const classifyCodeTarget = (
  requested: string,
  isTask: (id: string) => boolean
): CodeTarget => {
  if (requested === "integration" || requested === "worktree") {
    return requested;
  }

  if (requested.includes("..")) {
    return "range";
  }

  return isTask(requested) ? "task" : "revision";
};

/** Git targets (worktree, range, revision) review bare commits, not bound-plan work. */
export const isGitTarget = (target: CodeTarget | undefined) =>
  target === "worktree" || target === "range" || target === "revision";

export type Capture = ReviewSnapshot & {
  specSource?: string;
  source?: string;
  taskSummary: string;
  cwd: string;
  changed: string[];
};

// NOTE: fix-review-lite reads the reviewed spec text from this snapshot; a failed write only leaves that text unavailable, so it never refuses the round.
const writeSpecSnapshot = (file: string, text: string) => {
  try {
    writeAtomic(file, text);
  } catch {
    void 0;
    /* advisory evidence only */
  }
};

export const writeReviewerInput = (
  reviewDir: string,
  roundNumber: number,
  source: string
) => {
  // A write failure refuses the round before any launch.
  const file = reviewerInputPath(reviewDir, roundNumber);

  try {
    fs.writeFileSync(file, governedText(source));
  } catch (error) {
    throw new ToolError(
      2,
      "review-failed",
      `Cannot write reviewer input ${file}: ${errorMessage(error)}`
    );
  }
};

export const writeRoundSnapshots = (
  dir: string,
  kind: ReviewKind,
  captured: Capture
) => {
  if (captured.source !== undefined) {
    fs.writeFileSync(targetSnapshotFile(dir), captured.source);
  }

  if (isArtifactReviewKind(kind) && captured.specSource !== undefined) {
    writeSpecSnapshot(specSnapshotFile(dir), captured.specSource);
  }
};

/** The review spec named by `--spec` or the bind: its real path, text and hash. No spec refuses `lint-errors`; an unreadable one refuses `invalid-input`. */
export const resolveSpec = (
  values: SessionScope["values"],
  fold: Fold,
  root: string
) => {
  const input: unknown = values?.["spec"] ?? latest(fold, "bind")?.data["spec"];

  if (typeof input !== "string") {
    throw new ToolError(
      4,
      "lint-errors",
      "Review needs --spec or a bound spec"
    );
  }

  let specPath = path.resolve(root, input);
  let text: string;

  try {
    specPath = fs.realpathSync.native(specPath);
    text = fs.readFileSync(specPath, "utf-8");
  } catch {
    throw new ToolError(1, "invalid-input", `Cannot read spec ${specPath}`);
  }

  return { path: specPath, text, hash: artifactHash("spec", text) };
};

/** The commit that `ref` names, else `invalid-input` that lists the accepted code targets. */
const resolveRevision = async (deps: GitDeps, cwd: string, ref: string) => {
  const result = await git(deps, cwd, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref}^{commit}`,
  ]);

  if (result.exit) {
    throw new ToolError(
      1,
      "invalid-input",
      `Cannot resolve revision ${ref}; ${CODE_TARGETS}`
    );
  }

  return result.stdout.trim();
};

/** HEAD and a commit of the working tree on top of it, tracked changes and new files included and the session folder left out; the temporary index leaves the repository index untouched. */
export const worktreeSnapshot = async (
  deps: GitDeps,
  cwd: string,
  session: string
) => {
  const base = await resolveRevision(deps, cwd, "HEAD");

  const relative = toPosixPath(
    path.relative(fs.realpathSync(cwd), fs.realpathSync(session))
  );

  const inside =
    relative !== ".." &&
    !relative.startsWith("../") &&
    !path.isAbsolute(relative);

  const index = statePath(session, "tmp", `${crypto.randomUUID()}.index`);

  const head = await withTempIndex(index, async (env) => {
    await gitOk(deps, cwd, ["read-tree", base], env);

    if (!inside || relative) {
      await gitOk(deps, cwd, ["add", "-A", "--", "."], env);
    }

    // NOTE: an exclude pathspec makes git add exit 1 when it names an ignored path, so reset the session to HEAD after add.
    if (inside && relative) {
      await gitOk(
        deps,
        cwd,
        ["reset", "-q", base, "--", `:(top,literal)${relative}`],
        env
      );
    }

    const tree = await gitOk(deps, cwd, ["write-tree"], env);

    return await gitOk(
      deps,
      cwd,
      ["commit-tree", tree, "-p", base, "-m", "dispatch review snapshot"],
      {
        GIT_AUTHOR_NAME: "Dispatch Review",
        GIT_COMMITTER_NAME: "Dispatch Review",
        GIT_AUTHOR_EMAIL: "dispatch-review@localhost",
        GIT_COMMITTER_EMAIL: "dispatch-review@localhost",
        GIT_AUTHOR_DATE: "1970-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "1970-01-01T00:00:00Z",
      }
    );
  });

  return { base, head };
};

// oxlint-disable-next-line eslint/complexity -- capture branches per spec-input shape, review kind, and revision state.
export const captureReviewTarget = async (
  { session, manifest, deps, values = {} }: SessionScope,
  kind: ReviewKind,
  artifact: string,
  requested: string,
  target: CodeTarget | undefined
) => {
  const current = foldLedger(session);
  const bind = latest(current, "bind");

  const { text: specText, ...spec } = resolveSpec(
    values,
    current,
    manifest.repositoryRoot
  );

  const intent =
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- an empty Intent section falls back to the default review text.
    artifactSections(specText).get("Intent & Problem") ||
    "Review the selected changes.";

  if (kind !== "code") {
    const source = fs.readFileSync(artifact, "utf-8");

    return {
      artifactPath: fs.realpathSync.native(artifact),
      spec,
      specSource: specText,
      target: artifactHash(kind, source),
      source,
      taskSummary: intent,
      cwd: manifest.repositoryRoot,
      changed: [],
    };
  }

  let base: string;
  let head: string;
  let cwd = manifest.repositoryRoot;
  let summary: string;

  const revision = async (ref: string) => await resolveRevision(deps, cwd, ref);

  if (target === "integration") {
    if (typeof bind?.data["plan"] !== "string" || bind.data["plan"] === "") {
      throw new ToolError(
        4,
        "lint-errors",
        "Review of integration needs a bound plan"
      );
    }

    const integration = integrationRecord(current);

    const tasks = integratedTasks(current);

    if (!integration || tasks.length === 0) {
      throw new ToolError(
        4,
        "nothing-to-review",
        "No task has been integrated"
      );
    }

    cwd = path.resolve(session, textValue(integration.data["path"]));
    base = currentBase(current);
    head = await gitOk(deps, cwd, ["rev-parse", "HEAD"]);
    summary = `Integrated tasks: ${tasks.join(", ")}`;

    // NOTE: reviewers judge each test the current cleanup removed, so the summary names its commit; a zero-count cleanup made none.
    const cleanup = current.records.findLast(
      (row) =>
        row.seq > openingSeq(current) &&
        isPhase(row, "integrate", "test-cleanup")
    );

    if (cleanup && cleanup.data["to"] !== cleanup.data["from"]) {
      const short = textValue(cleanup.data["to"]).slice(0, 12);
      summary += `\n\nTest cleanup commit ${short}: judge each test it deletes, merges or downgrades against the testing bar (\`git show ${short}\`).`;
    }
  } else if (target === "task") {
    if (typeof bind?.data["plan"] !== "string" || bind.data["plan"] === "") {
      throw new ToolError(
        4,
        "lint-errors",
        "Review of a task needs a bound plan"
      );
    }

    const launch = launches(current, requested).findLast(
      (entry) => entry.finished
    );

    if (!launch?.finished) {
      throw new ToolError(
        1,
        "invalid-input",
        `No finished launch for ${requested}`
      );
    }

    base = textValue(launchBase(launch.record)["commit"]);
    head = textValue(launch.finished.data["candidate"]);

    const planPath = path.resolve(
      manifest.repositoryRoot,
      textValue(bind.data["plan"])
    );

    const planText = fs.readFileSync(planPath, "utf-8");
    const plan = parsePlan(planText);

    if (!plan.ok) {
      throw new ToolError(4, "lint-errors", JSON.stringify(plan.defects));
    }

    const brief = selectTaskBrief(plan.plan, requested);

    if (!brief) {
      throw new ToolError(1, "invalid-input", `Unknown task ${requested}`);
    }

    summary = taskMarkdown(planText, brief);
  } else {
    if (target === "worktree") {
      ({ base, head } = await worktreeSnapshot(deps, cwd, session));
    } else if (target === "range") {
      if (requested.includes("...")) {
        throw new ToolError(
          1,
          "invalid-input",
          "Three-dot revision ranges are not supported; use a..b"
        );
      }

      const parts = requested.split("..");

      if (
        parts.length !== 2 ||
        parts[0] === undefined ||
        parts[0] === "" ||
        parts[1] === undefined ||
        parts[1] === ""
      ) {
        throw new ToolError(1, "invalid-input", "Expected a..b revision range");
      }

      base = await revision(parts[0]);
      head = await revision(parts[1]);
    } else {
      const ref = await revision(requested);
      head = await revision("HEAD");
      const result = await git(deps, cwd, ["merge-base", ref, head]);

      if (result.exit) {
        throw new ToolError(
          1,
          "invalid-input",
          `Revision ${requested} has no common ancestor with HEAD`
        );
      }

      base = result.stdout.trim();
    }

    summary = `Changes ${base.slice(0, 12)}..${head.slice(0, 12)}`;
  }

  const changed = await gitPaths(deps, manifest.repositoryRoot, [
    "diff",
    "--name-only",
    "-z",
    base,
    head,
  ]);

  if (!changed.length) {
    throw new ToolError(
      4,
      "nothing-to-review",
      `No changes between ${base.slice(0, 12)}..${head.slice(0, 12)}`
    );
  }

  return {
    ...(!isGitTarget(target) &&
      bind && {
        artifacts: {
          ...currentHashes(manifest.repositoryRoot, bind),
          spec: spec.hash,
        },
      }),
    spec,
    target: { base, head },
    taskSummary: `${intent}\n\n${summary}`,
    cwd,
    changed,
  };
};
