import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { artifactHash } from "../../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { appendRecords } from "../../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { appendOne } from "../../../helpers/append-one.ts";
import { gitId } from "../../../helpers/git-id.ts";
import {
  both,
  dictionaryOf,
  jsonObject,
  jsonValue,
  narrow,
  optional,
  readJson,
  text,
  withFields,
} from "../../../helpers/guards.ts";
import type { JsonObject, JsonValue } from "../../../helpers/guards.ts";
import { scriptDelegate } from "../../../helpers/reporting-delegate.ts";
import type { ReviewFixture } from "../../../helpers/review-fixture.ts";
import {
  CLEAN,
  confirmReply,
  patchConfig,
  promptOf,
  report,
  requestIds,
} from "../../../helpers/review-fixture.ts";
import { saveRound } from "../../../helpers/review-round.ts";
import { callTool } from "../../../helpers/session-call.ts";
import type { ToolReply } from "../../../helpers/session-call.ts";

export const blockedReport = (reason: string) =>
  JSON.stringify({ status: "BLOCKED", reason });

// SECTION: Review ceiling
export const PLAN_REVIEW = "plan-work.plan";

export const ceilingId = (review: string, ceiling: number) =>
  `ceiling:${review}:${ceiling}`;

export const addRecord = async (f: ReviewFixture, record: JsonObject) =>
  await appendOne(f.session, record, f.deps);

export const openCeiling = async (
  f: ReviewFixture,
  review: string,
  ceiling: number
) =>
  await addRecord(f, {
    kind: "escalation",
    by: "tool",
    key: ceilingId(review, ceiling),
    data: {
      id: ceilingId(review, ceiling),
      state: "open",
      summary: `ceiling ${ceiling} reached`,
    },
  });

export const resolveCeiling = async (
  f: ReviewFixture,
  review: string,
  ceiling: number,
  summary: string,
  options: { by?: string; quote?: string; key?: string } = {}
) =>
  await addRecord(f, {
    kind: "escalation",
    by: options.by ?? "user",
    quote: options.quote ?? "User decision",
    key: options.key ?? `${ceilingId(review, ceiling)}:resolved`,
    data: { id: ceilingId(review, ceiling), state: "resolved", summary },
  });

export const singlePlanTarget = (f: ReviewFixture) => {
  patchConfig(f, "plan-review", { targets: { medium: 1 } });
};

export const seedRound = (f: ReviewFixture, round: number) => {
  saveRound(f.session, PLAN_REVIEW, round, {
    metadata: {
      ...narrow(f.read(round - 1, "round.json"), jsonObject),
      round,
      generation: 1,
    },
  });
};

export const seededFinding = (id: string, severity: "MUST" | "SHOULD") => ({
  id,
  severity,
  category: "reliability",
  locus: "§ Work",
  defect: `Defect ${id}`,
  proposedFix: `Fix ${id}`,
  sources: ["claude[0]"],
  scope: "in",
});

export const seedCompletedRound = (
  f: ReviewFixture,
  round: number,
  findings: object[],
  rulingSnapshot = "[]",
  startSeq = 0
) => {
  const plan = fs.readFileSync(f.plan, "utf-8");

  const metadata = {
    level: "medium",
    roster: [
      {
        slot: "claude[0]",
        platform: "claude",
        models: ["fake"],
        reserve: false,
      },
    ],
    mode: "full",
    scope: "Full review",
    startSeq,
    rulingSnapshot,
    spec: {
      path: fs.realpathSync.native(f.spec),
      hash: artifactHash("spec", fs.readFileSync(f.spec, "utf-8")),
    },
    target: artifactHash("plan", plan),
    artifactPath: fs.realpathSync.native(f.plan),
  };

  const directory = saveRound(f.session, PLAN_REVIEW, round, {
    metadata,
    findings,
  });

  fs.writeFileSync(path.join(directory, "target.snapshot.md"), plan);

  // cap₁ comes from round 1, so a seeded later round needs its baseline metadata.
  if (round !== 1) {
    saveRound(f.session, PLAN_REVIEW, 1, { metadata });
  }
};

export const seedAcceptedCeiling = async (f: ReviewFixture) => {
  singlePlanTarget(f);

  const ruling = await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R4-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Resolution",
  });

  seedCompletedRound(
    f,
    4,
    [seededFinding("R4-F001", "MUST")],
    JSON.stringify([["R4-F001", ruling.seq]])
  );
};

export const seedAcceptedRound = async (
  f: ReviewFixture,
  round: number,
  severity: "MUST" | "SHOULD" = "MUST"
) => {
  const id = `R${round}-F001`;

  const ruling = await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:${id}`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Resolution",
  });

  seedCompletedRound(
    f,
    round,
    [seededFinding(id, severity)],
    severity === "MUST" ? JSON.stringify([[id, ruling.seq]]) : "[]",
    ruling.seq
  );
};

export const worktreeRun = (f: ReviewFixture) => {
  f.deps.run = async (argv) => {
    await Promise.resolve();

    const [, command] = argv;
    let stdout: string;

    if (command === "diff") {
      stdout = "src.ts\0";
    } else if (command === "write-tree") {
      stdout = gitId("tree-id");
    } else if (command === "commit-tree") {
      stdout = gitId("snapshot-id");
    } else if (command === "rev-parse") {
      stdout = gitId("head-id");
    } else {
      stdout = "";
    }

    return {
      exit: 0,
      stdout,
      stderr: "",
    };
  };
};

export const rejectedMustRound = async (
  f: ReviewFixture,
  target: string,
  kind: "plan" | "code",
  level = "medium"
) => {
  scriptDelegate(f, (platform) =>
    platform === "agy"
      ? report(
          kind === "code" ? "src/file.ts:L1" : "§ Work",
          "Writes are unbounded",
          "MUST"
        )
      : CLEAN
  );

  const first = await f.call(kind, target, level);
  assert.equal(first.exit, 0, JSON.stringify(first));
  await f.add("ruling", {
    subject: `review:${narrow(first.value, withFields({ review: text })).review}:R1-F001`,
    ruling: "rejected",
    rationale: "The captured implementation bounds each write",
  });

  return first;
};

export const answerConfirmation = (f: ReviewFixture) => {
  const reads: { platform: string; prompt: string }[] = [];

  scriptDelegate(f, (platform, request) => {
    reads.push({ platform, prompt: promptOf(request) });

    return confirmReply(requestIds(request));
  });

  return reads;
};

export const seedConfirmationRound = (
  f: ReviewFixture,
  round: number,
  metadata: JsonObject,
  findings: object[] = []
) => {
  const dir = saveRound(f.session, PLAN_REVIEW, round, {
    metadata: { ...metadata, round },
    findings,
  });

  fs.writeFileSync(
    path.join(dir, "target.snapshot.md"),
    fs.readFileSync(f.plan, "utf-8")
  );
};

export const rewriteRound = (
  f: ReviewFixture,
  round: number,
  change: (metadata: { [key: string]: JsonValue }) => void
) => {
  const file = path.join(f.directory, `round-${round}`, "round.json");
  const metadata = readJson(file, dictionaryOf(jsonValue));
  change(metadata);
  fs.writeFileSync(file, JSON.stringify(metadata));
};

const seededSlot = (platform: string) => ({
  slot: `${platform}[0]`,
  platform,
  models: ["fake"],
  reserve: false,
});

/** A full round, a confirmation-only round with no repository check, and the user's grant of one rerun. */
export const seedGrantedRerun = async (
  f: ReviewFixture,
  confirmationPlatforms = ["claude", "agy"]
) => {
  seedCompletedRound(f, 1, []);
  rewriteRound(f, 1, (metadata) => {
    metadata["roster"] = [seededSlot("claude"), seededSlot("agy")];
  });

  const first = narrow(
    f.read(1, "round.json"),
    both(jsonObject, withFields({ target: text }))
  );

  seedConfirmationRound(f, 2, {
    ...first,
    generation: 1,
    roster: confirmationPlatforms.map(seededSlot),
    scope: `Re-review round 2 (confirmation-only) — comparison: ${first.target}..${first.target}`,
    mode: "confirmation",
  });

  const second = narrow(f.read(2, "findings.json"), jsonObject);
  fs.writeFileSync(
    path.join(f.directory, "round-2", "findings.json"),
    JSON.stringify({
      ...second,
      asOfSeq: 1,
      repositoryCheck: { state: "unavailable", reason: "fixture" },
    })
  );
  await appendRecords(
    f.session,
    {
      kind: "note",
      by: "user",
      quote: "Grant one rerun",
      key: `repository-rerun:${PLAN_REVIEW}:2:1`,
      data: { text: "Grant one rerun" },
    },
    f.deps
  );
};

export const runPlan = async (
  f: ReviewFixture,
  level: string,
  extra: string[] = []
) =>
  await callTool(f, [
    "review",
    "run",
    f.plan,
    "--kind",
    "plan",
    "--level",
    level,
    "--host",
    "opencode",
    ...extra,
  ]);

export const runValue = ({ value }: ToolReply) =>
  narrow(
    value,
    withFields({
      owedLite: optional(jsonObject),
      warning: optional(text),
    })
  );
