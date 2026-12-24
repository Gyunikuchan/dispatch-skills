import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { artifactHash } from "../../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { appendRecords } from "../../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { appendOne } from "../../../helpers/append-one.ts";
import { planOf } from "../../../helpers/artifacts.ts";
import {
  both,
  defined,
  dictionaryOf,
  jsonObject,
  jsonValue,
  narrow,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../../helpers/guards.ts";
import type { JsonObject, JsonValue } from "../../../helpers/guards.ts";
import type { fixture } from "../../../helpers/review-fixture.ts";
import { CLEAN, report } from "../../../helpers/review-fixture.ts";
import { saveRound } from "../../../helpers/review-round.ts";
import { callTool } from "../../../helpers/session-call.ts";
import type { ToolReply } from "../../../helpers/session-call.ts";

export const blockedReport = (reason: string) =>
  JSON.stringify({ status: "BLOCKED", reason });

// oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
export const reply = async (replyText: string) => ({
  outcome: {
    status: "ok" as const,
    text: replyText,
    sessionId: null,
  },
  invocations: [],
});

export const configure = (
  f: Awaited<ReturnType<typeof fixture>>,
  config: JsonObject,
  rounds = 2
) => {
  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      ...config,
      phases: {
        "plan-review": {
          targets: { low: 0, medium: 2 },
          rounds: { low: 0, medium: rounds },
        },
        "code-review": { targets: { low: 2 }, rounds: { low: 2 } },
      },
    })
  );
};

// SECTION: Review ceiling
export type ReviewFixture = Awaited<ReturnType<typeof fixture>>;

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

// oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
export const planDelegate = (f: ReviewFixture, text: string) => {
  f.deps.delegate = async (platform, request, mode) => {
    await Promise.resolve();
    f.launches.push({ platform, request, mode });

    return {
      outcome: { status: "ok", text, sessionId: null },
      invocations: [],
    };
  };
};

export const singlePlanTarget = (f: ReviewFixture) => {
  const file = path.join(f.deps.skillRoot, "config.jsonc");

  const config = readJson(
    file,
    withFields({
      phases: dictionaryOf(
        withFields({
          rounds: optional(dictionaryOf(numeric)),
          targets: optional(dictionaryOf(numeric)),
        })
      ),
    })
  );

  defined(defined(config.phases["plan-review"]).targets)["medium"] = 1;
  fs.writeFileSync(file, JSON.stringify(config));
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
        model: "fake",
        index: 0,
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
    result: { cap: 2, level: "medium", clusters: [] },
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
      stdout = "tree-id";
    } else if (command === "commit-tree") {
      stdout = "snapshot-id";
    } else if (command === "rev-parse") {
      stdout = "head-id";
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

export const VALID_TASK_PLAN = planOf(
  [
    {
      id: "T1",
      title: "File",
      criteria: ["SC1"],
      files: ["[NEW] src/file.ts"],
    },
  ],
  { checks: ["node check", "node contract"] }
);

export const configureAssignable = (f: ReviewFixture) => {
  configure(f, {
    reasoning: {
      claude: { targets: [{ low: { model: "fake" } }] },
      agy: { targets: [{ low: { model: "fake" } }] },
      copilot: { targets: [{ low: { model: "fake" } }] },
    },
  });
};

export const rejectedMustRound = async (
  f: ReviewFixture,
  target: string,
  kind: "plan" | "code",
  level = "medium"
) => {
  f.deps.delegate = async (platform, request, mode) => {
    await Promise.resolve();
    f.launches.push({ platform, request, mode });

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const text =
      platform === "agy"
        ? report(
            kind === "code" ? "src/file.ts:L1" : "§ Work",
            "Writes are unbounded",
            "MUST"
          )
        : CLEAN;

    return {
      outcome: { status: "ok", text, sessionId: null },
      invocations: [],
    };
  };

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
  f.deps.delegate = async (platform, request, mode) => {
    await Promise.resolve();
    f.launches.push({ platform, request, mode });
    const prompt = fs.readFileSync(request.promptPath, "utf-8");
    reads.push({ platform, prompt });

    const ids = [...prompt.matchAll(/Request ID: `(?<g2>[^`]+)`/gu)].map(
      (match) => defined(match[1])
    );

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const text = ids.length
      ? JSON.stringify({
          status: "CLEAN",
          findings: [],
          confirmations: ids.map((requestId) => ({
            requestId,
            decision: "agree",
            rationale: "The captured evidence bounds each write",
          })),
        })
      : CLEAN;

    return {
      outcome: { status: "ok", text, sessionId: null },
      invocations: [],
    };
  };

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
    result: { cap: 2, level: "medium", clusters: [] },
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

const seededSlot = (platform: string, index: number) => ({
  slot: `${platform}[0]`,
  platform,
  model: "fake",
  index,
  reserve: false,
});

/** A full round, a confirmation-only round with no repository check, and the user's grant of one rerun. */
export const seedGrantedRerun = async (
  f: ReviewFixture,
  confirmationPlatforms = ["claude", "agy"]
) => {
  seedCompletedRound(f, 1, []);
  rewriteRound(f, 1, (metadata) => {
    metadata["roster"] = [seededSlot("claude", 0), seededSlot("agy", 1)];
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
