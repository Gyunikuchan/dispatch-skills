import {
  landedDelivery,
  pendingIntegration,
  pendingMove,
  pendingSync,
} from "./integration-state.ts";
import type { IntegrateRow } from "./integration-state.ts";
import { refuse } from "./output.ts";
import type { Fold } from "./records.ts";

export const refuseIntegrationPending = (fold: Fold, task?: string) => {
  const active = pendingIntegration(fold)?.data.task;

  if (active !== undefined && active !== task) {
    refuse("integration-pending", active);
  }
};

export const refuseSyncPending = (fold: Fold) => {
  if (pendingSync(fold)) {
    refuse(
      "sync-pending",
      "A caller sync is pending in the integration worktree; run worktree deliver to complete it"
    );
  }
};

/** Another action would change the branch or the records under a move that stopped halfway; `own` is the action that finishes it. */
export const refuseMovePending = (
  fold: Fold,
  own?: IntegrateRow<"move-started">["data"]["action"]
) => {
  const action = pendingMove(fold)?.data.action;

  if (action !== undefined && action !== own) {
    refuse(
      "move-pending",
      `worktree ${action} stopped before it finished; rerun worktree ${action} first`
    );
  }
};

export const refuseLanded = (fold: Fold) => {
  if (landedDelivery(fold)) {
    refuse(
      "reopen-required",
      "The delivery has landed, so the integration takes no more work; run worktree reopen, then make the change in its checkout"
    );
  }
};
