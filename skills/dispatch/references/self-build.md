# Fixed-controller self-build

Use this procedure when Dispatch changes its own skill.

1. Run `session controller-capture --session-dir <session> --host <platform> [--ref <rev>]` once with the toolkit that started the session; the changed checkout is the candidate, and the capture is the frozen controller. It freezes the committed `skills/dispatch` tree of `--ref` (default `HEAD`) at `<session>/controller/<commit>/`, copies the active config only when Git ignores it, writes `<session>/controller/inventory-<commit>.json` and runs `doctor` on the copy. Record the returned `path` and `commit`. It refuses and removes every partial write for an unresolvable ref, a non-regular tree entry, a link or escaping path, an existing non-empty destination, an unreadable or invalid config, or a doctor or integrity failure. Preserve unrelated scratch and worktrees.
2. Run every Dispatch tool call through `<path>/scripts/dispatch.ts` while working against the candidate. Use the frozen controller's captured configuration for the full run. Keep active commands, prompts and evidence bound to that controller; never load candidate configuration or replace controller bytes during a run.
3. Verify the candidate separately with its own `npm test`, every plan check, and applicable `AGENTS.md` checks (`npm run maintain` for hash-tracked changes, and `npm run test:e2e` for toolkit, Git, or subprocess changes unless already run in the current workflow with no subsequent changes to those areas). Controller integrity proves identity, not candidate correctness. Retain failed checks and logs.
4. Recover with `status show` through the frozen controller. Inspect recorded effects, worktrees and retained handles before resuming; preserve uncertain results.
5. Use bounded manual repair only after a demonstrated controller defect prevents normal execution and recovery. Preserve the blocked run, verify the defect and obtain a bounded approved repair plan before editing. Keep scope, review and verification requirements.
6. After report completion, use `worktree cleanup` through the controller and inspect retained paths. Preserve session evidence and recovery work; account for every owned worktree.

The [toolkit contract](toolkit.md) owns action syntax. The [cleanup reference](worktree-cleanup.md) owns preservation and host lifecycle rules.
