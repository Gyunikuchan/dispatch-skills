// Reads the story file of a session and judges it against the delivered diff and the records.
import path from "node:path";

import { readTextIfPresent } from "../lib/node-fs-ext.ts";
import { planStem, storyName } from "../lib/session-paths.ts";
import { ToolError } from "../lib/tool-error.ts";
import { deliveredDiff } from "./delivered-diff.ts";
import type { DeliveredFile } from "./domain/patch.ts";
import { isTestFile } from "./domain/plan-paths.ts";
import { checkStory } from "./domain/story.ts";
import type { Story, StoryProblem } from "./domain/story.ts";
import { criterionStatuses, currentTree } from "./evidence.ts";
import type { CurrentTree } from "./evidence.ts";
import { diffPaths, gitPaths, headCommit, refCommit } from "./git.ts";
import type { GitDeps } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { criteriaOn } from "./inspection-sync.ts";
import {
  currentBase,
  integrationRecord,
  landedDelivery,
  openingFixes,
  workHistory,
} from "./integration-state.ts";
import { present } from "./narrow.ts";
import { checks, generatedPaths, loadPlan } from "./plan-view.ts";
import { proofView } from "./proof-view.ts";
import type { ProofView } from "./proof-view.ts";
import { binding } from "./records.ts";
import type { Fold } from "./records.ts";
import type { VerificationTarget } from "./verification-state.ts";

interface StoryState {
  path: string;
  state: "valid" | "missing" | "invalid";
  story?: Story;
  problems: StoryProblem[];
  notice?: string;
  files: DeliveredFile[];
  /** The listed paths that a commit outside this work also changed. */
  shared: string[];
  /** Every commit of the work, oldest first. */
  commits: string[];
  /** The task, claim, issue and concern IDs of the run, which the page never shows. */
  ids: string[];
  proofs: Record<VerificationTarget, ProofView | undefined>;
}

type Context = Pick<HandlerContext, "session" | "manifest" | "deps">;

// SECTION: refusal

/** `report render` returns all problems. */
const PROBLEMS_SHOWN = 3;

type Judged = Pick<StoryState, "path" | "state" | "problems">;

export const storyCause = ({ state, problems }: Judged) => {
  const rest = problems.length - PROBLEMS_SHOWN;

  return state === "missing"
    ? "the file is missing"
    : `${problems
        .slice(0, PROBLEMS_SHOWN)
        .map(({ part, message }) => `${part}: ${message}`)
        .join("; ")}${rest > 0 ? `; and ${rest} more` : ""}`;
};

export const storyRefusal = (story: Judged) =>
  story.state === "valid"
    ? null
    : new ToolError(
        "story-required",
        `No valid story at ${story.path}: ${storyCause(story)}; write it by the walkthrough template and check it with report render`
      );

// SECTION: content of the work

interface WorkContent {
  /** Where Git reads the content. */
  cwd: string;
  head: string;
  trees: CurrentTree;
}

const contentOf = async (
  { deps, manifest, session }: Context,
  fold: Fold,
  checkout: string | null
): Promise<WorkContent | null> => {
  const source = landedDelivery(fold)?.record.data.source;

  // The source and not the caller commit: a ref protects the source, while the user can rewrite the commit.
  if (source !== undefined) {
    const cwd = manifest.repositoryRoot;
    const tree = await refCommit(deps, cwd, `${source}^{tree}`);

    if (tree === undefined) {
      throw new ToolError(
        "recovery-blocked",
        `Git cannot read the delivered source ${source}, so the walkthrough stays as it is; restore that commit, then rerun`
      );
    }

    return { cwd, head: source, trees: { headTree: tree, testedTree: tree } };
  }

  return checkout === null
    ? null
    : {
        cwd: checkout,
        head: await headCommit(deps, checkout),
        trees: await currentTree(deps, session, checkout),
      };
};

/** `content` is the delivered source once a delivery landed, else the checkout; null without either. */
export const workState = async (
  ctx: Context,
  fold: Fold,
  checkout: string | null
) => {
  const plan = loadPlan(fold, ctx.manifest);
  const planPath = present(binding(fold)?.plan, "the bound plan path");
  const planChecks = checks(plan);
  const content = await contentOf(ctx, fold, checkout);

  const statuses = content
    ? await criteriaOn(ctx.deps, content.cwd, fold, planChecks, content.trees)
    : criterionStatuses(fold, planChecks, null);

  return {
    fold,
    plan,
    planStem: planStem(planPath, plan.title),
    planChecks,
    content,
    statuses,
    /** The statuses in the plan's wording, which the page prints and the story check judges. */
    criteria: statuses.map((row) => ({
      ...row,
      title:
        plan.criteria.find((criterion) => criterion.id === row.criterion)
          ?.title ?? row.criterion,
    })),
    // Without an integration there is no commit to start from.
    history: integrationRecord(fold) ? workHistory(fold) : undefined,
  };
};

type WorkState = Awaited<ReturnType<typeof workState>>;

// SECTION: paths of the work

// No path holds an empty segment, so this mark never reads as one.
const COMMIT_MARK = "//";

/** The paths that each commit changed; a merge counts by the paths that differ from all its parents. */
const commitChanges = async (
  deps: GitDeps,
  cwd: string,
  revisions: readonly string[]
) => {
  const changes: { commit: string; paths: string[] }[] = [];

  const entries = await gitPaths(deps, cwd, [
    "log",
    "--no-show-signature",
    "-c",
    `--format=${COMMIT_MARK}%H`,
    "--name-only",
    "--no-renames",
    "-z",
    ...revisions,
  ]);

  for (const entry of entries) {
    if (entry.startsWith(COMMIT_MARK)) {
      changes.push({ commit: entry.slice(COMMIT_MARK.length), paths: [] });
    } else {
      // NOTE: Git puts a newline between a commit line and its first path, also with `-z`.
      changes.at(-1)?.paths.push(entry.replace(/^\n/u, ""));
    }
  }

  return changes;
};

/** A delivery alone can miss a fix, because its span is empty when the caller already held the content. */
const ownPaths = async (
  deps: GitDeps,
  { cwd, head }: WorkContent,
  fold: Fold,
  landings: ReturnType<typeof workHistory>["landings"]
) => {
  const spans = landings.map(({ from, source }) => ({ from, to: source }));

  if (!landedDelivery(fold)) {
    spans.push({ from: currentBase(fold), to: head });
  }

  const fixes = openingFixes(fold).map(({ commit }) => commit);

  const [changed, fixed] = await Promise.all([
    Promise.all(spans.map(async (span) => await diffPaths(deps, cwd, span))),
    fixes.length > 0
      ? commitChanges(deps, cwd, ["--no-walk=unsorted", ...fixes])
      : [],
  ]);

  return [...changed.flat(), ...fixed.flatMap(({ paths }) => paths)];
};

const workDiff = async (
  { deps, manifest, session }: Context,
  { fold, plan }: Pick<WorkState, "fold" | "plan">,
  content: WorkContent,
  history: ReturnType<typeof workHistory>
) => {
  const { base, landings, ownCommits } = history;
  const { cwd, head } = content;

  const range = {
    root: manifest.repositoryRoot,
    session,
    cwd,
    from: base,
    to: head,
    generated: [...generatedPaths(plan)],
  };

  // With no caller commit after the base, the range holds nothing but this work.
  if (base === currentBase(fold)) {
    return {
      files: await deliveredDiff(deps, range),
      shared: [],
      commits: history.commits,
    };
  }

  const changes = await commitChanges(deps, cwd, [
    "--topo-order",
    `${base}..${currentBase(fold)}`,
  ]);

  const pathsIn = (own: boolean) =>
    changes
      .filter(({ commit }) => ownCommits.has(commit) === own)
      .flatMap(({ paths }) => paths);

  const own = new Set([
    ...pathsIn(true),
    ...(await ownPaths(deps, content, fold, landings)),
  ]);

  const files = await deliveredDiff(deps, { ...range, paths: [...own] });
  const others = new Set(pathsIn(false));

  const past = [base, ...changes.map(({ commit }) => commit).toReversed()];

  // A commit after the current base is the newest delivery.
  const age = (commit: string) =>
    past.includes(commit) ? past.indexOf(commit) : past.length;

  return {
    files,
    shared: files.map((file) => file.path).filter((name) => others.has(name)),
    commits: history.commits.toSorted((a, b) => age(a) - age(b)),
  };
};

/** None when Git cannot read a commit, because the paths only feed advice. */
const followUpPaths = async (
  deps: GitDeps,
  cwd: string,
  commits: readonly string[]
) => {
  if (commits.length === 0) {
    return new Set<string>();
  }

  try {
    const changes = await commitChanges(deps, cwd, [
      "--no-walk=unsorted",
      ...commits,
    ]);

    return new Set(changes.flatMap(({ paths }) => paths));
  } catch {
    return new Set<string>();
  }
};

/** The files of the landed delivery; none without one, or when Git or the records cannot give them. */
export const landedFiles = async (
  ctx: Context,
  fold: Fold
): Promise<DeliveredFile[] | undefined> => {
  try {
    const content = landedDelivery(fold)
      ? await contentOf(ctx, fold, null)
      : null;

    if (content) {
      const plan = loadPlan(fold, ctx.manifest);
      const history = workHistory(fold);
      const work = await workDiff(ctx, { fold, plan }, content, history);

      return work.files;
    }
  } catch {
    // The size stays unmeasured.
  }

  return undefined;
};

// SECTION: story

/** Without content there is no diff and no tree, so a story counts by its form. */
export const storyState = async (
  ctx: Context,
  state: WorkState
): Promise<StoryState> => {
  const { fold, plan, content, criteria, history } = state;
  const file = path.join(ctx.session, storyName(state.planStem));

  const proofs = {
    integration: proofView(fold, "integration"),
    other: proofView(fold, "other"),
  };

  const ids = [
    ...plan.tasks.map((task) => task.id),
    ...[proofs.integration, proofs.other].flatMap((proof) => [
      ...(proof?.rows ?? []).flatMap(({ id, issue }) =>
        issue === undefined ? [id] : [id, issue]
      ),
      ...(proof?.concerns ?? []).map((concern) => concern.id),
    ]),
  ];

  const work =
    content && history
      ? await workDiff(ctx, state, content, history)
      : { files: [], shared: [], commits: history?.commits ?? [] };

  const source = readTextIfPresent(file);

  const common = { path: file, ids, proofs, ...work };

  if (source === null) {
    return { ...common, state: "missing", problems: [] };
  }

  const testFiles = work.files.flatMap((entry) =>
    entry.action !== "deleted" && isTestFile(entry.path, plan.testPaths ?? [])
      ? [entry.path]
      : []
  );

  const followedUp =
    content && history
      ? await followUpPaths(ctx.deps, content.cwd, history.followUpCommits)
      : new Set<string>();

  const checked = checkStory(source, {
    files: content ? work.files : null,
    claims: proofs.integration?.rows ?? [],
    criteria: content ? criteria : [],
    ids,
    followUps: history?.followUps ?? 0,
    testFiles,
    followUpTests: testFiles.filter((name) => followedUp.has(name)),
  });

  return "story" in checked
    ? { ...common, ...checked, state: "valid", problems: [] }
    : { ...common, ...checked, state: "invalid" };
};
