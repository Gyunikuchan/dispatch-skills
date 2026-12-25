// Reads the story file of a session and judges it against the delivered diff and the records.
import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { ToolError } from "../lib/tool-error.ts";
import { deliveredDiff } from "./delivered-diff.ts";
import type { DeliveredFile } from "./delivered-diff.ts";
import { checkStory } from "./domain/story.ts";
import type { Story, StoryProblem } from "./domain/story.ts";
import { criterionStatuses, currentTree } from "./evidence.ts";
import type { CurrentTree } from "./evidence.ts";
import { diffPaths, gitPaths, headCommit, refCommit } from "./git.ts";
import type { GitDeps } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { preservedInspections } from "./inspection-sync.ts";
import {
  currentBase,
  integrationRecord,
  landedDelivery,
  openingFixes,
  workHistory,
} from "./integration-state.ts";
import { present } from "./narrow.ts";
import { checks, loadPlan } from "./plan-view.ts";
import type { Check } from "./plan-view.ts";
import { proofView } from "./proof-view.ts";
import { binding } from "./records.ts";
import type { Fold } from "./records.ts";

/** The name that the story, the walkthrough page and the delivery gate share. */
export const planStem = (planPath: string, title: string | null) =>
  path.basename(planPath).replace(/\.plan\.md$/iu, "") ||
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- empty stems and titles fall through to the walkthrough default.
  title ||
  "walkthrough";

interface StoryState {
  path: string;
  state: "valid" | "missing" | "invalid";
  story?: Story;
  problems: StoryProblem[];
  files: DeliveredFile[];
  /** The listed paths that a commit outside this work also changed. */
  shared: string[];
  /** Every commit of the work, oldest first. */
  commits: string[];
  /** The task, claim, issue and concern IDs of the run, which the page never shows. */
  ids: string[];
}

type Context = Pick<HandlerContext, "session" | "manifest" | "deps">;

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

/** The newest content of the work and its criteria: the delivered source once a delivery landed, else the checkout; without either, no content. */
export const workState = async (
  ctx: Context,
  fold: Fold,
  checkout: string | null,
  planChecks: readonly Check[]
) => {
  const content = await contentOf(ctx, fold, checkout);
  const trees = content?.trees ?? null;

  const preserved =
    content &&
    (await preservedInspections(
      ctx.deps,
      content.cwd,
      fold,
      planChecks,
      content.trees
    ));

  return {
    content,
    criteria: criterionStatuses(
      fold,
      planChecks,
      trees,
      preserved ?? undefined
    ),
  };
};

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

/** The paths that the integration's deliveries, fixes and open work changed. A delivery alone can miss a fix, because its span is empty when the caller already held the content. */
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

/** The diff of the whole work, from the commit before its first delivery to its newest content. */
const workDiff = async (
  { deps, manifest, session }: Context,
  fold: Fold,
  content: WorkContent,
  history: ReturnType<typeof workHistory>,
  generated: readonly string[]
) => {
  const { base, landings, ownCommits } = history;
  const { cwd, head } = content;

  const range = {
    root: manifest.repositoryRoot,
    session,
    cwd,
    from: base,
    to: head,
    generated,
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

// SECTION: story

const readSource = (file: string) => {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch (error) {
    if (nodeErrorCode(error) !== "ENOENT") {
      throw error;
    }

    return null;
  }
};

/** Without content there is no diff and no tree, so a story counts by its form. */
export const storyState = async (
  ctx: Context,
  fold: Fold,
  checkout: string | null
): Promise<StoryState> => {
  const plan = loadPlan(fold, ctx.manifest);
  const planPath = present(binding(fold)?.plan, "the bound plan path");

  const file = path.join(
    ctx.session,
    `${planStem(planPath, plan.title)}.story.json`
  );

  const integration = proofView(fold, "integration");
  const proofs = [integration, proofView(fold, "other")];

  const ids = [
    ...plan.tasks.map((task) => task.id),
    ...proofs.flatMap((proof) => [
      ...(proof?.rows ?? []).flatMap(({ id, issue }) =>
        issue === undefined ? [id] : [id, issue]
      ),
      ...(proof?.concerns ?? []).map((concern) => concern.id),
    ]),
  ];

  const { content, criteria } = await workState(
    ctx,
    fold,
    checkout,
    checks(plan)
  );

  // Without an integration there is no commit to start from.
  const history = integrationRecord(fold) ? workHistory(fold) : undefined;

  const work =
    content && history
      ? await workDiff(
          ctx,
          fold,
          content,
          history,
          plan.changes
            .filter((change) => change.action === "GENERATED")
            .map((change) => change.path)
        )
      : { files: [], shared: [], commits: history?.commits ?? [] };

  const source = readSource(file);

  if (source === null) {
    return { path: file, state: "missing", problems: [], ids, ...work };
  }

  const checked = checkStory(source, {
    files: content ? work.files : null,
    claims: integration?.rows ?? [],
    criteria: content
      ? criteria.map((row) => ({
          ...row,
          title:
            plan.criteria.find((criterion) => criterion.id === row.criterion)
              ?.title ?? row.criterion,
        }))
      : [],
    ids,
    followUps: history?.followUps ?? 0,
  });

  return "story" in checked
    ? {
        path: file,
        state: "valid",
        story: checked.story,
        problems: [],
        ids,
        ...work,
      }
    : {
        path: file,
        state: "invalid",
        problems: checked.problems,
        ids,
        ...work,
      };
};
