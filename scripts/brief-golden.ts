import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONFIG_CANDIDATES,
  isRecord,
} from "../skills/dispatch/scripts/lib/config.ts";
import { canonicalRepositoryRoot } from "../skills/dispatch/scripts/lib/session.ts";
import type { CliDeps } from "../skills/dispatch/scripts/toolkit/cli.ts";
import type { GitDeps } from "../skills/dispatch/scripts/toolkit/git.ts";
import {
  BRIEF_GOLDEN_INPUTS as FIXTURE,
  goldenDesignRecords,
  goldenIncrementFolder,
  goldenLedgerRecords,
  incrementDesignSource,
} from "../tests/fixtures/brief-golden-inputs.ts";
import { REVIEW_PROMPT_INPUTS } from "../tests/fixtures/review-prompt-inputs.ts";
import { portableText } from "./path-bytes.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

export const BRIEF_GOLDEN_DIR = path.join(
  REPO_ROOT,
  "tests",
  "fixtures",
  "brief-golden"
);

const REGENERATE = "run npm run maintain";
const SESSION_FOLDER = "20260101T0000Z-brief-golden";
const DESIGN_SESSION_FOLDER = "20260101T0001Z-brief-golden-design";

// NOTE: renderers read `config.local.jsonc` before `config.jsonc`, and the first is git-ignored, so a golden reads this fixed config instead; diagnostics are on so the host and child-orchestrator goldens show their fullest variant.
const FIXED_CONFIG = JSON.stringify({
  diagnostics: true,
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

export interface BriefGoldenOptions {
  /** Directory that holds the throwaway fixture; defaults to the OS temp directory. */
  fixtureParent?: string;
  /** Skill tree that the fixture copies; defaults to this checkout's. Its config files never reach a render. */
  skillRoot?: string;
}

interface Render {
  name: string;
  /** Checkout the brief names; its placeholder is `<worktree>`. */
  worktree: string;
  render: () => Promise<string> | string;
}

// SECTION: Fixture toolkit

const unused = (): never => {
  throw new Error("Brief goldens run no delegate, probe or process");
};

const loadToolkit = async () => {
  const [cli, entry, confirmations, state, prompt, ledger] = await Promise.all([
    import("../skills/dispatch/scripts/toolkit/cli.ts"),
    import("../skills/dispatch/scripts/dispatch.ts"),
    import("../skills/dispatch/scripts/toolkit/confirmations.ts"),
    import("../skills/dispatch/scripts/toolkit/review-state.ts"),
    import("../skills/dispatch/scripts/toolkit/domain/prompt.ts"),
    import("../skills/dispatch/scripts/toolkit/ledger.ts"),
  ]);

  return { cli, entry, confirmations, state, prompt, ledger };
};

type Toolkit = Awaited<ReturnType<typeof loadToolkit>>;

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
const copySkillRoot = (source: string, target: string) => {
  fs.cpSync(source, target, {
    recursive: true,
    filter: (file) =>
      !isConfigFile(file, source) && file !== path.join(source, "scripts"),
  });

  fs.writeFileSync(path.join(target, "config.jsonc"), FIXED_CONFIG);
};

const writeJson = (file: string, value: unknown) => {
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
};

const toolkitValues = (value: unknown) => ["--json", JSON.stringify(value)];

// SECTION: Portable text

interface PathRoot {
  root: string;
  placeholder: string;
}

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

const portableBrief = (text: string, roots: readonly PathRoot[]) =>
  portablePayloads(portableText(text, roots), roots);

const tag = (root: string, placeholder: string): PathRoot[] =>
  [...new Set([root, fs.realpathSync.native(root)])].map((candidate) => ({
    root: candidate,
    placeholder,
  }));

// SECTION: Renders

interface Layout {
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

  const session = path.join(
    repo,
    ".scratch",
    "dispatch-skills",
    SESSION_FOLDER
  );

  const worktrees = path.join(session, ".state", "worktrees");

  return {
    skillRoot: path.join(fixtureRoot, "skill"),
    repo,
    session,
    designSession: path.join(
      repo,
      ".scratch",
      "dispatch-skills",
      DESIGN_SESSION_FOLDER
    ),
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
  const review = kit.confirmations.reviewId("plan", planPath);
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
    path.join(reviewDir, "round-1.input.md"),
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

/** Runs one toolkit action through `main` and reads the file that the result names under `key`. */
const briefRunner = (layout: Layout, kit: Toolkit) => {
  const lines: string[] = [];

  const deps: CliDeps = {
    delegate: unused,
    modes: () => [],
    orchestrator: { platform: FIXTURE.host, model: null },
    liveness: {},
    run: fixtureGit,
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

  return async (
    argv: readonly string[],
    key: "path" | "briefPath",
    session = layout.session
  ) => {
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

const readReference = (skillRoot: string, relative: string) =>
  fs.readFileSync(path.join(skillRoot, "references", relative), "utf-8");

// NOTE: the review goldens keep the shape their byte-budget tests pin: the template filled with the fixed inputs and empty rereview and preregister sections.
const reviewPrompt = (
  kit: Toolkit,
  skillRoot: string,
  kind: keyof typeof REVIEW_PROMPT_INPUTS
) => {
  const read = (relative: string) => readReference(skillRoot, relative);

  const { variables, template } = kit.prompt.assembleTemplate(
    read("templates/review-prompt.md"),
    read(`templates/review-prompt-${kind}.md`),
    undefined,
    [
      kit.prompt.qualityBar(
        read("templates/quality-bar.md"),
        kind,
        0,
        read("spec-stage.md")
      ),
      read("templates/review-severity.md"),
      "## rereview\n",
      "## preregister\n",
    ]
  );

  return `${kit.prompt.fillTemplate(template, variables, REVIEW_PROMPT_INPUTS[kind])}\n`;
};

/** Lists each golden with the production renderer that builds it; renders run in order, since they share one ledger and briefs folder. */
const rendersOf = (layout: Layout, kit: Toolkit): Render[] => {
  const brief = briefRunner(layout, kit);
  const { skillRoot, integration } = layout;
  const { questions, objective } = FIXTURE.explorer;

  const onIntegration = (
    name: string,
    render: () => Promise<string> | string
  ): Render => ({ name, worktree: integration, render });

  return [
    onIntegration("host", () =>
      kit.entry.renderHostBrief(FIXTURE.host, {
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
    ...(["code", "plan", "design"] as const).map((kind) =>
      onIntegration(`review-${kind}`, () => reviewPrompt(kit, skillRoot, kind))
    ),
  ];
};

/** Renders every brief type from the fixed inputs in a throwaway session and removes it; maps file name to portable text. */
export const renderBriefGoldens = async (options: BriefGoldenOptions = {}) => {
  const created = fs.mkdtempSync(
    path.join(options.fixtureParent ?? os.tmpdir(), "brief-golden-")
  );

  try {
    // NOTE: the real path matches the paths the renderers resolve (Windows short names, macOS /var).
    const layout = layoutOf(fs.realpathSync.native(created));
    const kit = await loadToolkit();

    copySkillRoot(
      options.skillRoot ?? path.join(REPO_ROOT, "skills", "dispatch"),
      layout.skillRoot
    );

    seedSession(layout, kit);
    seedDesignSession(layout, kit);

    const goldens = new Map<string, string>();

    for (const { name, worktree, render } of rendersOf(layout, kit)) {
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

      goldens.set(
        `${name}.md`,
        portableBrief(text, [
          ...tag(layout.skillRoot, "<skill-root>"),
          ...tag(layout.repo, "<repo>"),
          ...tag(layout.session, "<session>"),
          ...tag(layout.designSession, "<design-session>"),
          ...tag(worktree, "<worktree>"),
        ])
      );
    }

    return goldens;
  } finally {
    fs.rmSync(created, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  }
};

// SECTION: Golden files

const goldenLabel = (dir: string, name: string) =>
  path.relative(REPO_ROOT, path.join(dir, name)).replaceAll("\\", "/");

/** One message per golden that differs, is missing or has no render; each names the regenerate command. */
export const compareBriefGoldens = (
  dir: string,
  rendered: ReadonlyMap<string, string>
) => {
  const errors: string[] = [];

  for (const [name, text] of rendered) {
    const file = path.join(dir, name);

    if (!fs.existsSync(file)) {
      errors.push(`${goldenLabel(dir, name)}: golden missing; ${REGENERATE}`);
    } else if (fs.readFileSync(file, "utf-8") !== text) {
      errors.push(
        `${goldenLabel(dir, name)}: golden differs from the render; ${REGENERATE}`
      );
    }
  }

  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!rendered.has(name)) {
        errors.push(
          `${goldenLabel(dir, name)}: unexpected file, no brief type renders it; ${REGENERATE}`
        );
      }
    }
  }

  return errors;
};

/** Replaces the directory content with the renders. */
export const writeBriefGoldens = (
  dir: string,
  rendered: ReadonlyMap<string, string>
) => {
  fs.mkdirSync(dir, { recursive: true });

  for (const name of fs.readdirSync(dir)) {
    if (!rendered.has(name)) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  }

  for (const [name, text] of rendered) {
    fs.writeFileSync(path.join(dir, name), text);
  }
};

/** Checks the goldens, or rewrites them in generation mode; returns the errors. */
export const briefGolden = async (check: boolean, dir = BRIEF_GOLDEN_DIR) => {
  const rendered = await renderBriefGoldens();

  if (check) {
    return compareBriefGoldens(dir, rendered);
  }

  writeBriefGoldens(dir, rendered);

  return [];
};
