import type { FanoutState } from "./store.ts";

/**
 * Who holds the one reserve of a generation, saved in `fanout.json`.
 * Check and claim run with no await between them, so of two voices that fail together only one takes it.
 */
export const reserveHold = (state: {
  read: () => Readonly<FanoutState>;
  patch: (change: Pick<FanoutState, "reserve">) => void;
}) => {
  const claimedBy = (slot: string) => {
    const { reserve } = state.read();

    return reserve?.owner === slot && reserve.state === "claimed";
  };

  return {
    /** The owner of an open claim takes it again, so a crash between claim and answer loses nothing. */
    claim: (slot: string) => {
      if (state.read().reserve === undefined) {
        state.patch({ reserve: { owner: slot, state: "claimed" } });
      }

      return claimedBy(slot);
    },
    consume: (slot: string) => {
      state.patch({ reserve: { owner: slot, state: "consumed" } });
    },
    release: (slot: string) => {
      if (claimedBy(slot)) {
        state.patch({ reserve: undefined });
      }
    },
  };
};
