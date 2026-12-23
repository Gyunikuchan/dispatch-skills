import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  isRecord,
  parseJson,
} from "../../../skills/dispatch/scripts/lib/json.ts";
import type {
  JsonObject,
  JsonValue,
} from "../../../skills/dispatch/scripts/lib/json.ts";
import { normalizePlatform } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import { createSessionDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import {
  initSession,
  readManifest,
} from "../../../skills/dispatch/scripts/lib/session.ts";
import { hostRequired } from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import { nextNoteOrdinal } from "../../../skills/dispatch/scripts/toolkit/domain/fix-review-lite.ts";
import type { CliDeps } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { nodeDeps } from "../../../skills/dispatch/scripts/toolkit/node-deps.ts";
import { STRUCTURED_SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { loadPlan } from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import {
  binding,
  rowsOf,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { defaultTestHost } from "../../helpers/default-host.ts";
import {
  flag,
  narrow,
  nullable,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { StubDeps } from "../../helpers/main-with.ts";
import { mainWith } from "../../helpers/main-with.ts";

const envelopeGuard = withFields({
  ok: flag,
  summary: text,
  reason: optional(text),
  path: optional(nullable(text)),
});

const readEnvelope = (raw: string) => narrow(parseJson(raw), envelopeGuard);

type Envelope = ReturnType<typeof readEnvelope>;

interface ConcurrentResult {
  exit: number;
  output: Envelope;
  value: JsonValue | null;
}

// One caller commit lands the delivery; the message is the only required input.
export const DELIVER = [
  "worktree",
  "deliver",
  "--message",
  "deliver the increment",
];

export const planSource = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
  "",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements behavior.",
  "",
  "## Success Criteria",
  "",
  "- [SC1] File works (REQ-1 · check)",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Checks & Seams",
  '- `node -e "process.exit(0)"`',
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
  "</details>",
  "",
].join("\n");

/** One plan criterion line, `- [<id>] <title> (<satisfies> · <evidence>)`, with the `Review:` lines that an `inspect` or `review` criterion takes. */
export interface PlanCriterion {
  id: string;
  title: string;
  evidence: "check" | "inspect" | "review";
  /** The requirement IDs of the line; `REQ-1` when absent. */
  satisfies?: string;
  reviews?: readonly string[];
}

const criterionLines = ({
  id,
  title,
  evidence,
  satisfies = "REQ-1",
  reviews = [],
}: PlanCriterion) => [
  `- [${id}] ${title} (${satisfies} · ${evidence})`,
  ...reviews.map((review) => `  - Review: ${review}`),
];

const AFTER_CRITERIA = "\n\n## Agent Details";

/** Appends `criterion` after the last criterion of a plan whose criteria end at `## Agent Details`. */
export const addCriterion = (plan: string, criterion: PlanCriterion) => {
  assert.ok(plan.includes(AFTER_CRITERIA), "plan has no Agent Details anchor");

  return plan.replace(
    AFTER_CRITERIA,
    () => `\n${criterionLines(criterion).join("\n")}${AFTER_CRITERIA}`
  );
};

/** Replaces the criteria of a plan whose `## Success Criteria` section ends at `## Agent Details` with `criteria`. */
export const withCriteria = (
  plan: string,
  criteria: readonly PlanCriterion[]
) => {
  const section = /## Success Criteria\n[\s\S]*?## Agent Details/u;
  assert.ok(section.test(plan), "plan has no Success Criteria section");

  return plan.replace(
    section,
    () =>
      `## Success Criteria\n\n${criteria.flatMap(criterionLines).join("\n")}\n\n## Agent Details`
  );
};

// Plan and design lint require a sibling context map; Coverage stays empty so plan lint adds no coverage warnings.
export const contextMapSource = [
  "# Context map: work",
  "",
  "> **Commit:** 0000000",
  ">",
  "> **Tool:** text",
  "",
  "## Map",
  "",
  "## Coverage",
  "",
].join("\n");

/** Initializes a Git repository on branch main with a fixed identity and no line-ending conversion; a `message` commits `files`. */
export const initRepo = (
  dir: string,
  files: Readonly<Record<string, string>> = {},
  message?: string
) => {
  const git = (args: string[]) => {
    const r = spawnSync("git", args, {
      cwd: dir,
      encoding: "utf-8",
      windowsHide: true,
    });

    assert.equal(r.status, 0, r.stderr);
  };

  git(["init", "-q", "-b", "main"]);
  git(["config", "core.autocrlf", "false"]);
  git(["config", "user.name", "Toolkit Test"]);
  git(["config", "user.email", "test@example.test"]);
  // Each commit would spawn a background maintenance run (about 25 ms); fixture repos are short-lived.
  git(["config", "maintenance.auto", "false"]);

  for (const [relative, body] of Object.entries(files)) {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }

  if (message !== undefined) {
    git(["add", "."]);
    git(["commit", "-qm", message]);
  }
};

/** Spawns node with `args`, waits for the process to close and returns its output and exit code. */
const spawnNode = async (args: string[], env?: NodeJS.ProcessEnv) => {
  const child = spawn(process.execPath, args, {
    windowsHide: true,
    env: env ?? process.env,
  });

  let stdout = "";
  let stderr = "";
  let spawnError: Error | undefined;

  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });

  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  child.on("error", (cause) => {
    spawnError = cause;
  });

  await once(child, "close");

  if (spawnError !== undefined) {
    throw spawnError;
  }

  return { stdout, stderr, exit: child.exitCode ?? 1 };
};

let baseTemplate: string | null = null;

const getBaseTemplate = () => {
  if (baseTemplate === null) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toolkit-template-"));
    baseTemplate = dir;
    process.on("exit", () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors on exit.
        // WARNING: template cleanup is best-effort; failures must not fail process exit.
      }
    });

    initRepo(
      dir,
      {
        "src/file.ts": "initial\n",
        ".gitignore": "20261023T0000Z-test/\nignored\n",
        "work.plan.md": planSource,
        "work.plan.context.md": contextMapSource,
        "work.spec.md":
          "# Spec\n\n> **Status:** draft\n\n## Requirements\n### REQ-1 — Work\n- Acceptance: works\n",
      },
      "base"
    );
  }

  if (baseTemplate === null) {
    throw new Error("base template missing");
  }

  return baseTemplate;
};

const SESSION_FOLDER = "20261023T0000Z-test";

const gitIn =
  (root: string) =>
  (args: string[], cwd = root) => {
    const r = spawnSync("git", args, {
      cwd,
      encoding: "utf-8",
      windowsHide: true,
    });

    assert.equal(r.status, 0, r.stderr);

    return r.stdout.trim();
  };

/** The helpers of the toolkit repository at `root`; `bind` binds and confirms its first session folder, which a restored snapshot already holds. */
const repoAt = async (root: string, bind: boolean) => {
  const session = path.join(root, SESSION_FOLDER);
  const git = gitIn(root);
  const deps: CliDeps = nodeDeps();
  // These tests stub `delegate`, so rosters must not depend on the host sandbox.
  delete deps.sandboxSupported;

  // An empty flag set adds --host only where it is unconditional, so `worktree create --brief` tests can still omit it.
  const withHost = (args: string[]) => {
    if (args.includes("--host")) {
      return args;
    }

    if (!hostRequired(`${args[0]} ${args[1]}`, {})) {
      return args;
    }

    const platform = deps.orchestrator?.platform;

    const host =
      platform === undefined
        ? defaultTestHost(deps.skillRoot)
        : normalizePlatform(platform);

    return [...args, "--host", host];
  };

  // Each session folder binds the same spec and plan and gets its own run helpers.
  const attach = async (target: string, seed = true) => {
    if (seed) {
      await appendRecords(
        target,
        {
          kind: "bind",
          by: "orchestrator",
          key: "bind",
          data: { spec: "work.spec.md", plan: "work.plan.md" },
        },
        deps
      );
      const bound = currentHashes(root, binding(foldLedger(target)));
      await appendRecords(
        target,
        {
          kind: "confirm",
          by: "user",
          quote: "confirmed",
          key: "confirm",
          data: { spec: bound.spec },
        },
        deps
      );
    }

    const approve = async () => {
      const hashes = currentHashes(root, binding(foldLedger(target)));
      await appendRecords(
        target,
        {
          kind: "confirm",
          by: "user",
          quote: "confirmed",
          key: `confirm:${foldLedger(target).lastSeq}`,
          data: { spec: hashes.spec },
        },
        deps
      );

      return await appendRecords(
        target,
        {
          kind: "approval",
          by: "user",
          quote: "approved",
          key: `approval:${foldLedger(target).lastSeq}`,
          data: hashes,
        },
        deps
      );
    };

    // The base overlay keeps `plan-review` targets at 1 for `low`, so a low session needs the plan approval its flows once skipped.
    const level = async (value = "low") => {
      const recorded = await appendRecords(
        target,
        {
          kind: "level",
          by: "orchestrator",
          key: `level:${foldLedger(target).lastSeq}`,
          data: { level: value },
        },
        deps
      );

      if (value === "low") {
        await approve();
      }

      return recorded;
    };

    const edit = async (data: JsonObject) =>
      await appendRecords(
        target,
        {
          kind: "edit",
          by: "orchestrator",
          key: `edit:${foldLedger(target).lastSeq}`,
          data,
        },
        deps
      );

    // Delivery needs a completed review of the integration; a test that saved no round gets a clean one at HEAD.
    const seedReviewed = () => {
      const fold = foldLedger(target);
      const reviews = path.join(target, ".state/reviews/code-integration");

      if (
        fold.records.some(
          (r) => r.kind === "integrate" && r.data.phase === "opened"
        ) &&
        fs.existsSync(path.join(target, ".state/worktrees/integration")) &&
        !(
          fs.existsSync(reviews) &&
          fs.readdirSync(reviews).some((name) => /^round-\d+$/u.test(name))
        )
      ) {
        captureIntegrationReview({
          session: target,
          root,
          git,
          integration: path.join(target, ".state/worktrees/integration"),
        });
      }
    };

    // Delivery needs a current verification outcome; tests that drive the CLI directly seed it here.
    const seedProof = async () => {
      const fold = foldLedger(target);

      const opened = fold.records.findLast(
        (r) => r.kind === "integrate" && r.data.phase === "opened"
      );

      if (
        opened &&
        !fold.records.some(
          (r) =>
            r.seq > opened.seq &&
            r.kind === "integrate" &&
            r.data.phase === "verification"
        )
      ) {
        await appendRecords(
          target,
          {
            kind: "integrate",
            by: "orchestrator",
            data: {
              phase: "verification",
              cycle: 1,
              outcome: "no-op",
              head: git(
                ["rev-parse", "HEAD"],
                path.join(target, ".state/worktrees/integration")
              ),
              reason: "fixture",
              open: [],
            },
          },
          deps
        );
      }
    };

    // Delivery needs current check evidence on the integration tree; a test that ran no check gets it at the first delivery of a session, so a later tree move still needs its own check.
    let evidenceSeeded = false;

    const seedEvidence = async () => {
      const fold = foldLedger(target);

      if (
        evidenceSeeded ||
        !fold.records.some(
          (r) => r.kind === "integrate" && r.data.phase === "opened"
        )
      ) {
        return;
      }

      evidenceSeeded = true;
      await recordPassingChecks({
        session: target,
        deps,
        integration: path.join(target, ".state/worktrees/integration"),
      });
    };

    const seedVerified = async () => {
      seedReviewed();
      await seedProof();
    };

    const run = async (
      args: string[],
      hook?: CliDeps["hook"],
      seedVerification = true,
      gitRun = deps.run,
      overrides: Partial<StubDeps> = {}
    ) => {
      if (args[0] === "worktree" && args[1] === "deliver") {
        seedReviewed();

        if (seedVerification) {
          await seedEvidence();
          await seedProof();
        }
      }

      const lines: string[] = [];

      const exit = await mainWith([...withHost(args), "--session", target], {
        ...deps,
        run: gitRun,
        stdout: (line) => {
          lines.push(line);
        },
        ...(hook && { hook }),
        ...overrides,
      });

      assert.equal(lines.length, 1);

      const [line] = lines;
      assert.ok(line !== undefined);

      const output = readEnvelope(line);
      assert.ok(
        Buffer.byteLength(output.summary) <= STRUCTURED_SUMMARY_MAX_BYTES
      );

      const value: JsonValue | null =
        output.path === undefined || output.path === null || output.path === ""
          ? null
          : parseJson(fs.readFileSync(output.path, "utf-8"));

      return { exit, output, value };
    };

    const spawned = (
      args: string[],
      entry = path.resolve("skills/dispatch/scripts/dispatch.ts"),
      env?: NodeJS.ProcessEnv
    ) =>
      spawnSync(
        process.execPath,
        [entry, ...withHost(args), "--session", target],
        {
          encoding: "utf-8",
          windowsHide: true,
          env: env ?? process.env,
        }
      );

    const concurrent = async (
      args: string[],
      entry = path.resolve("skills/dispatch/scripts/dispatch.ts"),
      env?: NodeJS.ProcessEnv
    ) => {
      const { stdout, stderr, exit } = await spawnNode(
        [entry, ...withHost(args), "--session", target],
        env
      );

      const lines = stdout.trim().split(/\r?\n/u);
      assert.equal(lines.length, 1, stderr);

      const [line] = lines;
      assert.ok(line !== undefined);

      const output = readEnvelope(line);
      assert.ok(
        Buffer.byteLength(output.summary) <= STRUCTURED_SUMMARY_MAX_BYTES
      );

      const value: JsonValue | null =
        output.path === undefined || output.path === null || output.path === ""
          ? null
          : parseJson(fs.readFileSync(output.path, "utf-8"));

      const result: ConcurrentResult = {
        exit,
        output,
        value,
      };

      return result;
    };

    /** Runs `script` as a node process on this session with `job` as its JSON argument; the script judges its own work by exit code. */
    const publish = async (script: string, job: JsonObject) =>
      await spawnNode([script, target, JSON.stringify(job)]);

    return {
      session: target,
      run,
      seedVerified,
      spawned,
      concurrent,
      publish,
      approve,
      level,
      edit,
      integration: path.join(target, ".state/worktrees/integration"),
    };
  };

  const first = await attach(session, bind);

  // Opens another session folder in this repository, as `session init --session-id` does.
  const second = async (sessionId: string) => {
    const located: unknown = initSession({
      repositoryRoot: root,
      sessionId,
      sessionTitle: "second",
      now: new Date("2026-10-23T00:01:00Z"),
    });

    if (!isRecord(located) || !text(located["path"])) {
      throw new Error("session init failed");
    }

    return await attach(located["path"]);
  };

  return {
    root,
    deps,
    git,
    ...first,
    second,
    cleanup: () => {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
};

export const toolkitRepo = async (
  source = planSource,
  files: Record<string, string> = {}
) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "toolkit-git-"));
  const session = path.join(root, SESSION_FOLDER);
  const git = gitIn(root);

  fs.cpSync(getBaseTemplate(), root, { recursive: true });

  if (source !== planSource || Object.keys(files).length > 0) {
    if (source !== planSource) {
      fs.writeFileSync(path.join(root, "work.plan.md"), source);
    }

    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }

    git(["add", "."]);
    git(["commit", "--amend", "-m", "base"]);
  }

  // The spawned toolkit reads this file, so it is a real database, not the in-memory one.
  fs.mkdirSync(session);
  createSessionDb(session, {
    manifest: {
      schemaVersion: 1,
      folderName: path.basename(session),
      sessionId: "test",
      safeSessionId: "test",
      repositoryRoot: root,
    },
  });

  return await repoAt(root, true);
};

export type ToolkitRepo = Awaited<ReturnType<typeof repoAt>>;

/** The helpers of an existing toolkit repository, such as a restored snapshot, without binding its session again. */
export const openRepo = async (root: string) => await repoAt(root, false);

/** Records one passing evidence row per automated criterion for the integration head tree, as a clean `check run` there leaves it. */
export const recordPassingChecks = async (r: {
  session: string;
  deps: CliDeps;
  integration: string;
}) => {
  const tree = spawnSync("git", ["rev-parse", "HEAD^{tree}"], {
    cwd: r.integration,
    encoding: "utf-8",
  }).stdout.trim();

  const { checks } = loadPlan(foldLedger(r.session), readManifest(r.session));

  for (const command of checks) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep one order
    await appendRecords(
      r.session,
      {
        kind: "evidence",
        by: "tool",
        key: `ev-${command}-${tree}`,
        data: {
          command,
          tree,
          clean: true,
          before: tree,
          after: tree,
          exit: 0,
          path: `.state/evidence/${checks.indexOf(command)}.json`,
        },
      },
      r.deps
    );
  }
};

// The orchestrator rules each integration fix unaffected, as a re-check does when a repair leaves proof intact, and notes its lite review.
export const ruleFixesUnaffected = async (
  r: Pick<
    Awaited<ReturnType<typeof toolkitRepo>>,
    "session" | "deps" | "integration"
  >
) => {
  await recordPassingChecks(r);

  const commits = rowsOf(foldLedger(r.session), "integrate", "fix").map(
    ({ data }) => data.commit
  );

  if (commits.length > 0) {
    await appendRecords(
      r.session,
      {
        kind: "note",
        by: "orchestrator",
        key: `fix-review-lite:code-integration:1:${nextNoteOrdinal(foldLedger(r.session).records, "fix-review-lite:code-integration:1:")}`,
        data: {
          text: `kind code; commits=${commits.join(",")}; raised 0; confirmed 0; rejected none`,
        },
      },
      r.deps
    );
  }

  for (const commit of commits) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep one order
    await appendRecords(
      r.session,
      {
        kind: "ruling",
        by: "orchestrator",
        key: `late-fix-ruling:${commit}`,
        data: {
          subject: `late-fix:${commit}`,
          ruling: "unaffected",
          rationale: "The repair leaves proved behaviour intact",
        },
      },
      r.deps
    );
  }
};

export const captureIntegrationReview = (
  r: {
    session: string;
    root: string;
    git: (args: string[], cwd?: string) => string;
    integration: string;
  },
  round = 1,
  findings: JsonObject[] = []
) => {
  const dir = path.join(
    r.session,
    `.state/reviews/code-integration/round-${round}`
  );

  fs.mkdirSync(path.join(dir, "gen-1/slots"), { recursive: true });
  const hashes = currentHashes(r.root, binding(foldLedger(r.session)));

  const [opened] = rowsOf(foldLedger(r.session), "integrate", "opened");

  assert.ok(opened, "opened integrate record");

  const { base } = opened.data;
  fs.writeFileSync(
    path.join(dir, "round.json"),
    JSON.stringify({
      round,
      startSeq: foldLedger(r.session).lastSeq,
      generation: 1,
      cap: 3,
      roster: [{ slot: "reviewer" }, { slot: "unused-reserve", reserve: true }],
      mode: "full",
      scope: "Full review",
      artifacts: hashes,
      spec: { path: path.join(r.root, "work.spec.md"), hash: hashes.spec },
      target: { base, head: r.git(["rev-parse", "HEAD"], r.integration) },
    })
  );
  fs.writeFileSync(
    path.join(dir, "gen-1/slots/reviewer.json"),
    JSON.stringify({
      slot: "reviewer",
      state: "done",
      text: '{"status":"CLEAN","findings":[]}',
      responder: {
        slot: "reviewer",
        platform: "codex",
        model: null,
        native: false,
      },
    })
  );
  fs.writeFileSync(
    path.join(dir, "findings.json"),
    JSON.stringify({ review: "code-integration", round, failed: [], findings })
  );

  return dir;
};

// NOTE: a hosted brief render refuses an invalid config, so the default config holds one reasoning target.
const VALID_SKILL_CONFIG: JsonObject = {
  reasoning: { codex: { targets: [{ low: { model: "fake" } }] } },
};

export const setupTestSkill = (
  deps: CliDeps,
  session: string,
  name = "skill",
  config: JsonObject = VALID_SKILL_CONFIG
) => {
  const skill = path.join(session, name);
  fs.mkdirSync(path.join(skill, "references"), { recursive: true });
  fs.cpSync(
    path.join(deps.skillRoot, "references/templates"),
    path.join(skill, "references/templates"),
    {
      recursive: true,
    }
  );
  fs.cpSync(
    path.join(deps.skillRoot, "references/hosts"),
    path.join(skill, "references/hosts"),
    { recursive: true }
  );

  // NOTE: a brief render reads the host, OS and diagnostics files its dispatch-rules section names, so the copy holds them.
  for (const file of ["spec-stage.md", "diagnostics.md"]) {
    fs.copyFileSync(
      path.join(deps.skillRoot, "references", file),
      path.join(skill, "references", file)
    );
  }

  fs.writeFileSync(path.join(skill, "config.jsonc"), JSON.stringify(config));

  return skill;
};
