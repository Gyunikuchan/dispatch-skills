import {
  landedDelivery,
  pendingIntegration,
  pendingMove,
  pendingSync,
} from "./integration-state.ts";
import type { IntegrateRow } from "./integration-state.ts";
import { refuse } from "./output.ts";
import type { Fold } from "./records.ts";

/** A state in which the integration waits for one action: `move` and `landed` stop every task, `sync` and `pick` stop a new commit. */
type Hold =
  | {
      state: "move";
      action: IntegrateRow<"move-started">["data"]["action"];
    }
  | { state: "landed" }
  | { state: "sync"; started: IntegrateRow<"sync-started"> }
  | { state: "pick"; task: string };

/** The first hold on the open integration. */
export const integrationHold = (fold: Fold): Hold | undefined => {
  const move = pendingMove(fold);

  if (move) {
    return { state: "move", action: move.data.action };
  }

  if (landedDelivery(fold)) {
    return { state: "landed" };
  }

  const started = pendingSync(fold);

  if (started) {
    return { state: "sync", started };
  }

  const pick = pendingIntegration(fold);

  return pick && { state: "pick", task: pick.data.task };
};

const refusalOf = (hold: Hold): Parameters<typeof refuse> => {
  if (hold.state === "move") {
    return [
      "move-pending",
      `worktree ${hold.action} stopped before it finished; rerun worktree ${hold.action} first`,
    ];
  }

  if (hold.state === "landed") {
    return [
      "reopen-required",
      "The delivery has landed, so the integration takes no more work; run worktree reopen, then make the change in its checkout",
    ];
  }

  return hold.state === "sync"
    ? [
        "sync-pending",
        "A caller sync is pending in the integration worktree; run worktree deliver to complete it",
      ]
    : ["integration-pending", hold.task];
};

/** `stops` picks the holds that matter to the caller; an action that ends a hold leaves its own out. */
export const refuseHeld = (
  fold: Fold,
  stops: (hold: Hold) => boolean = () => true
) => {
  const hold = integrationHold(fold);

  if (hold && stops(hold)) {
    refuse(...refusalOf(hold));
  }
};

/** No writer starts and no checkout returns on a branch that moves or that was delivered. */
export const stopsEveryTask = ({ state }: Hold) =>
  state === "move" || state === "landed";
