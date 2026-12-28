import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { callTool } from "../../helpers/session-call.ts";
import { landed } from "./helpers/delivery-world.ts";
import type { World } from "./helpers/delivery-world.ts";
import { skipLowApproval } from "./helpers/session.ts";

/** A second candidate of T1 waits while the integration checkout stays in place. */
const withCandidate = async () => {
  const { w } = await landed({ bound: true });

  skipLowApproval(w.f);

  const candidate = await w.finish(await w.launch(), "second\n");

  return { w, candidate };
};

const startReopening = async (w: World, source: string) => {
  await w.add("integrate", {
    phase: "move-started",
    action: "reopen",
    from: source,
    to: source,
    end: {
      phase: "reopened",
      from: w.base,
      to: source,
      head: source,
      merge: source,
      included: [],
    },
  });
};

const refuses = async (w: World, reason: string, ...args: string[]) => {
  const head = await w.git(w.integration, "rev-parse", "HEAD");
  const records = foldLedger(w.session).records.length;
  const { exit, output } = await callTool(w.f, ["worktree", ...args]);

  assert.equal(output.reason, reason, JSON.stringify(output));
  assert.equal(exit, 4);
  assert.equal(await w.git(w.integration, "rev-parse", "HEAD"), head);
  assert.equal(foldLedger(w.session).records.length, records);
};

const hold = async (w: World, state: "landed" | "half reopened") => {
  const source = await w.deliver();

  if (state === "half reopened") {
    await startReopening(w, source);
  }
};

for (const [state, reason] of [
  ["landed", "reopen-required"],
  ["half reopened", "move-pending"],
] as const) {
  describe(`a ${state} delivery whose checkout still exists`, () => {
    it("launches no writer", async () => {
      const { w } = await landed({ bound: true });

      skipLowApproval(w.f);
      await hold(w, state);
      await refuses(w, reason, "create", "T1");
    });

    it("takes no candidate", async () => {
      const { w } = await withCandidate();

      await hold(w, state);
      await refuses(w, reason, "land", "T1", "--no-check", "--ack-stale", "ok");
    });

    it("continues no pick", async () => {
      const { w, candidate } = await withCandidate();

      await w.add("integrate", { phase: "started", task: "T1", candidate });
      await hold(w, state);
      await refuses(w, reason, "continue", "T1");
    });

    it("takes no commit", async () => {
      const { w } = await landed({ bound: true });

      await hold(w, state);
      await refuses(w, reason, "commit", "--reason", "late");
    });
  });
}
