import path from "node:path";

import type { SlotRequest } from "../../skills/dispatch/scripts/toolkit/handler.ts";

/** A complete launch request of one slot; the fields a test does not set are inert placeholders. */
export const slotRequest = (
  directory: string,
  slot: string,
  overrides: Partial<SlotRequest> = {}
): SlotRequest => ({
  promptPath: "",
  model: null,
  effort: null,
  sandbox: false,
  resume: null,
  cwd: "",
  timeoutMs: 0,
  logPath: path.join(directory, "logs", `${slot}.log`),
  briefPath: "",
  directory,
  slot,
  ...overrides,
});
