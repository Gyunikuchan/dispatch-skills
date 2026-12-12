import os from "node:os";

import { nodeProbeSpawn } from "../../skills/dispatch/scripts/platforms/probe.ts";
import { defineProbeSpawnContract } from "../helpers/probe-spawn-contract.ts";
import type {
  ProbeProgram,
  ProbeSubject,
} from "../helpers/probe-spawn-contract.ts";

/** The Node program for `program`: streams are written, then it ends by itself or hangs. */
const probeScript = (program: ProbeProgram) => `
process.stdout.write(${JSON.stringify(program.stdout ?? "")});
process.stderr.write(${JSON.stringify(program.stderr ?? "")} + "y".repeat(${String(program.stderrFill ?? 0)}));
${program.hang === true ? "setInterval(() => {}, 1000);" : `process.exitCode = ${String(program.exit ?? 0)};`}
`;

const subject: ProbeSubject = {
  open: (program) => ({
    spawn: nodeProbeSpawn,
    binary:
      program.missing === true
        ? "dispatch-contract-missing-binary"
        : process.execPath,
    args: ["-e", probeScript(program)],
  }),
};

// NOTE: a killed child's directory handle outlives it on Windows, so the probe runs in a directory no test removes.
defineProbeSpawnContract(subject, () => os.tmpdir());
