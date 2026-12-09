// Throwaway brief fixture shared by the brief goldens and the path-bytes pack report: one seeded session, one renderer set, one path normalization.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CONFIG_CANDIDATES } from "../skills/dispatch/scripts/lib/config.ts";
import { isRecord } from "../skills/dispatch/scripts/lib/json.ts";
import { statePath } from "../skills/dispatch/scripts/lib/session-paths.ts";
import {
  canonicalRepositoryRoot,
  SESSION_ROOT,
} from "../skills/dispatch/scripts/lib/session.ts";
import type { GitDeps } from "../skills/dispatch/scripts/toolkit/git.ts";
import type { CliDeps } from "../skills/dispatch/scripts/toolkit/handler.ts";
import {
  BRIEF_GOLDEN_INPUTS as FIXTURE,
  goldenDesignRecords,
  goldenIncrementFolder,
  goldenLedgerRecords,
  incrementDesignSource,
} from "./fixtures/brief-golden-inputs.ts";
import { REVIEW_PROMPT_INPUTS } from "./fixtures/review-prompt-inputs.ts";

const SESSION_FOLDER = "20260101T0000Z-brief-golden";
const DESIGN_SESSION_FOLDER = "20260101T0001Z-brief-golden-design";

// NOTE: renderers read `config.local.jsonc` before `config.jsonc`, and the first is git-ignored, so a fixture reads this fixed config instead.
const fixedConfig = (diagnostics: boolean) =>
  JSON.stringify({
    diagnostics,
    reasoning: {
      claude: {
        targets: [{ low: { model: "claude-haiku-5-5", effort: "high" } }],
      },
    },
    coding: {
      claude: {
        low: { model: "claude-haiku-5-5", effort: "high" },
        medium: { model: "claude-haiku-5-5", effort: "xhigh" },
        high: { model: "claude-sonnet-5-5", effort: "high" },
        max: { model: "claude-opus-5-5", effort: "medium" },
      },
    },
    utility: {
      claude: {
        model: "claude-haiku-5-5",
        effort: "medium",
        "context-limit": 150_000,
      },
    },
  });

export interface BriefFixtureOptions {
  /** Directory that holds the throwaway fixture; defaults to the OS temp directory. */
  fixtureParent?: string;
  /** Skill tree that the fixture copies; its config files never reach a render. */
  skillRoot: string;
  /** Diagnostics setting of the fixed config. */
  diagnostics: boolean;
  /** Git port of the renderers; defaults to fixed answers, so rendering spawns nothing. */
  run?: GitDeps["run"];
}

export interface BriefRender {
  name: string;
  /** Checkout the brief names; its placeholder is `<worktree>`. */
  worktree: string;
  render: () => Promise<string> | string;
}

export interface RenderedBrief {
  name: string;
  text: string;
  portable: string;
}

// SECTION: Fixture toolkit

const unused = (): never => {
  throw new Error("Brief fixtures run no delegate, probe or process");
};

// NOTE: the toolkit loads on demand, so the no-argument path-bytes gate keeps its startup cost.
const loadToolkit = async () => {
  const [cli, session, ids, state, prompt, prompts, ledger] = await Promise.all(
    [
      import("../skills/dispatch/scripts/toolkit/cli.ts"),
      import("../skills/dispatch/scripts/toolkit/session-commands.ts"),
      import("../skills/dispatch/scripts/toolkit/domain/ids.ts"),
      import("../skills/dispatch/scripts/toolkit/review-state.ts"),
      import("../skills/dispatch/scripts/toolkit/domain/prompt.ts"),
      import("../skills/dispatch/scripts/toolkit/prompts.ts"),
      import("../skills/dispatch/scripts/toolkit/ledger.ts"),
    ]
  );

  return { cli, session, ids, state, prompt, prompts, ledger };
};

export type Toolkit = Awaited<ReturnType<typeof loadToolkit>>;

/** Git answers for the test-cleanup and fix-review-lite renders: a HEAD past the opening base, one changed code path and the fixed plan diff. */
const fixtureGit: GitDeps["run"] = async (argv) => {
  await Promise.resolve();

  if (argv[1] === "ls-files") {
    return { exit: 0, stdout: "", stderr: "" };
  }

  if (argv[1] === "rev-parse") {
    return { exit: 0, stdout: `${"b".repeat(40)}\n`, stderr: "" };
  }

  if (argv[1] === "diff" && argv.includes("--name-only")) {
    return { exit: 0, stdout: "src/fixture.ts\0", stderr: "" };
  }

  if (argv[1] === "diff") {
    return { exit: 1, stdout: FIXTURE.diff, stderr: "" };
  }

  throw new Error(`Unexpected Git call: ${argv.join(" ")}`);
};

const isConfigFile = (file: string, skillRoot: string) =>
  path.dirname(file) === skillRoot &&
  CONFIG_CANDIDATES.some((name) => name === path.basename(file));

// NOTE: `scripts/` stays out of the copy: briefs only name its paths and never read it.
const copySkillRoot = (source: string, target: string, config: string) => {
  fs.cpSync(source, target, {
    recursive: true,
    filter: (file) =>
      !isConfigFile(file, source) && file !== path.join(source, "scripts"),
  });

  fs.writeFileSync(path.join(target, "config.jsonc"), config);
};

const writeJson = (file: string, value: unknown) => {
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
};

/** `--json` values of a toolkit action. */
export const toolkitValues = (value: unknown) => [
  "--json",
  JSON.stringify(value),
];

// SECTION: Portable text

export interface PathRoot {
  root: string;
  placeholder: string;
}

// Ends a path run inside prose: whitespace, quotes, the backtick and list punctuation.
const PATH_END = String.raw`\s"'<>|*?()\[\]{},;` + String.fromCodePoint(96);

const escapeRegExp = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

/** CRLF becomes LF; each root becomes its placeholder and the separators of the path run after it become `/`. Other backslashes stay. */
export const portableText = (text: string, roots: readonly PathRoot[]) => {
  let normalized = text.replaceAll("\r\n", "\n");

  // Longest roots first: the skill root sits inside the repository root.
  for (const { root, placeholder } of roots.toSorted(
    (a, b) => b.root.length - a.root.length
  )) {
    const prefix = root
      .replace(/[\\/]+$/u, "")
      .split(/[\\/]+/u)
      .map(escapeRegExp)
      .join(String.raw`[\\/]+`);

    // A prefix must end at a path boundary, so a sibling such as `<root>-other` stays.
    const pattern = new RegExp(
      String.raw`${prefix}(?:(?<rest>[\\/][^${PATH_END}]*)|(?![\w.-]))`,
      process.platform === "win32" ? "giu" : "gu"
    );

    normalized = normalized.replaceAll(
      pattern,
      (_match: string, rest: string | undefined) =>
        placeholder + (rest ?? "").replaceAll("\\", "/")
    );
  }

  return normalized;
};

const RED_CAPTURE_LINE = /^- \S+: `node .* (?<payload>[\w-]+)`$/u;

/** Applies the path roots to each string value of every RED capture payload and re-encodes it, so no machine path hides in base64url. */
const portablePayloads = (text: string, roots: readonly PathRoot[]) =>
  text
    .split("\n")
    .map((line, index) => {
      const payload = RED_CAPTURE_LINE.exec(line)?.groups?.["payload"];

      if (payload === undefined) {
        return line;
      }

      let data: unknown;

      try {
        data = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8"));
      } catch (error) {
        throw new Error(
          `Line ${index + 1}: RED capture payload does not decode to JSON`,
          { cause: error }
        );
      }

      if (!isRecord(data)) {
        throw new Error(`Line ${index + 1}: RED capture payload is no object`);
      }

      const portable = Object.fromEntries(
        Object.entries(data).map(([key, value]) => [
          key,
          typeof value === "string" ? portableText(value, roots) : value,
        ])
      );

      return line.replace(
        payload,
        Buffer.from(JSON.stringify(portable), "utf-8").toString("base64url")
      );
    })
    .join("\n");

const tag = (root: string, placeholder: string): PathRoot[] =>
  [...new Set([root, fs.realpathSync.native(root)])].map((candidate) => ({
    root: candidate,
    placeholder,
  }));

// SECTION: Sessions

export interface Layout {
  skillRoot: string;
  repo: string;
  session: string;
  designSession: string;
  taskWorktree: string;
  integration: string;
  specPath: string;
  planPath: string;
  designPath: string;
  incrementDesignPath: string;
}

const layoutOf = (fixtureRoot: string): Layout => {
  const repo = path.join(fixtureRoot, "repo");
  const sessions = path.join(repo, ...SESSION_ROOT.split("/"));
  const session = path.join(sessions, SESSION_FOLDER);
  const worktrees = statePath(session, "worktrees");

  return {
    skillRoot: path.join(fixtureRoot, "skill"),
    repo,
    session,
    designSession: path.join(sessions, DESIGN_SESSION_FOLDER),
    taskWorktree: path.join(worktrees, `${FIXTURE.task}-1`),
    integration: path.join(worktrees, "integration"),
    specPath: path.join(repo, FIXTURE.specFile),
    planPath: path.join(repo, FIXTURE.planFile),
    designPath: path.join(repo, FIXTURE.designFile),
    incrementDesignPath: path.join(repo, FIXTURE.orchestrator.designFile),
  };
};

const writeSession = (
  layout: Layout,
  session: string,
  folderName: string,
  sessionId: string,
  records: readonly object[]
) => {
  writeJson(path.join(session, "manifest.json"), {
    schemaVersion: 1,
    folderName,
    sessionId,
    safeSessionId: sessionId,
    repositoryRoot: canonicalRepositoryRoot(layout.repo),
    sessionTitle: "brief golden fixture",
    createdAt: FIXTURE.at,
    lastUsedAt: FIXTURE.at,
    location: "workspace",
  });

  fs.writeFileSync(
    path.join(session, "ledger.jsonl"),
    `${records
      .map((entry, index) =>
        JSON.stringify({
          seq: index + 1,
          at: FIXTURE.at,
          key: `record-${index + 1}`,
          by: "orchestrator",
          ...entry,
        })
      )
      .join("\n")}\n`
  );
};

/** Writes the artifacts, manifest, one completed plan-review round and the ledger that opens the writer gate. */
const seedSession = (layout: Layout, kit: Toolkit) => {
  const { repo, session, specPath, planPath, designPath } = layout;

  fs.mkdirSync(layout.integration, { recursive: true });
  fs.mkdirSync(layout.taskWorktree, { recursive: true });
  fs.writeFileSync(specPath, FIXTURE.spec);
  fs.writeFileSync(planPath, FIXTURE.plan);
  fs.writeFileSync(designPath, FIXTURE.design);

  const hashes = kit.ledger.currentHashes(repo, {
    spec: FIXTURE.specFile,
    plan: FIXTURE.planFile,
    design: FIXTURE.designFile,
  });

  // The fix-review-lite brief needs one completed round whose only finding is accepted.
  const review = kit.ids.reviewId("plan", planPath);
  const reviewDir = kit.state.reviewDirectory(session, review);
  const roundDir = kit.state.reviewRoundDirectory(reviewDir, 1);
  fs.mkdirSync(roundDir, { recursive: true });

  writeJson(kit.state.reviewRoundFile(roundDir), {
    artifactPath: planPath,
    spec: { path: specPath, hash: hashes.spec },
  });

  writeJson(kit.state.reviewFindingsFile(roundDir), {
    findings: [
      {
        id: FIXTURE.round.findingId,
        severity: FIXTURE.round.severity,
        locus: FIXTURE.round.locus,
        defect: FIXTURE.round.defect,
        proposedFix: FIXTURE.round.proposedFix,
      },
    ],
  });

  fs.writeFileSync(
    kit.state.reviewerInputPath(reviewDir, 1),
    FIXTURE.round.input
  );

  writeSession(
    layout,
    session,
    SESSION_FOLDER,
    "brief-golden",
    goldenLedgerRecords(
      {
        spec: hashes.spec ?? "",
        plan: hashes.plan ?? "",
        design: hashes.design ?? "",
      },
      review,
      repo
    )
  );
};

/** Writes the design session of the child orchestrator brief: the increment design, a completed increment's walkthrough and the increment folders. */
const seedDesignSession = (layout: Layout, kit: Toolkit) => {
  const { repo, designSession, incrementDesignPath } = layout;
  const { designFile, rows, walkthroughFile } = FIXTURE.orchestrator;

  fs.mkdirSync(designSession, { recursive: true });
  fs.mkdirSync(path.dirname(path.join(repo, walkthroughFile)), {
    recursive: true,
  });
  fs.writeFileSync(path.join(repo, walkthroughFile), "I01 done\n");
  fs.writeFileSync(incrementDesignPath, incrementDesignSource(rows));

  for (const [id] of rows) {
    fs.mkdirSync(path.join(repo, goldenIncrementFolder(id)), {
      recursive: true,
    });
  }

  const hashes = kit.ledger.currentHashes(repo, {
    spec: FIXTURE.specFile,
    design: designFile,
  });

  writeSession(
    layout,
    designSession,
    DESIGN_SESSION_FOLDER,
    "brief-design",
    goldenDesignRecords({
      spec: hashes.spec ?? "",
      design: hashes.design ?? "",
    })
  );
};

// SECTION: Renders

export type BriefRunner = (
  argv: readonly string[],
  key: "path" | "briefPath",
  session?: string
) => Promise<string>;

/** Runs one toolkit action through `main` and reads the file that the result names under `key`. */
const briefRunner = (
  layout: Layout,
  kit: Toolkit,
  run: GitDeps["run"]
): BriefRunner => {
  const lines: string[] = [];

  const deps: CliDeps = {
    delegate: unused,
    modes: () => [],
    orchestrator: { platform: FIXTURE.host, model: null },
    liveness: {},
    run,
    stdout: (line) => {
      lines.push(line);
    },
    env: {},
    clock: () => 0,
    sleep: unused,
    pid: 1,
    host: "brief-golden",
    isAlive: () => false,
    skillRoot: layout.skillRoot,
    hostOs: FIXTURE.hostOs,
  };

  return async (argv, key, session = layout.session) => {
    const action = argv.slice(0, 2).join(" ");
    lines.length = 0;

    const exit = await kit.cli.main(
      [...argv, "--session", session, "--host", FIXTURE.host],
      deps
    );

    const out: unknown = JSON.parse(lines.join("").trim());

    if (exit !== 0 || !isRecord(out) || typeof out["path"] !== "string") {
      throw new Error(`${action} refused: ${lines.join("").trim()}`);
    }

    const value: unknown = JSON.parse(fs.readFileSync(out["path"], "utf-8"));
    const file = isRecord(value) ? value[key] : undefined;

    if (typeof file !== "string") {
      throw new TypeError(`${action} returned no ${key}`);
    }

    return fs.readFileSync(file, "utf-8");
  };
};

export interface BriefFixture {
  layout: Layout;
  kit: Toolkit;
  brief: BriefRunner;
}

/** The renders both consumers share, each through its production entry point. */
export const briefRenders = ({
  layout,
  kit,
  brief,
}: BriefFixture): BriefRender[] => {
  const { skillRoot, integration } = layout;
  const { questions, objective } = FIXTURE.explorer;

  const onIntegration = (
    name: string,
    render: () => Promise<string> | string
  ): BriefRender => ({ name, worktree: integration, render });

  const spec = {
    path: layout.specPath,
    hash:
      kit.ledger.currentHashes(layout.repo, { spec: FIXTURE.specFile }).spec ??
      "",
  };

  const review = (
    kind: "code" | "plan" | "design",
    artifact: string,
    extra: { planPath?: string; taskSummary?: string } = {}
  ) =>
    onIntegration(`review-${kind}`, () =>
      kit.prompts.reviewPrompt(kind, {
        skillRoot,
        spec,
        artifact,
        ...extra,
        scope: REVIEW_PROMPT_INPUTS[kind]["Review Scope"] ?? "",
        turnTarget: Number(REVIEW_PROMPT_INPUTS[kind]["Tool Turn Budget"]),
        round: 1,
      })
    );

  return [
    onIntegration("host", () =>
      kit.session.renderHostBrief(FIXTURE.host, {
        skillRoot,
        hostOs: FIXTURE.hostOs,
      })
    ),
    {
      name: "writer",
      worktree: layout.taskWorktree,
      render: async () =>
        await brief(["brief", "render", FIXTURE.task], "path"),
    },
    onIntegration(
      "explorer-map",
      async () =>
        await brief(
          [
            "brief",
            "explorer",
            ...toolkitValues({
              objective,
              questions,
              outputPath: path.join(layout.repo, FIXTURE.explorer.mapFile),
            }),
          ],
          "briefPath"
        )
    ),
    onIntegration(
      "explorer-research",
      async () =>
        await brief(
          ["brief", "explorer", ...toolkitValues({ objective, questions })],
          "briefPath"
        )
    ),
    onIntegration(
      "child-orchestrator",
      async () =>
        await brief(
          [
            "brief",
            "orchestrator",
            "--increment",
            FIXTURE.orchestrator.increment,
            "--parent-model-effort",
            FIXTURE.orchestrator.parentModelEffort,
          ],
          "briefPath",
          layout.designSession
        )
    ),
    onIntegration(
      "test-cleanup",
      async () => await brief(["brief", "test-cleanup"], "briefPath")
    ),
    onIntegration(
      "verifier",
      async () =>
        await brief(
          [
            "brief",
            "verifier",
            ...toolkitValues({
              checkoutPath: integration,
              base: FIXTURE.commit,
              specPath: layout.specPath,
              cycle: FIXTURE.verifier.cycle,
              focus: FIXTURE.verifier.focus,
            }),
          ],
          "briefPath"
        )
    ),
    onIntegration(
      "fix-review-lite",
      async () =>
        await brief(["brief", "fix-review-lite", layout.planPath], "briefPath")
    ),
    onIntegration("delegate", () =>
      kit.prompt.delegatePrompt(
        FIXTURE.delegate.question,
        FIXTURE.delegate.context
      )
    ),
    review("code", "integration", {
      planPath: layout.planPath,
      taskSummary: REVIEW_PROMPT_INPUTS.code["Task Summary"] ?? "",
    }),
    review("plan", layout.planPath),
    review("design", layout.designPath),
  ];
};

/** Renders in order, since renders share one ledger and briefs folder; each text keeps its raw and portable form. */
export const renderAll = async (
  { layout }: BriefFixture,
  renders: readonly BriefRender[]
) => {
  const rendered: RenderedBrief[] = [];

  for (const { name, worktree, render } of renders) {
    let text: string;

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- renders run in order: they share one session ledger and briefs folder.
      text = await render();
    } catch (error) {
      throw new Error(
        `${name}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }

    const roots = [
      ...tag(layout.skillRoot, "<skill-root>"),
      ...tag(layout.repo, "<repo>"),
      ...tag(layout.session, "<session>"),
      ...tag(layout.designSession, "<design-session>"),
      ...tag(worktree, "<worktree>"),
    ];

    rendered.push({
      name,
      text,
      portable: portablePayloads(portableText(text, roots), roots),
    });
  }

  return rendered;
};

/** Seeds a throwaway fixture, runs `body` on it and removes it, even when `body` fails. */
export const withBriefFixture = async <T>(
  options: BriefFixtureOptions,
  body: (fixture: BriefFixture) => Promise<T>
): Promise<T> => {
  const created = fs.mkdtempSync(
    path.join(options.fixtureParent ?? os.tmpdir(), "brief-fixture-")
  );

  try {
    // NOTE: the real path matches the paths the renderers resolve (Windows short names, macOS /var).
    const layout = layoutOf(fs.realpathSync.native(created));
    const kit = await loadToolkit();

    copySkillRoot(
      options.skillRoot,
      layout.skillRoot,
      fixedConfig(options.diagnostics)
    );
    seedSession(layout, kit);
    seedDesignSession(layout, kit);

    return await body({
      layout,
      kit,
      brief: briefRunner(layout, kit, options.run ?? fixtureGit),
    });
  } finally {
    fs.rmSync(created, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  }
};
