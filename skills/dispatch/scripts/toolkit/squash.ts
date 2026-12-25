// Replaces the commits of a delivered work by one commit of the same content, on the user's request.
import { withDeliveryLock } from "./deliver.ts";
import {
  git,
  gitOk,
  gitRaw,
  headState,
  isAncestor,
  readOnlyEnv,
  refCommit,
  treeOf,
} from "./git.ts";
import type { CliDeps, HandlerContext } from "./handler.ts";
import { readTextPayload } from "./input.ts";
import {
  integrationClosed,
  integrationRecord,
  landedDelivery,
  openFollowUp,
  pendingMove,
  workHistory,
} from "./integration-state.ts";
import type { IntegrateRow } from "./integration-state.ts";
import { refuseMovePending } from "./integration.ts";
import { withPostFold } from "./ledger-append.ts";
import type { LedgerTransaction } from "./ledger-append.ts";
import { present } from "./narrow.ts";
import { capSummary, refuse, result } from "./output.ts";
import { allRows, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { squashedRef } from "./refs.ts";

type Squashed = IntegrateRow<"squashed">["data"];

/** Where the caller is; null when it is on the recorded branch. */
export const offBranch = (
  caller: { branch: string | null },
  recorded: string
) =>
  caller.branch === recorded
    ? null
    : `Caller is ${caller.branch === null ? "detached" : `on ${caller.branch}`}`;

// SECTION: the check

/** The reason that the records alone give against a squash. */
const recordedBlock = (fold: Fold) => {
  if (integrationClosed(fold)) {
    return "This session is closed, so its commits stay as they are";
  }

  if (openFollowUp(fold)) {
    return "A follow-up is open; land it with worktree deliver, or drop it when the user says so, then squash";
  }

  if (!landedDelivery(fold)) {
    return "No delivery has landed, so there is no commit to squash";
  }

  if (pendingMove(fold)) {
    return "An interrupted worktree action must finish first";
  }

  const { landings, commits } = workHistory(fold);

  // Only a no-op lands at the commit it started from.
  const unknown = landings.find(({ from, commit }) => commit === from)?.commit;

  if (unknown !== undefined) {
    return `A delivery changed nothing and landed at commit ${unknown}, and no record proves who made that commit`;
  }

  return commits.length < 2
    ? "The work has only one commit, so there is nothing to squash"
    : undefined;
};

const blocked = (
  reason: string,
  code: "caller-moved" | "invalid-input" = "invalid-input"
) => ({ possible: false, code, reason }) as const;

/** Whether one commit can replace the commits of the work, which then come oldest first. */
export const squashState = async (deps: CliDeps, root: string, fold: Fold) => {
  const block = recordedBlock(fold);

  if (block !== undefined) {
    return blocked(block);
  }

  const { branch } = present(integrationRecord(fold), "the integration record")
    .data.dest;

  const caller = await headState(deps, root);
  const off = offBranch(caller, branch);

  if (off !== null) {
    return blocked(
      `${off}; the commits of this work are on branch ${branch}; ask the user to run git switch ${branch}, then rerun worktree squash`,
      "caller-moved"
    );
  }

  const own = new Set(workHistory(fold).commits);

  const read = async (...args: string[]) =>
    await gitOk(deps, root, args, readOnlyEnv());

  const count = String(own.size);
  const listed = await read("rev-list", "--parents", "-n", count, caller.head);

  const newest = listed.split(/\r?\n/u).map((line) => {
    const [commit = "", ...parents] = line.split(" ");

    return { commit, parents };
  });

  // As many commits as the work has, each its own and with one parent, are exactly the work in one line.
  const other = newest.find(
    ({ commit, parents }) => !own.has(commit) || parents.length !== 1
  );

  if (other) {
    return blocked(
      `The newest ${own.size} commits of branch ${branch} are not the ${own.size} commits of this work: ${other.commit} is among them; the commits stay separate`,
      "caller-moved"
    );
  }

  const first = present(newest.at(-1), "the first commit of the work");

  const remote = await read(
    "for-each-ref",
    "--count=1",
    "--format=%(refname)",
    "--contains",
    first.commit,
    "refs/remotes"
  );

  if (remote !== "") {
    return blocked(
      `${remote} already holds commit ${first.commit} of this work, and a squash would rewrite shared history`
    );
  }

  return {
    possible: true,
    commits: newest.map(({ commit }) => commit).toReversed(),
    base: present(first.parents[0], "the parent of the first commit"),
    head: caller.head,
  } as const;
};

// SECTION: the squash

/** One commit on `base` with the content of `head`; it is on no branch yet. */
const makeCommit = async (
  deps: CliDeps,
  root: string,
  { base, head }: { base: string; head: string },
  message: string
) => {
  // `commit-tree` ignores this setting, and it stores the message as it comes, while `git commit` obeys the one and tidies the other.
  const signs = await gitOk(deps, root, [
    "config",
    "--bool",
    "--default=false",
    "--get",
    "commit.gpgsign",
  ]);

  const made = await git(
    deps,
    root,
    [
      "commit-tree",
      ...(signs === "true" ? ["-S"] : []),
      await treeOf(deps, root, head),
      "-p",
      base,
      "-F",
      "-",
    ],
    undefined,
    await gitRaw(deps, root, ["stripspace"], undefined, message)
  );

  if (made.exit) {
    refuse(
      "commit-failed",
      `Git could not make the squashed commit, and the branch is unchanged: ${capSummary(made.stderr || made.stdout)}`
    );
  }

  return made.stdout.trim();
};

const startSquash = async (
  { deps, manifest }: HandlerContext,
  tx: LedgerTransaction,
  { path: root, branch }: IntegrateRow<"opened">["data"]["dest"],
  message: string
): Promise<Squashed> => {
  const state = await squashState(deps, root, tx.fold);

  if (!state.possible) {
    return refuse(state.code, state.reason);
  }

  const { commits: replaced, head } = state;

  // Every squash that ever finished counts, so no ref of an earlier one is overwritten.
  const n =
    rowsOf({ records: allRows(tx.fold) }, "integrate", "squashed").length + 1;

  const ref = squashedRef(manifest.safeSessionId, n);

  await gitOk(deps, root, ["update-ref", ref, head]);
  await deps.hook?.("squash:after-ref");

  const commit = await makeCommit(deps, root, state, message);
  const end = { phase: "squashed" as const, commit, replaced, ref };

  await tx.event("integrate", {
    phase: "move-started",
    action: "squash",
    from: head,
    to: commit,
    end,
  });
  await deps.hook?.("squash:after-start");

  const moved = await git(deps, root, [
    "update-ref",
    "-m",
    `dispatch: squash ${replaced.length} commits`,
    `refs/heads/${branch}`,
    commit,
    head,
  ]);

  if (moved.exit) {
    await tx.event("integrate", { phase: "move-cancelled", action: "squash" });
    refuse(
      "caller-moved",
      `Git did not move branch ${branch} from ${head}: ${capSummary(moved.stderr || moved.stdout)}; rerun worktree squash`
    );
  }

  await deps.hook?.("squash:after-move");

  return end;
};

/** The end row of a squash that already moved the branch; one that stopped before that is cancelled, so the squash starts afresh. */
const movedSquash = async (
  deps: CliDeps,
  tx: LedgerTransaction,
  { path: root, branch }: IntegrateRow<"opened">["data"]["dest"]
) => {
  refuseMovePending(tx.fold, "squash");

  const move = pendingMove(tx.fold);

  if (move?.data.end.phase !== "squashed") {
    return null;
  }

  // The recorded branch and not HEAD: the user can have switched away or committed on top since.
  const at = await refCommit(deps, root, `refs/heads/${branch}`);

  if (at !== undefined && (await isAncestor(deps, root, move.data.to, at))) {
    return move.data.end;
  }

  await tx.event("integrate", { phase: "move-cancelled", action: "squash" });

  return null;
};

export const squash = async (ctx: HandlerContext) => {
  const { deps } = ctx;

  const message = readTextPayload(ctx, {
    fileFlag: "commit",
    inlineFlag: "message",
    label: "commit message",
  });

  return await withPostFold(ctx.session, deps, async (tx) => {
    const { dest } = (integrationRecord(tx.fold) ?? refuse("no-integration"))
      .data;

    return await withDeliveryLock(deps, dest.path, async () => {
      const end =
        (await movedSquash(deps, tx, dest)) ??
        (await startSquash(ctx, tx, dest, message));

      await tx.event("integrate", end);

      const { commit, replaced, ref } = end;

      return result({ commit, replaced, ref });
    });
  });
};
