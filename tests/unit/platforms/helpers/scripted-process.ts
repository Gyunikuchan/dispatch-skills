import { stdoutLines } from "../../../../skills/dispatch/scripts/platforms/node-process.ts";
import type {
  ProcessPort,
  ProcessResult,
} from "../../../../skills/dispatch/scripts/platforms/types.ts";
import type { ProcessProgram } from "../../../helpers/process-port-contract.ts";

/** A `ProcessPort` that plays `program` at once and keeps the log in `logs`; the process contract holds it to the real port's observations. */
export const scriptedProcess = (
  program: ProcessProgram,
  logs: Map<string, string>
): ProcessPort => {
  let release: ((result: ProcessResult) => void) | undefined;

  const pending = async () =>
    // oxlint-disable-next-line promise/avoid-new -- the fake settles on a later signal call
    await new Promise<ProcessResult>((resolve) => {
      release = resolve;
    });

  return {
    start: (launch, io) => {
      if ((launch.argv[0] ?? "") === "") {
        throw new Error("nodeProcess.start: empty argv");
      }

      const base = {
        durationMs: 0,
        timedOut: false,
      };

      const log = (text: string) => {
        if (io.logPath !== undefined) {
          logs.set(io.logPath, text);
        }
      };

      log("");

      if (program.missing === true) {
        return {
          pid: -1,
          done: Promise.resolve({
            ...base,
            exit: null,
            stdout: "",
            stderrTail: "\nspawn ENOENT",
            truncated: false,
          }),
        };
      }

      const lines = io.onLine ? stdoutLines(io.onLine) : null;
      let stdout = "";
      let truncated = false;

      for (const { text } of program.out ?? []) {
        io.onActivity?.();
        lines?.write(Buffer.from(text));

        const room = io.capBytes - Buffer.byteLength(stdout);
        const piece = Buffer.from(text).subarray(0, Math.max(room, 0));

        truncated ||= piece.length < Buffer.byteLength(text);
        stdout += piece.toString("utf-8");
      }

      log(stdout);
      lines?.end();

      if (program.err !== undefined) {
        io.onActivity?.();
      }

      const settled = {
        ...base,
        stdout,
        stderrTail: program.err ?? "",
        truncated,
      };

      return {
        pid: 50,
        done:
          program.hang === true
            ? pending()
            : Promise.resolve({
                ...settled,
                exit: program.exit ?? 0,
              }),
      };
    },
    settleGroup: async () => await Promise.resolve(true),
    signal: () => {
      release?.({
        exit: null,
        stdout: "",
        stderrTail: "",
        durationMs: 0,
        timedOut: false,
        truncated: false,
      });
    },
  };
};
