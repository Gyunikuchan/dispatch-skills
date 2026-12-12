import { defineProbeSpawnContract } from "../../helpers/probe-spawn-contract.ts";
import type { ProbeSubject } from "../../helpers/probe-spawn-contract.ts";
import { scriptedProbeSpawn } from "./helpers/scripted-probe.ts";

const subject: ProbeSubject = {
  open: (program) => ({
    spawn: scriptedProbeSpawn(program),
    binary: "scripted",
    args: [],
  }),
};

defineProbeSpawnContract(subject, () => "/work");
