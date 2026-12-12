import { cappedStream } from "../../../../skills/dispatch/scripts/platforms/probe.ts";
import type { ProbeSpawnPort } from "../../../../skills/dispatch/scripts/platforms/probe.ts";
import type { ProbeProgram } from "../../../helpers/probe-spawn-contract.ts";

const STREAM_BYTES = 64 * 1024;

/** A `ProbeSpawnPort` that plays `program` at once; the probe contract holds it to the real port's outputs. */
export const scriptedProbeSpawn =
  (program: ProbeProgram): ProbeSpawnPort =>
  async (_binary, _args, { stdoutCapBytes }) => {
    await Promise.resolve();

    if (program.missing === true) {
      return { exit: null, stdout: "", stderr: "", errorCode: "ENOENT" };
    }

    if (program.hang === true) {
      return { exit: null, stdout: "", stderr: "", timedOut: true };
    }

    const stdout = cappedStream(stdoutCapBytes);
    const stderr = cappedStream(STREAM_BYTES);

    stdout.append(Buffer.from(program.stdout ?? ""));
    stderr.append(
      Buffer.from(
        `${program.stderr ?? ""}${"y".repeat(program.stderrFill ?? 0)}`
      )
    );

    return {
      exit: program.exit ?? 0,
      stdout: stdout.text(),
      stderr: stderr.text(),
      stdoutTruncated: stdout.truncated(),
    };
  };
