import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";

import { nodeProcess } from "../../skills/dispatch/scripts/platforms/node-process.ts";
import { defineProcessContract } from "../helpers/process-port-contract.ts";
import type {
  ProcessProgram,
  ProcessSubject,
} from "../helpers/process-port-contract.ts";
import { removeReleasedTree } from "./helpers/released-tree.ts";

let root = "";
let parentCwd = "";
const startCwd = process.cwd();

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "process-contract-"));
  // A log that the port names itself would be relative, so it lands in this empty directory.
  parentCwd = fs.mkdtempSync(path.join(root, "cwd-"));
  process.chdir(parentCwd);
});

after(async () => {
  process.chdir(startCwd);
  await removeReleasedTree(root);
});

/** The Node program for `program`; it ends by itself, so no write races a `process.exit`. */
const programScript = (program: ProcessProgram) => `
const steps = ${JSON.stringify(program.out ?? [])};
const next = (at) => {
  if (at >= steps.length) {
    ${program.err === undefined ? "" : `process.stderr.write(${JSON.stringify(program.err)});`}
    ${program.hang === true ? "setInterval(() => {}, 1000);" : `process.exitCode = ${String(program.exit ?? 0)};`}
    return;
  }
  setTimeout(() => {
    process.stdout.write(steps[at].text);
    next(at + 1);
  }, steps[at].delayMs ?? 0);
};
next(0);
`;

const subject: ProcessSubject = {
  open: (program) => ({
    port: nodeProcess,
    launch: {
      argv:
        program.missing === true
          ? ["dispatch-contract-missing-binary"]
          : [process.execPath, "-e", programScript(program)],
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined
        )
      ),
      // NOTE: a killed child holds its directory on Windows, so the child runs outside the root that `after` removes.
      cwd: os.tmpdir(),
    },
    readLog: (logPath) => fs.readFileSync(logPath, "utf-8"),
    files: () => fs.readdirSync(parentCwd),
  }),
};

defineProcessContract(subject, () => root);
