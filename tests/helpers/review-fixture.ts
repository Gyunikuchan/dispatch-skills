import fs from "node:fs";
import path from "node:path";

import type { JsonObject } from "../../skills/dispatch/scripts/lib/json.ts";
import { artifactHash } from "../../skills/dispatch/scripts/toolkit/artifacts.ts";
import type { CliDeps } from "../../skills/dispatch/scripts/toolkit/handler.ts";
import {
  reviewDirectory,
  reviewRoundDirectory,
} from "../../skills/dispatch/scripts/toolkit/review-state.ts";
import { appendOne } from "./append-one.ts";
import {
  taskMap,
  fileEntries,
  successCriteria,
  agentDetails,
  cleanDesign,
  contextMap,
} from "./artifacts.ts";
import {
  defined,
  dictionaryOf,
  jsonValue,
  numeric,
  optional,
  readJson,
  withFields,
} from "./guards.ts";
import { recordBound } from "./ledger-setup.ts";
import { scriptDelegate } from "./reporting-delegate.ts";
import { callTool, withHost } from "./session-call.ts";
import { sessionFixture } from "./session-world.ts";
import { copySkill } from "./skill-copy.ts";

// SECTION: Reviewer replies

export const CLEAN = JSON.stringify({ status: "CLEAN", findings: [] });

export const promptOf = ({ promptPath }: { promptPath: string }) =>
  fs.readFileSync(promptPath, "utf-8");

export const requestIds = (launch: { promptPath: string }) =>
  [...promptOf(launch).matchAll(/Request ID: `(?<id>[^`]+)`/gu)].map((match) =>
    defined(match.groups?.["id"])
  );

export const confirmReply = (ids: readonly string[], decision = "agree") =>
  JSON.stringify({
    status: "CLEAN",
    findings: [],
    confirmations: ids.map((requestId) => ({
      requestId,
      decision,
      rationale: "Checked the captured evidence",
    })),
  });

const RATING = {
  MUST: { impact: "blocks", trigger: "realistic" },
  SHOULD: { impact: "degrades", trigger: "realistic" },
  CONSIDER: { impact: "minor", trigger: "realistic" },
} as const;

const isRated = (severity: string): severity is keyof typeof RATING =>
  Object.hasOwn(RATING, severity);

const ratingFor = (severity: string) =>
  isRated(severity) ? RATING[severity] : undefined;

export const report = (
  locus = "§ Work",
  defect = "Concurrent writes overwrite captured results",
  severity = "SHOULD"
) =>
  JSON.stringify({
    status: "FINDINGS",
    findings: [
      {
        ...ratingFor(severity),
        tag: "reliability",
        locus,
        defect,
        proposedFix: "Keep writes isolated until finalization",
      },
    ],
  });

// SECTION: Session artifacts

/** Every entry under a directory with its bytes (directories map to ""), or null when the directory is absent; a refusal must leave it as it was. */
export const treeSnapshot = (directory: string) => {
  if (!fs.existsSync(directory)) {
    return null;
  }

  const entries: Record<string, string> = {};

  const walk = (current: string) => {
    for (const name of fs.readdirSync(current).toSorted()) {
      const file = path.join(current, name);
      const key = path.relative(directory, file);

      if (fs.statSync(file).isDirectory()) {
        entries[key] = "";
        walk(file);
      } else {
        entries[key] = fs.readFileSync(file, "utf-8");
      }
    }
  };

  walk(directory);

  return entries;
};

export const MISSION_SPEC =
  "# Mission\n\n> **Status:** draft\n\n## Intent & Problem\nKeep captured work recoverable.\n## Requirements\n### REQ-1 — Works\n- Acceptance: captured work is recoverable.\n";

const CHECKS = ["node --test tests/work.test.ts", "npm run lint"];

/** A plan that lints clean against the fixture spec; `work` fills the `## Work` section tests edit. */
export const planSource = (work = "Original body.") =>
  [
    "# Work",
    "",
    ...taskMap([{ id: "T1", title: "Work", criteria: ["SC1"] }]),
    "## Proposed Changes",
    "### T1 — Work",
    ...fileEntries(["[NEW] src/work.ts"]),
    "",
    "## Work",
    work,
    "",
    ...successCriteria([
      { id: "SC1", title: "Work is recoverable", evidence: "check" },
    ]),
    ...agentDetails(CHECKS),
    "## Review Findings & Resolutions",
    "Driver log.",
    "",
  ].join("\n");

/** A plan that lints clean against the fixture spec, one `### T<n> — <title>` task per `[id, title, constraint]` entry. */
export const taskPlan = (
  tasks: readonly (readonly [id: string, title: string, constraint: string])[]
) =>
  [
    "# Work",
    "",
    ...taskMap(
      tasks.map(([id, title], index) => ({
        id,
        title,
        criteria: [`SC${index + 1}`],
      }))
    ),
    "## Proposed Changes",
    ...tasks.flatMap(([id, title, constraint]) => [
      `### ${id} — ${title}`,
      `- Constraints: ${constraint}`,
      ...fileEntries([`[NEW] src/${id.toLowerCase()}.ts`]),
      "",
    ]),
    ...successCriteria(
      tasks.map(([, title], index) => ({
        id: `SC${index + 1}`,
        title: `${title} works`,
        evidence: "check",
      }))
    ),
    ...agentDetails(CHECKS),
    "## Review Findings & Resolutions",
    "",
  ].join("\n");

/** A design that lints clean against the fixture spec; `body` fills `## Architecture & Boundaries`. It ends in governed text, so a test appends a line to edit it. */
export const designSource = (body = "Single writer.", title = "Gate design") =>
  cleanDesign()
    .replace("# Importer design", () => `# ${title}`)
    .replace("\nHow.\n", () => `\n${body}\n`)
    .replace(/## Review Findings & Resolutions\n[\s\S]*$/u, "");

export const CONTEXT_MAP = contextMap("- Work — `work.plan.md:1`");

// SECTION: Review config

/** The targets of one platform: a model each, or the model cascade of a target. */
type Targets = readonly (string | readonly string[])[];

type Platforms =
  | readonly string[]
  | Readonly<Record<string, Targets | { native: Targets }>>;

interface PhaseCaps {
  targets?: number;
  rounds?: number;
}

interface ReviewConfig {
  /** Platforms with one `fake` target each, or the targets of each platform in roster order; `native` ones take only native subagents, at high effort. */
  platforms?: Platforms;
  /** The caps of plan and design reviews at level medium. */
  plan?: PhaseCaps;
  /** The caps of code reviews from level low. */
  code?: PhaseCaps;
}

const configFile = (f: { deps: Pick<CliDeps, "skillRoot"> }) =>
  path.join(f.deps.skillRoot, "config.jsonc");

const isNames = (platforms: Platforms): platforms is readonly string[] =>
  Array.isArray(platforms);

const reasoningOf = (targets: Targets | { native: Targets }) =>
  "native" in targets
    ? {
        nativeSubagentsOnly: true,
        targets: targets.native.map((model) => ({
          low: { model, effort: "high" },
        })),
      }
    : { targets: targets.map((model) => ({ low: { model } })) };

/** Writes the whole config of a review session; a cap that the test does not name is 2. */
export const reviewConfig = (
  f: { deps: Pick<CliDeps, "skillRoot"> },
  { platforms = ["claude", "agy"], plan = {}, code = {} }: ReviewConfig = {}
) => {
  const entries = isNames(platforms)
    ? platforms.map((platform) => [platform, ["fake"]] as const)
    : Object.entries(platforms);

  fs.writeFileSync(
    configFile(f),
    JSON.stringify({
      reasoning: Object.fromEntries(
        entries.map(([platform, targets]) => [platform, reasoningOf(targets)])
      ),
      phases: {
        "plan-review": {
          targets: { low: 0, medium: plan.targets ?? 2 },
          rounds: { low: 0, medium: plan.rounds ?? 2 },
        },
        "code-review": {
          targets: { low: code.targets ?? 2 },
          rounds: { low: code.rounds ?? 2 },
        },
      },
    })
  );
};

const phaseCaps = withFields({
  targets: optional(dictionaryOf(numeric)),
  rounds: optional(dictionaryOf(numeric)),
});

export const patchConfig = (
  f: { deps: Pick<CliDeps, "skillRoot"> },
  phase: "plan-review" | "code-review",
  caps: Partial<Record<keyof PhaseCaps, Readonly<Record<string, number>>>>
) => {
  const file = configFile(f);

  const config = readJson(
    file,
    withFields({ phases: dictionaryOf(phaseCaps) })
  );

  const stored = defined(config.phases[phase], phase);

  for (const cap of ["targets", "rounds"] as const) {
    stored[cap] = { ...stored[cap], ...caps[cap] };
  }

  fs.writeFileSync(file, JSON.stringify(config));
};

// SECTION: The session

export type ReviewFixture = Awaited<ReturnType<typeof fixture>>;

export const fixture = async (bound = true, confirmed = true) => {
  const f = sessionFixture({ memory: true });
  const skill = copySkill(path.join(f.root, "skill"));

  f.deps.skillRoot = skill;

  reviewConfig(f);

  const spec = f.artifact("mission.spec.md", MISSION_SPEC);

  const plan = f.artifact("work.plan.md", planSource());

  f.artifact("work.plan.context.md", CONTEXT_MAP);
  let key = 0;

  const add = async (kind: string, data: JsonObject) => {
    const current = key;
    key += 1;

    return await appendOne(
      f.session,
      { kind, by: "orchestrator", key: `input-${current}`, data },
      f.deps
    );
  };

  if (bound) {
    await recordBound(f, { spec: "mission.spec.md", plan: "work.plan.md" });
  }

  const confirm = async (specPath = spec) => {
    const current = key;
    key += 1;

    return await appendOne(
      f.session,
      {
        kind: "confirm",
        by: "user",
        quote: "Approved",
        key: `confirm:${current}`,
        data: {
          spec: artifactHash("spec", fs.readFileSync(specPath, "utf-8")),
        },
      },
      f.deps
    );
  };

  if (confirmed) {
    await confirm();
  }

  scriptDelegate(f, () => report());

  const call = async (kind = "plan", target = plan, level = "medium") =>
    await callTool(
      f,
      withHost(f, ["review", "run", target, "--kind", kind, "--level", level])
    );

  const directory = reviewDirectory(f.session, "plan-work.plan");

  const read = (round: number, file: string) =>
    readJson(
      path.join(reviewRoundDirectory(directory, round), file),
      jsonValue
    );

  return { ...f, spec, plan, add, call, confirm, directory, read };
};
