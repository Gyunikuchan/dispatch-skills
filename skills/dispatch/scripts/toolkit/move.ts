// A move of a branch in steps: the `move-started` row, the Git move, then the end row that the start row holds. A rerun of the action resumes it.
import type { RefusalReason } from "../lib/tool-error.ts";
import { pendingMove } from "./integration-state.ts";
import type { IntegrateRow } from "./integration-state.ts";
import type { LedgerTransaction } from "./ledger-append.ts";
import { refuse } from "./output.ts";
import { refuseHeld } from "./pending-guards.ts";

type Move = IntegrateRow<"move-started">["data"];

export type MoveAction = Move["action"];

type MoveOf<A extends MoveAction> = Extract<Move, { action: A }>;

const isMoveOf = <A extends MoveAction>(
  move: Move,
  action: A
): move is MoveOf<A> => move.action === action;

const cancelMove = async (tx: LedgerTransaction, action: MoveAction) => {
  await tx.event("integrate", { phase: "move-cancelled", action });
};

/** For a move that Git refused: a pending move would block every other action. */
export const refuseMove = async (
  tx: LedgerTransaction,
  action: MoveAction,
  reason: RefusalReason,
  message: string
): Promise<never> => {
  await cancelMove(tx, action);

  return refuse(reason, message);
};

/** The move of `action` whose branch already `reached` its target, which owes only its end row; a move that stopped before that is cancelled, so its action starts afresh. */
export const resumeMove = async <A extends MoveAction>(
  tx: LedgerTransaction,
  action: A,
  reached: (target: string) => Promise<boolean>
): Promise<MoveOf<A> | null> => {
  refuseHeld(
    tx.fold,
    (hold) => hold.state === "move" && hold.action !== action
  );

  const move = pendingMove(tx.fold)?.data;

  if (!move || !isMoveOf(move, action)) {
    return null;
  }

  if (await reached(move.to)) {
    return move;
  }

  await cancelMove(tx, action);

  return null;
};
