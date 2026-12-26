import type { HostStage } from "./stages.ts";

/** The host stage of each action: `review` takes the stage of its review kind, and null marks an action that is not captured, because it reads what the captures hold. A `report render` capture only dates the walkthrough work and names its agents, so no count of toolkit calls holds it. */
export const CALL_STAGES = {
  "delegate run": "delegate",
  "review run": "review",
  "report render": "walkthrough",
  "report complete": null,
  "brief render": "implementation",
  "brief explorer": "implementation",
  "brief fix-review-lite": "implementation",
  "brief orchestrator": "implementation",
  "worktree continue": "implementation",
  "worktree commit": "implementation",
  "worktree abort": "implementation",
  "worktree deliver": "implementation",
  "worktree reopen": "implementation",
  "worktree drop": "implementation",
  "worktree squash": "implementation",
  "worktree close": "implementation",
  "worktree cleanup": "implementation",
  "worktree create": "implementation",
  "worktree land": "implementation",
  "worktree abandon": "implementation",
  "check run": "implementation",
  "brief verifier": "verification",
  "ledger append": "implementation",
  "ledger query": "implementation",
  "doctor run": "implementation",
  "status show": "implementation",
  "lint run": "implementation",
  "diagnostics render": null,
} as const satisfies Readonly<Record<string, HostStage | "review" | null>>;

export type ToolAction = keyof typeof CALL_STAGES;

export const isToolAction = (name: string): name is ToolAction =>
  Object.hasOwn(CALL_STAGES, name);
