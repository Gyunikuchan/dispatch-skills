import fs from "node:fs";
import path from "node:path";

import { isRecord } from "../lib/json.ts";
import { statePath } from "../lib/session-paths.ts";
import { syncCaller } from "./caller-sync.ts";
import { boundRejections } from "./confirmations.ts";
import { deliveryGates } from "./delivery-gates.ts";
import {
  git,
  gitCommonDir,
  headBranch,
  readOnlyEnv,
  withTempIndex,
  gitOk,
  gitRaw,
  gitPaths,
  isAncestor,
  splitPaths,
  changedPaths,
} from "./git.ts";
import type { HandlerContext, CliDeps } from "./handler.ts";
import { readRequiredReason, readTextPayload } from "./input.ts";
import {
  currentBase,
  integrationRecord,
  landedDelivery,
  pendingIntegration,
  pendingSync,
  unlandedWrite,
} from "./integration-state.ts";
import { withPostFold } from "./ledger.ts";
import type { LedgerTransaction } from "./ledger.ts";
import { withLockFile } from "./lock.ts";
import { present, textValue } from "./narrow.ts";
import { ToolError, capSummary, result, refuse } from "./output.ts";
import type { LedgerRecord } from "./records.ts";
import { deliveredSourceRef } from "./writers.ts";

/** How long `worktree deliver` waits for the repository delivery lock. */
export const DELIVER_LOCK_WAIT_MS = 10_000;

const overlaps = (p: string, q: string) =>
  p === q || p.startsWith(`${q}/`) || q.startsWith(`${p}/`);

interface Destination {
  path: string;
  branch: string;
}

const isDestination = (value: unknown): value is Destination =>
  isRecord(value) &&
  typeof value["path"] === "string" &&
  typeof value["branch"] === "string";

const destinationOf = (value: unknown) => {
  if (!isDestination(value)) {
    throw new TypeError("Missing the delivery destination");
  }

  return value;
};

const settledValue = <T>(row: PromiseSettledResult<T>) => {
  if (row.status === "rejected") {
    throw row.reason;
  }

  return row.value;
};

const blockedRecovery = (message: string): never =>
  refuse(
    "recovery-blocked",
    `${
      message
    }; preserve session refs and worktrees, inspect recovery evidence or start a new run`
  );

// Paths of `subset` whose working-tree state equals `tree`, judged by Git through a session-owned temporary index.
const pathsEqualTo = async (
  deps: CliDeps,
  session: string,
  destPath: string,
  tree: string,
  subset: string[]
) => {
  if (!subset.length) {
    return new Set();
  }

  return await withTempIndex(
    statePath(session, "deliver-check-index"),
    async (env) => {
      await gitRaw(deps, destPath, ["read-tree", tree], readOnlyEnv(env));
      await gitRaw(
        deps,
        destPath,
        ["update-index", "-q", "--refresh"],
        readOnlyEnv(env)
      );

      const differing = new Set(
        await gitPaths(
          deps,
          destPath,
          ["diff-files", "--name-only", "-z"],
          readOnlyEnv(env)
        )
      );

      const others = await gitPaths(
        deps,
        destPath,
        ["ls-files", "--others", "-z"],
        readOnlyEnv(env)
      );

      return new Set(
        subset.filter(
          (p) =>
            !differing.has(p) &&
            !others.some((o) => o === p || o.startsWith(`${p}/`))
        )
      );
    }
  );
};

interface DeliveredEntry {
  path: string;
  modes: [string, string];
  sourceOid: string;
}

// Recursive raw diff: every changed path is a leaf entry (blob, symlink or gitlink) or absent.
const entriesBetween = async (
  deps: CliDeps,
  root: string,
  from: string,
  target: string
) => {
  const tokens = splitPaths(
    await gitRaw(
      deps,
      root,
      [
        "diff",
        "--raw",
        "-z",
        "--no-renames",
        "--no-abbrev",
        from,
        target,
        "--",
      ],
      readOnlyEnv()
    )
  );

  const rows: DeliveredEntry[] = [];

  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [oldMode, newMode, , sourceOid] = present(
      tokens[i],
      "raw diff metadata"
    )
      .slice(1)
      .split(" ");

    rows.push({
      path: present(tokens[i + 1], "raw diff path"),
      modes: [
        present(oldMode, "raw diff old mode"),
        present(newMode, "raw diff new mode"),
      ],
      sourceOid: present(sourceOid, "raw diff object id"),
    });
  }

  return rows;
};

// The one lock of every Dispatch session that delivers into this repository.
const deliveryLock = async (deps: CliDeps, root: string) =>
  path.join(await gitCommonDir(deps, root), "dispatch-deliver.lock");

// One delivery call: caller check, gates, then write and commit under the repository delivery lock. A rerun continues from the ledger records.
// oxlint-disable-next-line eslint/complexity -- delivery branches per recorded landing, gate, stale write, and commit outcome.
const deliverOnce = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  message: string
) => {
  const { deps } = ctx;
  const active = pendingIntegration(tx.fold);

  if (active) {
    refuse("integration-pending", textValue(active.data["task"]));
  }

  const opened = integrationRecord(tx.fold);

  if (!opened) {
    refuse("no-integration");
  }

  const cwd = path.resolve(ctx.session, textValue(opened.data["path"]));
  const dest = destinationOf(opened.data["dest"]);

  const read = async (root: string, args: string[]) =>
    await gitOk(deps, root, args, readOnlyEnv());

  const rawOut = async (
    root: string,
    args: string[],
    env?: NodeJS.ProcessEnv,
    stdin?: string
  ) => await gitRaw(deps, root, args, readOnlyEnv(env), stdin);

  const names = async (root: string, args: string[], env?: NodeJS.ProcessEnv) =>
    await gitPaths(deps, root, args, readOnlyEnv(env));

  const from = currentBase(tx.fold);
  const ref = deliveredSourceRef(ctx.manifest.safeSessionId);

  // Cleanup may have removed the integration worktree after a landed delivery; the retry then relies on recorded identities.
  const source = fs.existsSync(cwd)
    ? await read(cwd, ["rev-parse", "HEAD"])
    : undefined;

  // SECTION: recorded landing
  const landed = landedDelivery(tx.fold);

  if (landed) {
    const recorded = textValue(landed.record.data["source"]);

    if (source !== undefined && recorded !== source) {
      blockedRecovery("Integration source changed after completed delivery");
    }

    const landedFrom = textValue(landed.record.data["from"]);
    const differing: unknown = landed.committed?.data["differing"];

    const landedEntries = await entriesBetween(
      deps,
      dest.path,
      landedFrom,
      recorded
    );

    return result({
      commit: landed.commit,
      source: recorded,
      from: landedFrom,
      dest,
      ref,
      paths: landedEntries.map((e) => e.path),
      committed: false,
      ...(landed.record.data["noop"] === true && { noop: true }),
      ...(Boolean(differing) && { differing }),
    });
  }

  if (source === undefined) {
    refuse(
      "no-integration",
      "Integration worktree is missing and no completed delivery is recorded"
    );
  }

  // SECTION: caller classification
  // The caller HEAD to sync into integration; undefined when the caller is at the current base.
  const classify = async () => {
    const [branch, head] = await Promise.all([
      headBranch(deps, dest.path, readOnlyEnv()),
      read(dest.path, ["rev-parse", "HEAD"]),
    ]);

    // A pending sync completes against its recorded target, so only the branch is judged then.
    const pending = pendingSync(tx.fold);

    const offBranch = branch !== dest.branch;

    if (
      offBranch ||
      (!pending &&
        head !== from &&
        !(await isAncestor(deps, dest.path, from, head)))
    ) {
      // Switching back is safe to name only when the branch moved; unrelated history needs a user decision.
      refuse(
        "caller-moved",
        `Caller is ${
          branch === null ? "detached" : `on ${branch}`
        } at ${head}; delivery needs branch ${dest.branch} at or after ${from}; ${
          offBranch
            ? `ask the user to run git switch ${dest.branch}, then rerun worktree deliver`
            : "ask the user how to continue"
        }`
      );
    }

    if (pending) {
      return textValue(pending.data["to"]);
    }

    return head === from ? undefined : head;
  };

  const syncInto = async (to: string) =>
    await syncCaller(deps, tx, { cwd, from, to });

  const movedTo = await classify();

  if (movedTo !== undefined) {
    return await syncInto(movedTo);
  }

  // SECTION: gates
  const write = unlandedWrite(tx.fold);

  // A rerun of the same write recovers under existing rules and skips the gates that its first call passed.
  const resuming =
    write?.data["source"] === source && write.data["from"] === from;

  if (
    boundRejections(ctx, tx.fold).some((state) => state.state !== "confirmed")
  ) {
    refuse("review-confirmation-required");
  }

  const checkSource = async () => {
    const [head, dirty, cached] = await Promise.allSettled([
      read(cwd, ["rev-parse", "HEAD"]),
      changedPaths(deps, cwd, "HEAD"),
      names(cwd, [
        "diff",
        "--cached",
        "--name-only",
        "--no-renames",
        "-z",
        "HEAD",
        "--",
      ]),
    ]);

    if (settledValue(head) !== source) {
      blockedRecovery("Integration source changed during delivery");
    }

    if (settledValue(dirty).length || settledValue(cached).length) {
      refuse("integration-dirty");
    }
  };

  await checkSource();

  if (!resuming) {
    await deliveryGates(ctx, tx, cwd, opened.seq);
  }

  const retained = await git(
    deps,
    cwd,
    ["rev-parse", "--verify", "--quiet", ref],
    readOnlyEnv()
  );

  const retainedAt = retained.exit === 0 ? retained.stdout.trim() : undefined;

  // The ref follows the source to a descendant; any other move would drop the preserved copy.
  if (
    retainedAt !== undefined &&
    retainedAt !== source &&
    !(await isAncestor(deps, cwd, retainedAt, source))
  ) {
    blockedRecovery(
      "Delivered-source ref points to a commit that the integration source does not descend from"
    );
  }

  const zero = "0".repeat(source.length);

  // SECTION: lock, caller guard, withdraw, write and commit
  const landing = await withLockFile(
    await deliveryLock(deps, dest.path),
    "worktree deliver",
    deps,
    DELIVER_LOCK_WAIT_MS,
    // oxlint-disable-next-line eslint/complexity -- the locked steps branch per stale write, staged state, apply and commit outcome.
    async () => {
      if ((await classify()) !== undefined) {
        return null;
      }

      const entries = await entriesBetween(deps, cwd, from, source);
      const paths = entries.map((e) => e.path);

      // An unlanded write of another source or base: its own paths return to the caller HEAD before this one is written.
      const describeStale = async (record: LedgerRecord) => {
        const staleFrom = textValue(record.data["from"]);
        const staleSource = textValue(record.data["source"]);

        const staleNames = await names(dest.path, [
          "diff",
          "--name-only",
          "--no-renames",
          "-z",
          staleFrom,
          staleSource,
          "--",
        ]);

        // Entries are relative to the caller HEAD, which is the tree that the withdraw restores.
        const staleEntries = await entriesBetween(
          deps,
          dest.path,
          from,
          staleSource
        );

        return {
          from: staleFrom,
          source: staleSource,
          names: staleNames,
          rows: staleEntries.filter((e) => staleNames.includes(e.path)),
        };
      };

      let pendingStale =
        write && !resuming ? await describeStale(write) : undefined;

      // SECTION: path state against a tree, judged by Git through a session-owned temporary index
      const equalTo = async (tree: string, subset: string[]) =>
        await pathsEqualTo(deps, ctx.session, dest.path, tree, subset);

      // SECTION: caller guard
      const named = (blocked: string[]): never =>
        refuse(
          "caller-dirty",
          `Caller paths overlap delivered paths: ${blocked.join(
            ", "
          )}; restore with git restore --source=${
            ref
          } -- <path>, or move or discard them`
        );

      const known = new Set(paths);

      const diffFlags = [
        "--cached",
        "--ita-visible-in-index",
        "--name-only",
        "--no-renames",
        "-z",
      ];

      // Staged paths that the delivered source does not already hold.
      const strayStaged = async () => {
        const staged = await names(dest.path, [
          "diff",
          ...diffFlags,
          "HEAD",
          "--",
        ]);

        if (!staged.length) {
          return [];
        }

        const stagedVsSource = new Set(
          await names(dest.path, ["diff", ...diffFlags, source, "--"])
        );

        return staged.filter((p) => !known.has(p) || stagedVsSource.has(p));
      };

      const checkCaller = async (resumed: boolean) => {
        const [sparse, stray] = await Promise.all([
          git(deps, dest.path, ["config", "--bool", "core.sparseCheckout"]),
          strayStaged(),
        ]);

        if (sparse.stdout.trim() === "true") {
          refuse("unsupported-sparse");
        }

        if (entries.some((e) => e.modes.includes("160000"))) {
          refuse("unsupported-entry");
        }

        if (stray.length) {
          refuse(
            "caller-dirty",
            `Staged changes overlap the delivery: ${stray.join(
              ", "
            )}; unstage or commit them first`
          );
        }

        const touched = [...paths, ...(pendingStale?.names ?? [])];

        const dirty = [
          ...new Set([
            ...(await names(dest.path, [
              "diff",
              "--name-only",
              "--no-renames",
              "-z",
              "HEAD",
              "--",
            ])),
            ...(await names(dest.path, [
              "ls-files",
              "--others",
              "--exclude-standard",
              "-z",
            ])),
            ...(await names(dest.path, [
              "ls-files",
              "--others",
              "--ignored",
              "--exclude-standard",
              "-z",
            ])),
          ]),
        ].filter((p) => touched.some((q) => overlaps(p, q)));

        if (!dirty.length) {
          return;
        }

        if (!resumed && !pendingStale) {
          named(dirty);
        }

        // Resuming: an earlier attempt may have written some delivered paths; only exact delivered paths still at `from`, `source` or the withdrawn source are ours.
        const exact = new Set(touched);

        if (dirty.some((p) => !exact.has(p))) {
          named(dirty.filter((p) => !exact.has(p)));
        }

        const ours = new Set([
          ...(await equalTo(from, dirty)),
          ...(await equalTo(source, dirty)),
          ...(pendingStale ? await equalTo(pendingStale.source, dirty) : []),
        ]);

        if (dirty.some((p) => !ours.has(p))) {
          named(dirty.filter((p) => !ours.has(p)));
        }
      };

      // SECTION: move paths through Git's two-tree merge so bytes, modes, symlinks, deletions and dir/file swaps are Git's own
      // `held` lists the paths that the caller already shows at their entry state; Git then sees them as unchanged.
      const moveTo = async (target: string, held: DeliveredEntry[]) => {
        await withTempIndex(
          statePath(ctx.session, "deliver-index"),
          async (env) => {
            await rawOut(dest.path, ["read-tree", from], env);
            let mergeBase = from;

            if (held.length) {
              const info = held.map((entry) =>
                entry.sourceOid === zero
                  ? `0 ${zero}\t${entry.path}\0`
                  : `${entry.modes[1]} ${entry.sourceOid}\t${entry.path}\0`
              );

              await rawOut(
                dest.path,
                ["update-index", "-z", "--index-info"],
                env,
                info.join("")
              );

              // Git checks directory/file conflicts against the merge base as well as the index.
              const tree = await rawOut(dest.path, ["write-tree"], env);

              mergeBase = tree.trim();
            }

            await rawOut(dest.path, ["update-index", "-q", "--refresh"], env);

            const merged = await git(
              deps,
              dest.path,
              ["read-tree", "-m", "-u", mergeBase, target],
              readOnlyEnv(env)
            );

            if (merged.exit) {
              if (
                /overwritten|not uptodate|untracked|Entry '/iu.test(
                  merged.stderr
                )
              ) {
                refuse("caller-dirty");
              }

              throw new ToolError(
                2,
                "fault",
                merged.stderr || merged.stdout || "Git read-tree failed"
              );
            }
          }
        );
      };

      // Paths a crashed attempt already wrote must enter the merge as `source`, or Git sees them as locally modified.
      const apply = async () => {
        if (!paths.length) {
          return;
        }

        const atSource = await equalTo(source, paths);

        await moveTo(
          source,
          entries.filter((entry) => atSource.has(entry.path))
        );
      };

      const withdraw = async () => {
        if (!pendingStale) {
          return;
        }

        const atStale = await equalTo(pendingStale.source, pendingStale.names);

        const restore = pendingStale.rows.filter((entry) =>
          atStale.has(entry.path)
        );

        if (restore.length) {
          await moveTo(from, restore);
        }

        const restored = await equalTo(from, pendingStale.names);

        if (restored.size !== pendingStale.names.length) {
          refuse("caller-dirty");
        }

        await tx.append({
          kind: "integrate",
          by: "tool",
          data: {
            phase: "withdrawn",
            dest,
            from: pendingStale.from,
            source: pendingStale.source,
          },
        });
        pendingStale = undefined;
      };

      const verifyApplied = async () => {
        const [branch, head, stray] = await Promise.all([
          headBranch(deps, dest.path, readOnlyEnv()),
          read(dest.path, ["rev-parse", "HEAD"]),
          strayStaged(),
        ]);

        if (branch !== dest.branch || head !== from || stray.length) {
          refuse("caller-dirty");
        }

        const callerTree = await equalTo(source, paths);

        if (callerTree.size !== paths.length) {
          refuse("caller-dirty");
        }
      };

      // SECTION: delivery sequence
      await checkCaller(resuming || pendingStale !== undefined);
      await withdraw();

      if (retainedAt === undefined) {
        await gitOk(deps, cwd, ["update-ref", ref, source, zero]);
      } else if (retainedAt !== source) {
        await gitOk(deps, cwd, ["update-ref", ref, source, retainedAt]);
      }

      await deps.hook?.("deliver:after-preserve");

      const data = { dest, from, source };

      if (!resuming) {
        await tx.append({
          kind: "integrate",
          by: "tool",
          data: { phase: "deliver-started", ...data },
        });
      }

      const noop = !entries.length;

      await deps.hook?.("deliver:after-started");
      await deps.hook?.("deliver:before-apply");
      await checkSource();
      await checkCaller(true);
      await apply();
      await deps.hook?.("deliver:after-apply");
      await checkSource();
      await verifyApplied();

      if (!(resuming && write?.data.phase === "delivered")) {
        await tx.append({
          kind: "integrate",
          by: "tool",
          data: { phase: "delivered", ...data, ...(noop && { noop: true }) },
        });
      }

      await deps.hook?.("deliver:after-delivered");

      if (noop) {
        return result({
          commit: from,
          ...data,
          ref,
          paths,
          committed: false,
          noop: true,
        });
      }

      // SECTION: commit; preconditions block, checks after the commit refuse or warn
      const state = async () => ({
        branch: (await headBranch(deps, dest.path, readOnlyEnv())) ?? "",
        head: await read(dest.path, ["rev-parse", "HEAD"]),
      });

      const indexTree = async () => {
        const out = await git(deps, dest.path, ["write-tree"]);

        if (out.exit) {
          refuse(
            "staged-changes",
            `Git cannot write the index tree: ${capSummary(
              out.stderr || out.stdout
            )}`
          );
        }

        return out.stdout.trim();
      };

      const stray = await strayStaged();

      if (stray.length) {
        refuse(
          "staged-changes",
          `Staged changes block the commit: ${stray.join(
            ", "
          )}; unstage or commit them first`
        );
      }

      const equal = await equalTo(source, paths);
      const changed = paths.filter((p) => !equal.has(p));

      if (changed.length) {
        refuse(
          "delivered-content-changed",
          `Caller content differs from the delivered source at: ${changed.join(
            ", "
          )}`
        );
      }

      const before = await indexTree();
      await deps.hook?.("deliver:before-commit");
      // NOTE: Git has no lock spanning read-tree and commit; the checks after the commit cover the remaining window.
      const now = await state();

      if (now.branch !== dest.branch || now.head !== from) {
        // A caller still on its branch at a descendant of the base needs only a rerun, which syncs it.
        const descends =
          now.branch === dest.branch &&
          (await isAncestor(deps, dest.path, from, now.head));

        refuse(
          "caller-moved",
          `Caller branch or HEAD changed before the commit; ${
            descends ? "rerun worktree deliver" : "ask the user how to continue"
          }`
        );
      }

      if ((await indexTree()) !== before) {
        refuse("staged-changes", "The index changed before the commit");
      }

      await gitOk(deps, dest.path, ["read-tree", source]);

      const made = await git(
        deps,
        dest.path,
        ["commit", "-q", "-F", "-"],
        undefined,
        message
      );

      if (made.exit) {
        await gitOk(deps, dest.path, ["read-tree", before]);
        refuse(
          "commit-failed",
          `git commit failed: ${capSummary(
            made.stderr || made.stdout
          )}; the prior index is restored`
        );
      }

      await deps.hook?.("deliver:after-commit");
      const after = await state();
      const commit = after.head;

      if (
        after.branch !== dest.branch ||
        !(await isAncestor(
          deps,
          dest.path,
          commit,
          `refs/heads/${dest.branch}`
        ))
      ) {
        refuse(
          "caller-moved",
          `Commit ${commit} is not on branch ${dest.branch}; a hook moved the caller`
        );
      }

      const lineage = await read(dest.path, [
        "rev-list",
        "--parents",
        "-n",
        "1",
        commit,
      ]);

      const parents = lineage.split(" ").slice(1);

      const treeChanged = await names(dest.path, [
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        source,
        commit,
        "--",
      ]);

      const mismatches = [
        ...(parents.length === 1 && parents[0] === from
          ? []
          : [`parents ${parents.join(", ")} instead of ${from}`]),
        ...(treeChanged.length
          ? [`tree differs from the source at ${treeChanged.join(", ")}`]
          : []),
      ];

      if (mismatches.length) {
        refuse(
          "commit-differs",
          `Commit ${commit} does not match the delivery: ${mismatches.join(
            "; "
          )}; it stays in the caller and is not recorded as landed; rerun worktree deliver to merge it into integration`
        );
      }

      const settled = await equalTo(source, paths);
      const differing = paths.filter((p) => !settled.has(p));

      await tx.append({
        kind: "integrate",
        by: "tool",
        data: {
          phase: "committed",
          commit,
          source,
          ...(differing.length && { differing }),
        },
      });

      return result({
        commit,
        ...data,
        ref,
        paths,
        committed: true,
        ...(differing.length && {
          differing,
          warning: `Delivered source differs from the caller at: ${differing.join(", ")}`,
        }),
      });
    }
  );

  // Another session moved the caller while this call waited for the lock.
  if (landing) {
    return landing;
  }

  return await syncInto(present(await classify(), "the caller commit to sync"));
};

export const deliver = async (ctx: HandlerContext) => {
  if (ctx.args.length) {
    throw new ToolError(1, "invalid-input", "deliver takes no task");
  }

  const message = readTextPayload(ctx, {
    fileFlag: "commit",
    inlineFlag: "message",
    label: "commit message",
  });

  return await withPostFold(
    ctx.session,
    "worktree deliver",
    ctx.deps,
    async (tx) => await deliverOnce(ctx, tx, message)
  );
};

export const close = async (ctx: HandlerContext) => {
  const why = readRequiredReason(ctx);

  if (ctx.args.length) {
    throw new ToolError(1, "invalid-input", "close takes no task");
  }

  return await withPostFold(
    ctx.session,
    "worktree close",
    ctx.deps,
    async (tx) => {
      await tx.append({
        kind: "integrate",
        by: "tool",
        data: { phase: "closed", reason: why },
      });

      return result({ closed: true, reason: why });
    }
  );
};
