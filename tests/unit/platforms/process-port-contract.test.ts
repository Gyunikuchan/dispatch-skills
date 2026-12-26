import { defineProcessContract } from "../../helpers/process-port-contract.ts";
import type { ProcessSubject } from "../../helpers/process-port-contract.ts";
import { scriptedProcess } from "./helpers/scripted-process.ts";

const logs = new Map<string, string>();

const subject: ProcessSubject = {
  open: (program) => ({
    port: scriptedProcess(program, logs),
    launch: { argv: ["scripted"], env: {}, cwd: "/work" },
    readLog: (logPath) => logs.get(logPath) ?? "",
    files: () => [...logs.keys()],
  }),
};

defineProcessContract(subject, () => "/work");
