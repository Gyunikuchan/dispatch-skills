import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";

import { main as dispatchMain } from "../../../skills/dispatch/scripts/dispatch.ts";
import type { ProviderId } from "../../../skills/dispatch/scripts/providers/types.ts";
import { taskMarkdown } from "../../../skills/dispatch/scripts/toolkit/brief.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  parsePlan,
  selectTaskBrief,
} from "../../../skills/dispatch/scripts/toolkit/domain/plan.ts";
import { qualityCriteria } from "../../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import {
  appendRecord,
  currentHashes,
  foldLedger,
  latest,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { defined } from "../../helpers/guards.ts";
import {
  anything,
  listOf,
  nullable,
  numeric,
  optional,
  parseJson,
  readJson,
  withFields,
  text,
} from "./helpers/json.ts";
import type { JsonObject } from "./helpers/json.ts";
import { copyDelegationSources, sessionFixture } from "./helpers/session.ts";

const PLAN = `# Scoped work
Shared gated context 日本語.
## Task Map
| ID | Title | Outcome | Prerequisites | Criteria |
| --- | --- | --- | --- | --- |
| T1 | First | First works | none | SC1 |
| T2 | Second | Second works | T1 | SC2 |
## Proposed Changes
### T1 — First
- Constraints: Preserve the first invariant.
#### [NEW] src/first.ts
- Purpose: First implementation detail.
### T2 — Second
#### [NEW] src/second.ts
- Purpose: Private second detail.
## Success Criteria
- [SC1] First works
  - Changes: src/first.ts
  - Tests: src/first.ts
  - Check: \`node first-check\`
  - RED: \`node first-red\`
  - Evidence: red
- [SC2] Second works
  - Changes: src/second.ts
  - Check: \`node second-check\`
  - Evidence: check
## Verification Plan
### Automated Tests
- \`node first-check\`
- \`node second-check\`
- \`node contract-check\`
`;

const CAPTURE_PLAN = PLAN.replace(
  "#### [NEW] src/first.ts\n- Purpose: First implementation detail.",
  "#### [NEW] src/first.ts\n- Purpose: First implementation detail.\n#### [NEW] `tests/with space.test.ts`\n- Purpose: Exercise command capture."
).replace(
  "  - Changes: src/first.ts\n  - Tests: src/first.ts\n  - Check: `node first-check`\n  - RED: `node first-red`\n",
  "  - Changes: src/first.ts, `tests/with space.test.ts`\n  - Tests: `tests/with space.test.ts`\n  - Check: `node first-check`\n  - RED: `node first-red {files}`\n"
);

/** Rendered brief paths use `/` on every platform. */
const slash = (value: string) => value.split(path.sep).join("/");

const sharedFixture = sessionFixture({ memory: true });
const bindings = new Map<boolean, string>();
const cachedHashes = new Map<boolean, ReturnType<typeof currentHashes>>();
const tornPath = path.join(sharedFixture.session, "ledger.torn-1.jsonl");
const designPath = path.join(sharedFixture.root, "strategy.design.md");
const ledgerPath = path.join(sharedFixture.session, "ledger.jsonl");

sharedFixture.artifact(
  "mission.spec.md",
  "# Mission\n## Requirements\n### REQ-1 — Works\n"
);

let cachedQuality: string | null = null;

const getQuality = (root: string) =>
  (cachedQuality ??= fs.readFileSync(
    path.join(root, "references/templates/quality-bar.md"),
    "utf-8"
  ));

let cachedWriterTemplate: string | null = null;

const getWriterTemplate = (root: string) =>
  (cachedWriterTemplate ??= fs.readFileSync(
    path.join(root, "references/templates/writer-brief.md"),
    "utf-8"
  ));

after(() => {
  sharedFixture.cleanup();
});

const fixture = async (design = false, source = PLAN) => {
  const f = { ...sharedFixture, cleanup: () => {} };

  // Reset scenario state while retaining the same physical session and templates.
  if (fs.existsSync(tornPath)) {
    fs.unlinkSync(tornPath);
  }

  if (design) {
    if (!fs.existsSync(designPath)) {
      f.artifact("strategy.design.md", "# Strategy\n");
    }
  } else if (fs.existsSync(designPath)) {
    fs.unlinkSync(designPath);
  }

  delete f.deps.hook;
  f.lines.length = 0;
  const planPath = f.artifact("work.plan.md", source);
  const binding = bindings.get(design);
  let key = (binding ?? "").length > 0 ? 2 : 0;
  let lastSeq = key;

  const add = async (
    kind: string,
    data: JsonObject,
    extra: JsonObject = {}
  ) => {
    await Promise.resolve();
    // A tool append (the verifier brief record) moves the ledger past the counter.
    lastSeq = Math.max(lastSeq, foldLedger(f.session).lastSeq) + 1;

    const record = {
      seq: lastSeq,
      at: new Date(f.deps.clock()).toISOString(),
      kind,
      key: `record-${(key += 1) - 1}`,
      by: "orchestrator",
      data,
      ...extra,
    };

    fs.appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`);

    return record;
  };

  if ((binding ?? "").length > 0) {
    fs.writeFileSync(ledgerPath, defined(binding));
    key = 2;
  } else {
    if (fs.existsSync(ledgerPath)) {
      fs.unlinkSync(ledgerPath);
    }

    await add("bind", {
      spec: "mission.spec.md",
      plan: "work.plan.md",
      ...(design && { design: "strategy.design.md" }),
    });
    await add(
      "confirm",
      { spec: currentHashes(f.root, { spec: "mission.spec.md" }).spec },
      { by: "user", quote: "Approved" }
    );
    bindings.set(design, fs.readFileSync(ledgerPath, "utf-8"));
  }

  let hashes = source === PLAN ? cachedHashes.get(design) : undefined;

  if (!hashes) {
    hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));

    if (source === PLAN) {
      cachedHashes.set(design, hashes);
    }
  }

  const approve = async () =>
    await add("approval", hashes, { by: "user", quote: "Approved" });

  const launch = async (task = "T1") =>
    await add("writer", {
      phase: "launched",
      task,
      path: `.state/worktrees/${task}-1`,
      base: {
        commit: "a".repeat(40),
        taskSection: `sha256:${"b".repeat(64)}`,
        seq: 1,
      },
    });

  let processes = 0;
  f.deps.run = async () => {
    await Promise.resolve();
    processes += 1;

    throw new Error("Brief must not run Git");
  };

  /** Opens an integration whose stubbed Git reports one code path, so `brief test-cleanup` classifies and renders. */
  const openIntegration = async (changed = ["src/file.ts"]) => {
    fs.mkdirSync(path.join(f.session, ".state/worktrees/integration"), {
      recursive: true,
    });

    await add(
      "integrate",
      {
        phase: "opened",
        path: ".state/worktrees/integration",
        branch: "dispatch/test/integration",
        base: "a".repeat(40),
        dest: { path: f.root, branch: "main" },
      },
      { by: "tool" }
    );

    f.deps.run = async (argv) => {
      await Promise.resolve();

      return {
        exit: 0,
        stdout: argv.includes("rev-parse")
          ? `${"b".repeat(40)}\n`
          : changed.map((file) => `${file}\0`).join(""),
        stderr: "",
      };
    };
  };

  const call = async (level?: string, task = "T1") => {
    f.lines.length = 0;

    const host =
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      (f.deps.orchestrator as { platform: string } | null)?.platform ?? "codex";

    const exit = await main(
      [
        "brief",
        "render",
        task,
        "--session",
        f.session,
        "--host",
        host,
        ...((level ?? "").length > 0 ? ["--level", defined(level)] : []),
      ],
      f.deps
    );

    assert.equal(processes, 0);
    const output = f.output();

    return {
      exit,
      output,
      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      value:
        (output.path ?? "").length > 0
          ? JSON.parse(fs.readFileSync(defined(output.path), "utf-8"))
          : null,
    };
  };

  return {
    ...f,
    planPath,
    hashes,
    add,
    approve,
    launch,
    openIntegration,
    call,
  };
};

const captureSection = (brief: string) => {
  const marker = "## RED capture commands\n";
  const start = brief.indexOf(marker);
  assert.notEqual(start, -1, "brief includes the RED capture section");

  return defined(
    brief.slice(start + marker.length).split(/\n## /u, 1)[0]
  ).trim();
};

const captureCommand = (section: string) => {
  const match = /`(?<g1>node [^`]+)`/u.exec(section);
  assert.ok(match, "applicable RED criterion has a runnable capture command");

  return defined(match[1]);
};

const captureDataCheck = withFields({
  command: text,
  cwd: text,
  logDir: text,
  criterion: text,
});

const captureData = (command: string) => {
  const match = /(?<g2>[A-Za-z0-9_-]+)$/u.exec(command);
  assert.ok(match, "outer command ends with a base64url payload");
  const [, payload] = match;
  assert.ok((payload ?? "").length > 0);

  return {
    data: parseJson(
      Buffer.from(defined(payload), "base64url").toString("utf-8"),
      captureDataCheck
    ),
  };
};

/** Shared completeness properties for a rendered brief file: byte count, no placeholders, summary names the path. */
const assertCompleteBrief = (
  brief: string,
  value: { bytes: number; briefPath: string },
  summary: string,
  texts: string[]
) => {
  assert.equal(value.bytes, Buffer.byteLength(brief));
  assert.doesNotMatch(brief, /\{\{\w+\}\}/u);
  assert.doesNotMatch(brief, /\]\(/u);

  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  for (const text of texts) {
    assert.ok(brief.includes(text), text);
  }

  assert.ok(summary.includes(value.briefPath));
};

describe("writer brief", () => {
  test("approval chain and open launch govern rendering without Git", async () => {
    const f = await fixture();

    try {
      const missing = await f.call("low");
      assert.equal(missing.exit, 4);
      assert.equal(missing.output.reason, "missing-approval");
      await f.approve();
      await f.add("level", { level: "medium" });
      // oxlint-disable-next-line eslint/no-useless-call -- f.call is the fixture invocation method, not Function.prototype.call
      const unknown = await f.call(undefined, "UNKNOWN");
      assert.equal(unknown.exit, 1);
      assert.equal(unknown.output.reason, "invalid-input");
      const unopened = await f.call();
      assert.equal(unopened.exit, 4);
      assert.equal(unopened.output.reason, "no-open-launch");
      await f.launch();
      fs.appendFileSync(f.planPath, "\nChanged intent.\n");
      const refused = await f.call();
      assert.equal(refused.exit, 4);
      assert.equal(refused.output.reason, "unrecorded-change");
      fs.writeFileSync(f.planPath, PLAN);
      const callResult = await f.call();

      assert.equal(callResult.exit, 0);
      await f.add(
        "level",
        { level: "xhigh" },
        { by: "user", quote: "Use xhigh" }
      );
      const callResult2 = await f.call();

      assert.equal(callResult2.exit, 0);
    } finally {
      f.cleanup();
    }
  });

  // NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
  test("low level needs no approval and design is included only when bound", async () => {
    for (const design of [false, true]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const f = await fixture(design);

      try {
        const directory = path.join(f.session, "canonical inputs");
        fs.mkdirSync(directory, { recursive: true });
        const bound: Record<string, string> = {};
        const originals: Record<string, string> = {};

        for (const [kind, name] of Object.entries({
          spec: "mission.spec.md",
          plan: "work.plan.md",
          ...(design && { design: "strategy.design.md" }),
        })) {
          originals[kind] = fs.readFileSync(path.join(f.root, name), "utf-8");
          fs.writeFileSync(path.join(directory, name), originals[kind]);
          bound[kind] = path.relative(f.root, path.join(directory, name));
        }

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.add("bind", bound);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.add("level", { level: "low" });
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.launch();
        const worktree = path.join(f.session, ".state/worktrees/T1-1");
        fs.mkdirSync(worktree, { recursive: true });
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const result = await f.call();
        assert.equal(result.exit, 0);
        // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        const brief = fs.readFileSync(result.value.path, "utf-8");

        const addresses = {
          spec: /Read the governing spec whole: `(?<g3>[^`]+)`/u.exec(
            brief
          )?.[1],
          plan: /Governing plan: `(?<g4>[^`]+)`/u.exec(brief)?.[1],
          design: design
            ? /Governing design: `(?<g5>[^`]+)`/u.exec(brief)?.[1]
            : undefined,
        };

        for (const kind of ["spec", "plan", "design"] as const) {
          if (kind === "design" && !design) {
            continue;
          }

          const address = addresses[kind];
          assert.ok((address ?? "").length > 0, `${kind} read address`);
          assert.equal(
            fs.readFileSync(path.resolve(worktree, defined(address)), "utf-8"),
            originals[kind]
          );
          const hash = f.hashes[kind];
          assert.ok((hash ?? "").length > 0);
          assert.ok(brief.includes(defined(hash)));
          const boundPath = bound[kind];
          assert.ok((boundPath ?? "").length > 0);
          assert.equal(
            fs.existsSync(path.resolve(worktree, defined(boundPath))),
            false
          );
        }

        if (design) {
          assert.ok(brief.includes("strategy.design.md"));
          assert.ok(brief.includes(defined(f.hashes.design)));
          assert.ok(
            brief.includes(`mission.spec.md\` (governed hash ${f.hashes.spec})`)
          );
          assert.ok(
            brief.includes(`work.plan.md\` (governed hash ${f.hashes.plan})`)
          );
          assert.ok(
            brief.includes(
              `strategy.design.md\` (governed hash ${f.hashes.design})`
            )
          );
          assert.match(
            brief,
            // NOTE: the rendered brief must carry this template clause.
            /These are canonical governed hashes from the orchestrator; raw file SHA-256 values differ\. Do not run the dispatch toolkit\./iu
          );
        } else {
          assert.doesNotMatch(brief, /Governing design:|strategy\.design\.md/u);

          for (const rule of [
            "Shared plan context",
            "Task scope",
            "Criteria",
            "Contract commands",
            "RED capture commands",
            "embedded below",
            "Read the whole plan only when",
            "Constraints:",
            "Invariants:",
          ]) {
            assert.ok(brief.includes(rule), rule);
          }
        }
      } finally {
        f.cleanup();
      }
    }
  });

  test("records a stale lock break once before rendering without caller ledger writes or Git", async () => {
    const f = await fixture();

    try {
      await f.approve();
      await f.launch();
      const before = foldLedger(f.session);
      const lock = path.join(f.session, ".state", "lock");

      const stale = JSON.stringify({
        pid: 99,
        host: f.deps.host,
        at: "old",
        tool: "interrupted",
      });

      const ledger = path.join(f.session, "ledger.jsonl");
      fs.appendFileSync(ledger, "{torn");
      fs.writeFileSync(lock, stale);
      const callResult3 = await f.call();

      assert.equal(callResult3.exit, 0);
      assert.equal(fs.existsSync(lock), false);
      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      const after = foldLedger(f.session);
      assert.equal(after.torn, null);
      assert.equal(after.records.length, before.records.length + 1);
      assert.deepEqual(
        after.records.slice(0, before.records.length),
        before.records
      );
      const note = defined(after.records.at(-1));
      assert.equal(note.seq, before.lastSeq + 1);
      assert.equal(note.key, `stale-lock:${f.deps.host}:99:old`);
      assert.equal(note.kind, "note");
      assert.equal(note.by, "tool");
      assert.equal(
        note.data["text"],
        `Broke stale lock from pid 99 on ${f.deps.host}`
      );
      assert.equal(
        fs.readFileSync(path.join(f.session, "ledger.torn-1.jsonl"), "utf-8"),
        "{torn"
      );
    } finally {
      f.cleanup();
    }
  });

  test("gated snapshot supplies scoped context criteria quality and short report", async () => {
    const f = await fixture(false, CAPTURE_PLAN);

    try {
      await f.approve();
      await f.launch();
      f.deps.hook = (point) => {
        assert.equal(point, "brief:after-gate");
        fs.writeFileSync(
          f.planPath,
          CAPTURE_PLAN.replace(
            "node first-red {files}",
            "node poison-red {files}"
          )
        );
      };

      const result = await f.call();
      assert.equal(result.exit, 0);
      assert.equal(
        // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        result.value.path,
        path.join(f.session, ".state", "briefs", "T1-1.md")
      );
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.ok(result.output.summary.includes(result.value.path));
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      const brief = fs.readFileSync(result.value.path, "utf-8");
      const command = captureCommand(captureSection(brief));
      const payload = captureData(command);
      assert.match(payload.data.command, /node first-red/u);
      assert.doesNotMatch(payload.data.command, /node poison-red/u);

      const quotedPath =
        process.platform === "win32"
          ? '"tests/with space.test.ts"'
          : "'tests/with space.test.ts'";

      assert.equal(payload.data.criterion, "SC1");
      assert.equal(
        payload.data.logDir,
        path.join(f.session, ".state", "briefs", "T1-1.red")
      );
      assert.ok(payload.data.command.includes(quotedPath));
      assert.ok(
        !payload.data.command.includes("src/first.ts"),
        "Changes paths do not become {files}"
      );
      assert.ok(command.includes("capture.cjs"));
      assert.doesNotMatch(command, /[$%]/u);
      const quality = getQuality(f.deps.skillRoot);

      const specStage = fs.readFileSync(
        path.join(f.deps.skillRoot, "references/spec-stage.md"),
        "utf-8"
      );

      const writerQuality = qualityCriteria(quality, "writer", 0, specStage);
      assert.equal(brief.split(`## Quality\n\n${writerQuality}`).length - 1, 1);
      assert.ok(writerQuality.includes("Writer focus"));
      assert.doesNotMatch(writerQuality, /^- Prune:/mu);
      assert.ok(writerQuality.includes("document layers ("));
      // NOTE: the settled-DEC treatment rule moved out of the writer bar; writers get no ruling-adjudication directive.
      assert.doesNotMatch(writerQuality, /settled DECs, non-goals/u);

      const codeBody = defined(
        defined(quality.split("## code\n")[1]).split("\n## ")[0]
      ).trim();

      assert.ok(writerQuality.includes(codeBody));

      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      for (const text of [
        path.resolve(f.session, ".state/worktrees/T1-1"),
        "mission.spec.md",
        defined(f.hashes.spec),
        "work.plan.md",
        defined(f.hashes.plan),
        "Shared gated context 日本語.",
        "## Task Map",
        "### T1",
        "Preserve the first invariant",
        "First implementation detail",
        "SC1",
        "node first-check",
        "node first-red",
        "src/first.ts",
        "node contract-check",
        "**intent**",
        "**correctness**",
        "DONE",
        "BLOCKED",
        "NEEDS_CONTEXT",
      ]) {
        assert.ok(brief.includes(text), text);
      }

      assert.match(brief, /read.*whole/iu);
      assert.match(brief, /failing tests/iu);
      assert.match(brief, /Git write commands/u);

      for (const forbidden of [
        "poison-red",
        "### T2",
        "Private second detail",
        "node second-check",
      ]) {
        assert.ok(!brief.includes(forbidden), forbidden);
      }

      const template = getWriterTemplate(f.deps.skillRoot);

      const reportPath = path.join(
        f.session,
        ".state",
        "briefs",
        "T1-1.report.md"
      );

      const logDir = path.join(f.session, ".state", "briefs", "T1-1.red");
      assert.ok(template.includes("{{redCapture}}"));
      assert.ok(template.includes("{{reportPath}}"));
      assert.ok(template.includes("{{redLogDir}}"));
      assert.ok(brief.includes(reportPath));
      assert.ok(brief.includes(logDir));
      assert.ok(template.includes("## Observed RED failures"));
      assert.ok(brief.includes("## Observed RED failures"));
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.equal(result.value.bytes, Buffer.byteLength(brief));
    } finally {
      f.cleanup();
    }
  });

  test("RED capture commands share one bootstrap file", async () => {
    const source = CAPTURE_PLAN.replace(
      "none | SC1 |",
      "none | SC1, SC3 |"
    ).replace(
      "## Verification Plan",
      `- [SC3] Another check
  - Changes: src/first.ts
  - Tests: src/first.ts
  - Check: \`node second-check\`
  - RED: \`node second-red\`
  - Evidence: red
## Verification Plan`
    );

    const f = await fixture(false, source);

    try {
      await f.approve();
      await f.launch();
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result.output));

      const section = captureSection(
        // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        fs.readFileSync(result.value.path, "utf-8")
      );

      const commands = [...section.matchAll(/`(?<g6>node [^`]+)`/gu)].map(
        (match) => defined(match[1])
      );

      assert.equal(commands.length, 2);

      const capture = path.join(
        f.session,
        ".state",
        "briefs",
        "T1-1.red",
        "capture.cjs"
      );

      for (const command of commands) {
        assert.ok(command.includes(capture), command);
      }

      assert.doesNotMatch(section, /node -e/u);
    } finally {
      f.cleanup();
    }
  });

  test("empty test paths produce an inline diagnostic and no capture command", async () => {
    for (const item of [
      {
        source: CAPTURE_PLAN.replace(
          "  - Tests: `tests/with space.test.ts`\n",
          ""
        ),
        pattern: /no test paths/iu,
      },
      {
        source: CAPTURE_PLAN.replaceAll(
          "tests/with space.test.ts",
          "tests/bad;touch marker.test.ts"
        ),
        pattern: /tests\/bad;touch marker\.test\.ts/u,
      },
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const f = await fixture(false, item.source);

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.approve();
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.launch();
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const result = await f.call();
        assert.equal(result.exit, 0);

        const section = captureSection(
          // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
          fs.readFileSync(result.value.path, "utf-8")
        );

        assert.match(section, /T1/u);
        assert.match(section, /SC1/u);
        assert.match(section, item.pattern);
        assert.doesNotMatch(section, /node -e/u);
      } finally {
        f.cleanup();
      }
    }

    // Verify-only and excepted criteria leave the capture slot empty.
    for (const item of [
      { task: "T2", source: PLAN },
      {
        task: "T1",
        source: CAPTURE_PLAN.replace(
          "  - Evidence: red\n",
          "  - Evidence: red\n  - RED exception: already-satisfied\n"
        ),
      },
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const f = await fixture(false, item.source);

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.approve();
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.launch(item.task);
        // oxlint-disable-next-line eslint/no-await-in-loop, eslint/no-useless-call -- sequential fixture await via the f.call invocation method, not Function.prototype.call
        const result = await f.call(undefined, item.task);
        assert.equal(result.exit, 0);
        // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        const brief = fs.readFileSync(result.value.path, "utf-8");
        assert.equal(captureSection(brief), "");
      } finally {
        f.cleanup();
      }
    }
  });
});

// NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
test("writer brief binds plan constraints, leaves routine choices to the writer and keeps review evidence with the orchestrator", async () => {
  const f = await fixture(false, PLAN);

  try {
    await f.approve();
    await f.launch();
    const rendered = await f.call();
    assert.equal(rendered.exit, 0, JSON.stringify(rendered.output));

    const brief = fs
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      .readFileSync(rendered.value.path, "utf-8")
      .replaceAll(/\s+/gu, " ");

    // NOTE: the rendered brief carries each writer rule once; a second copy would let the rules drift.
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    for (const text of [
      // NOTE: the rendered brief must carry this template clause.
      "`Constraints:`, `Overlap:`, `Invariants:` and stated exact algorithms as binding",
      "decide routine implementation choices yourself",
      "the orchestrator runs post-integration `Evidence: review` checks",
      // NOTE: the rendered brief must carry this template clause.
      "RED command runs as written in the platform's subprocess shell",
    ]) {
      assert.equal(brief.split(text).length - 1, 1, text);
    }

    // Collapsed plan sections still contribute task behaviour and criterion fields.
    const behaviour =
      "- First returns the validated value after retrying once.";

    const collapsed = PLAN.replace(
      "### T1 — First",
      `### T1 — First\n${behaviour}`
    )
      .replace(
        "#### [NEW] src/first.ts",
        "<details>\n<summary>First files</summary>\n\n#### [NEW] src/first.ts"
      )
      .replace("### T2 — Second", "</details>\n\n### T2 — Second")
      .replace(
        "- [SC1] First works",
        "- [SC1] First works\n  <details>\n  <summary>Checks</summary>\n"
      )
      .replace("- [SC2]", "  </details>\n\n- [SC2]");

    const g = await fixture(false, collapsed);

    try {
      await g.approve();
      await g.launch();
      const collapsedRendered = await g.call();
      assert.equal(
        collapsedRendered.exit,
        0,
        JSON.stringify(collapsedRendered.output)
      );

      const collapsedBrief = fs.readFileSync(
        // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        collapsedRendered.value.path,
        "utf-8"
      );

      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      for (const text of [
        "#### [NEW] src/first.ts",
        "- Purpose: First implementation detail.",
        "  - Changes: src/first.ts",
        "  - Tests: src/first.ts",
        "  - Check: `node first-check`",
        "  - RED: `node first-red`",
        "  - Evidence: red",
      ]) {
        assert.ok(collapsedBrief.includes(text), text);
      }

      assert.equal(collapsedBrief.split(behaviour).length - 1, 1);
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("writer brief states the lead explorer rule", async () => {
  const f = await fixture(false, PLAN);
  const { orchestrator } = f.deps;

  try {
    await f.approve();
    await f.launch();
    f.deps.orchestrator = { platform: "claude", model: null };
    const result = await f.call("high");
    assert.equal(result.exit, 0, JSON.stringify(result.output));

    const brief = fs
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions
      .readFileSync(result.value.path, "utf-8")
      .replaceAll(/\s+/gu, " ");

    assert.ok(
      brief.includes(
        // NOTE: the writer brief must carry the lead rule from the delegation template.
        "An explorer launched by the orchestrator, a child orchestrator or a writer is a lead and may nest one level; a nested explorer launches nothing."
      ),
      brief
    );
  } finally {
    f.deps.orchestrator = orchestrator;
    f.cleanup();
  }
});

test("writer brief states utility tier explorer and worker rules", async () => {
  const f = await fixture(false, PLAN);
  const { skillRoot, orchestrator } = f.deps;
  const skill = path.join(f.root, "explorer-skill");
  const templates = path.join(skill, "references", "templates");
  fs.mkdirSync(templates, { recursive: true });
  fs.writeFileSync(
    path.join(templates, "writer-brief.md"),
    getWriterTemplate(skillRoot)
  );
  fs.writeFileSync(
    path.join(templates, "quality-bar.md"),
    getQuality(skillRoot)
  );
  fs.copyFileSync(
    path.join(skillRoot, "references/spec-stage.md"),
    path.join(skill, "references", "spec-stage.md")
  );
  copyDelegationSources(skill, skillRoot);
  const config = path.join(skill, "config.jsonc");

  const valid = JSON.stringify({
    reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
    utility: {
      "claude-code": {
        model: ["cheap-a", "cheap-b"],
        effort: "medium",
        "context-limit": 150_000,
      },
      "openai-codex": { model: "codex-mid", "context-limit": 300_000 },
    },
    coding: {
      claude: { low: { model: "claude-writer" } },
      "openai-codex": {
        medium: { model: "codex-mid" },
        high: { model: "codex-high", effort: "high" },
      },
    },
  });

  try {
    await f.approve();
    await f.launch();
    f.deps.skillRoot = skill;

    const render = async (host: ProviderId) => {
      f.deps.orchestrator = { platform: host, model: null };
      const result = await f.call("high");
      assert.equal(result.exit, 0, JSON.stringify(result.output));

      return (
        fs
          // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
          .readFileSync(result.value.path, "utf-8")
          .replaceAll(/\s+/gu, " ")
      );
    };

    fs.writeFileSync(config, valid);
    const claudeBrief = await render("claude");
    assert.match(
      claudeBrief,
      /Utility tier for this host — launch: model cheap-a, effort medium, else cheap-b/u
    );
    assert.match(claudeBrief, /no Git write commands and no toolkit/u);
    assert.match(claudeBrief, /research explorer/u);
    assert.match(claudeBrief, /edits no files/u);
    assert.doesNotMatch(claudeBrief, /read-only/u);
    assert.match(claudeBrief, /read files you edit yourself/u);
    assert.match(claudeBrief, /Treat replies as claims/u);
    assert.match(claudeBrief, /token limit 150,000 tokens/u);
    assert.match(claudeBrief, /reply size limit 8,192 UTF-8 bytes/u);
    assert.match(
      claudeBrief,
      // NOTE: the writer brief must carry the utility-worker rule from the delegation template.
      /utility workers on explicit disjoint paths inside your task paths, with no path shared between two running utility workers/u
    );
    assert.match(claudeBrief, /launch nothing \(no token limit\)/u);
    assert.match(claudeBrief, /inspect its delta/u);
    assert.match(claudeBrief, /run task verification yourself/u);
    assert.match(
      claudeBrief,
      // NOTE: the writer brief must carry the clarifier from the two-writer rule of the delegation template.
      /A utility worker under a writer is not a second writer/u
    );
    // NOTE: the writer's host section holds the launch paragraph only; it names no host file to read.
    assert.match(claudeBrief, /Set the Agent tool's `model` and `effort`/u);
    assert.doesNotMatch(claudeBrief, /Read .*hosts/u);
    assert.doesNotMatch(claudeBrief, /sandbox\.excludedCommands/u);

    const codexBrief = await render("codex");
    assert.match(codexBrief, /launch: model codex-mid, no effort set/u);
    assert.match(codexBrief, /token limit 300,000 tokens/u);

    const copilotBrief = await render("copilot");
    assert.match(
      copilotBrief,
      /Utility tier entry for this host is not configured; the orchestrator reports a blocker\./u
    );
    assert.doesNotMatch(copilotBrief, /Utility tier for this host/u);

    fs.writeFileSync(config, '{"unknown":true}');
    assert.match(
      await render("claude"),
      /Utility tier entry for this host is not configured; the orchestrator reports a blocker\./u
    );
    fs.writeFileSync(config, "{");
    assert.match(
      await render("claude"),
      /Utility tier entry for this host is not configured; the orchestrator reports a blocker\./u
    );
    fs.unlinkSync(config);
    assert.match(
      await render("claude"),
      /Utility tier entry for this host is not configured; the orchestrator reports a blocker\./u
    );
  } finally {
    f.deps.skillRoot = skillRoot;
    f.deps.orchestrator = orchestrator;
    f.cleanup();
  }
});

/** Skill root whose claude-code utility entry has a 150,000-token limit, with the explorer templates copied in. */
const limitSkill = (skill: string, skillRoot: string) => {
  const templates = path.join(skill, "references", "templates");
  fs.mkdirSync(templates, { recursive: true });

  for (const name of ["explorer-brief.md", "context-map.md"]) {
    fs.copyFileSync(
      path.join(skillRoot, "references", "templates", name),
      path.join(templates, name)
    );
  }

  fs.writeFileSync(
    path.join(templates, "quality-bar.md"),
    getQuality(skillRoot)
  );
  fs.copyFileSync(
    path.join(skillRoot, "references/spec-stage.md"),
    path.join(skill, "references", "spec-stage.md")
  );
  copyDelegationSources(skill, skillRoot);
  fs.writeFileSync(
    path.join(skill, "config.jsonc"),
    JSON.stringify({
      reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
      utility: {
        "claude-code": {
          model: ["cheap-a", "cheap-b"],
          effort: "medium",
          "context-limit": 150_000,
        },
        "openai-codex": { model: "codex-mid", "context-limit": 300_000 },
      },
    })
  );

  return skill;
};

describe("explorer brief", () => {
  // NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
  test("explorer map brief renders complete with no unfilled placeholder", async () => {
    const f = await fixture();

    try {
      await f.approve();

      const values = {
        objective: "Map a shared interface change.",
        questions: "- Which callers and tests cover the interface?",
        outputPath: ".scratch/session/work.spec.context.md",
      };

      const valuesPath = path.join(f.session, "explorer-values.json");
      fs.writeFileSync(valuesPath, JSON.stringify(values));
      f.lines.length = 0;

      const exit = await main(
        [
          "brief",
          "explorer",
          valuesPath,
          "--session",
          f.session,
          "--host",
          "codex",
        ],
        f.deps
      );

      assert.equal(exit, 0, JSON.stringify(f.lines));
      const output = f.output();
      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const value = JSON.parse(fs.readFileSync(defined(output.path), "utf-8"));
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.ok((value.briefPath ?? "") !== "");
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      const brief = fs.readFileSync(value.briefPath, "utf-8");
      // eslint-disable-next-line typescript/no-unsafe-argument -- test forwards the untyped fixture value under assertion; narrowing would not change assertions
      assertCompleteBrief(brief, value, output.summary, [
        values.objective,
        values.questions,
        values.outputPath,
        "lint run",
        "dispatch.ts",
        "16,384",
        "# Context map:",
        "## Not covered",
        "Host rule files:",
      ]);
      assert.match(
        brief,
        // NOTE: the rendered brief must carry this template clause.
        /^- callers and impacted tests of each changed shared helper$/mu
      );
      assert.ok(
        !brief.includes("Writer focus (task writers only"),
        "explorer quality carries no writer directive"
      );
    } finally {
      f.cleanup();
    }
  });

  // NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
  test("explorer brief states the limit and nesting rules", async () => {
    const f = await fixture();
    const { skillRoot, orchestrator } = f.deps;

    const skill = limitSkill(
      path.join(f.root, "explorer-skill-sc4"),
      skillRoot
    );

    try {
      await f.approve();
      f.deps.skillRoot = skill;

      const values = {
        objective: "Map a shared interface change.",
        questions: "- Which callers and tests cover the interface?",
        outputPath: ".scratch/session/work.spec.context.md",
      };

      const valuesPath = path.join(f.session, "explorer-values-sc4.json");
      fs.writeFileSync(valuesPath, JSON.stringify(values));
      f.lines.length = 0;

      const exit = await main(
        [
          "brief",
          "explorer",
          valuesPath,
          "--session",
          f.session,
          "--host",
          "claude",
        ],
        f.deps
      );

      assert.equal(exit, 0, JSON.stringify(f.lines));

      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const value = JSON.parse(
        fs.readFileSync(defined(f.output().path), "utf-8")
      );

      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.equal(value.kind, "map");
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.equal(value.contextLimit, 150_000);
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      const brief = fs.readFileSync(value.briefPath, "utf-8");

      // host limit and nested launch model and effort
      assert.match(brief, /150,000/u);
      assert.match(
        brief,
        /launch: model cheap-a, effort medium, else cheap-b/u
      );

      // solo and split rules with minimum size, cap and one level
      assert.match(brief, /work solo/iu);
      assert.match(
        brief,
        // NOTE: the rendered brief must carry this template clause.
        /split only when expected reading exceeds the split threshold/iu
      );
      assert.match(brief, /15 files or 60 KB/iu);
      assert.match(brief, /at most four/iu);
      assert.match(brief, /one level/iu);
      assert.match(brief, /nested explorer launches nothing/iu);

      // no-launch-tool fallback
      assert.match(
        brief,
        /no tool to launch a subagent.*do the work.*reply/isu
      );

      // partial-map and consolidation rules
      assert.match(brief, /partial map/iu);
      assert.match(brief, /consolidat/iu);
      assert.match(brief, /keep partial maps/iu);
      assert.match(brief, /Not covered/iu);

      // shared contract assignment
      assert.match(
        brief,
        /shared contract, schema or predicate.*assign one nested explorer.*objective and the covered paths/isu
      );

      // per-nested-explorer model and token report
      assert.match(
        brief,
        // NOTE: the rendered brief must carry this template clause.
        /Add the per-nested-explorer model and token report \(or `unavailable`\) to your reply\./u
      );
      assert.equal(
        brief.match(/per-nested-explorer model and token/gu)?.length,
        1
      );

      // Split threshold derives from the 150,000-token limit for map and research briefs.
      assert.match(brief, /Split threshold: 112,500 tokens\./u);
      assert.match(
        brief,
        // NOTE: the rendered brief must carry this template clause.
        /coherent single-topic work stays solo past the limit/iu
      );
      assert.match(brief, /report the expected overrun/iu);

      const splitResearchValues = path.join(
        f.session,
        "split-research-sc4.json"
      );

      fs.writeFileSync(
        splitResearchValues,
        JSON.stringify({
          objective: "Research logs.",
          questions: "- Why did step 3 fail?",
        })
      );
      f.lines.length = 0;
      assert.equal(
        await main(
          [
            "brief",
            "explorer",
            splitResearchValues,
            "--session",
            f.session,
            "--host",
            "claude",
          ],
          f.deps
        ),
        0
      );

      const splitResearchBrief = fs.readFileSync(
        // eslint-disable-next-line typescript/no-unsafe-argument -- test forwards the untyped fixture value under assertion; narrowing would not change assertions
        JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8"))
          // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
          .briefPath,
        "utf-8"
      );

      assert.match(splitResearchBrief, /Split threshold: 112,500 tokens\./u);
      assert.match(splitResearchBrief, /report the expected overrun/iu);

      // Unresolved entry gives contextLimit null and states not configured
      f.lines.length = 0;

      const unresExit = await main(
        [
          "brief",
          "explorer",
          valuesPath,
          "--session",
          f.session,
          "--host",
          "copilot",
        ],
        f.deps
      );

      assert.equal(unresExit, 0);

      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const unresValue = JSON.parse(
        fs.readFileSync(defined(f.output().path), "utf-8")
      );

      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.equal(unresValue.contextLimit, null);
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      const unresBrief = fs.readFileSync(unresValue.briefPath, "utf-8");
      assert.match(
        unresBrief,
        /utility.*not configured; the orchestrator reports a blocker/iu
      );
      assert.match(
        unresBrief,
        /Split threshold: utility entry not configured/u
      );

      // Default map brief carries the validation-gates coverage item and the map write scope.
      f.deps.skillRoot = skillRoot;

      const gatesValues = path.join(
        f.session,
        "explorer-validation-gates.json"
      );

      fs.writeFileSync(
        gatesValues,
        JSON.stringify({
          objective: "Map.",
          questions: "- Q?",
          outputPath: ".scratch/session/work.spec.context.md",
        })
      );
      f.lines.length = 0;
      assert.equal(
        await main(
          [
            "brief",
            "explorer",
            gatesValues,
            "--session",
            f.session,
            "--host",
            "codex",
          ],
          f.deps
        ),
        0
      );

      const gatesBrief = fs.readFileSync(
        // eslint-disable-next-line typescript/no-unsafe-argument -- test forwards the untyped fixture value under assertion; narrowing would not change assertions
        JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8"))
          // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
          .briefPath,
        "utf-8"
      );

      assert.match(
        gatesBrief,
        // NOTE: the rendered brief must carry this template clause.
        /^- validation gates each new or changed input crosses$/mu
      );
      assert.match(
        gatesBrief,
        /assigned map .*\.scratch\/session\/work\.spec\.context\.md/iu
      );
      assert.match(gatesBrief, /assigned partial map in `[^`]+`/u);
      assert.ok(gatesBrief.includes("lint run"));
      assert.doesNotMatch(gatesBrief, /Apply the shared evidence rule below/u);

      // Research brief edits no file and names no map lint.
      const scopeResearchValues = path.join(
        f.session,
        "explorer-scope-research.json"
      );

      fs.writeFileSync(
        scopeResearchValues,
        JSON.stringify({ objective: "Research.", questions: "- Q?" })
      );
      f.lines.length = 0;
      assert.equal(
        await main(
          [
            "brief",
            "explorer",
            scopeResearchValues,
            "--session",
            f.session,
            "--host",
            "codex",
          ],
          f.deps
        ),
        0
      );

      const scopeResearchBrief = fs.readFileSync(
        // eslint-disable-next-line typescript/no-unsafe-argument -- test forwards the untyped fixture value under assertion; narrowing would not change assertions
        JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8"))
          // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
          .briefPath,
        "utf-8"
      );

      // NOTE: the rendered brief must carry this template clause.
      assert.ok(scopeResearchBrief.includes("Write no files."));
      assert.doesNotMatch(scopeResearchBrief, /lint run|context-map/u);
      assert.doesNotMatch(
        scopeResearchBrief,
        /Apply the shared evidence rule below/u
      );
      assert.doesNotMatch(scopeResearchBrief, /partial map/u);
      f.deps.skillRoot = skill;
    } finally {
      f.deps.skillRoot = skillRoot;
      f.deps.orchestrator = orchestrator;
      f.cleanup();
    }
  });

  // NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
  test("research brief renders without outputPath and handles array questions and help", async () => {
    const f = await fixture();
    const { skillRoot, orchestrator } = f.deps;

    const skill = limitSkill(
      path.join(f.root, "explorer-skill-sc5"),
      skillRoot
    );

    try {
      await f.approve();
      f.deps.skillRoot = skill;

      // 1. Research brief without outputPath
      const researchValues = {
        objective: "Research logs.",
        questions: "- Why did step 3 fail?",
      };

      const valuesPath = path.join(f.session, "research-values.json");
      fs.writeFileSync(valuesPath, JSON.stringify(researchValues));
      f.lines.length = 0;

      const exit = await main(
        [
          "brief",
          "explorer",
          valuesPath,
          "--session",
          f.session,
          "--host",
          "claude",
        ],
        f.deps
      );

      assert.equal(exit, 0, JSON.stringify(f.lines));

      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const value = JSON.parse(
        fs.readFileSync(defined(f.output().path), "utf-8")
      );

      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.equal(value.kind, "research");
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.equal(value.contextLimit, 150_000);
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      const brief = fs.readFileSync(value.briefPath, "utf-8");

      // Token limit and 8,192 byte reply limit
      assert.match(brief, /150,000/u);
      assert.match(brief, /8,192 UTF-8 bytes/u);

      // Nesting rule with consolidation of nested replies into one bounded reply
      assert.match(brief, /nested explorer replies inline.*8,192/isu);

      // Launch model and effort
      assert.match(
        brief,
        /launch: model cheap-a, effort medium, else cheap-b/u
      );

      // No map instructions
      assert.ok(!brief.includes("lint run"), "research brief has no lint run");
      assert.ok(
        !brief.includes("16,384"),
        "research brief has no 16,384 map budget"
      );
      assert.ok(
        !brief.includes("## Context map template"),
        "research brief has no context map template"
      );
      assert.ok(
        !brief.includes("# Context map:"),
        "research brief has no context map template text"
      );
      assert.ok(
        !brief.includes("partial map"),
        "research brief has no partial map"
      );
      assert.ok(
        !brief.includes("## Map, budget and output"),
        "research brief has no map output section"
      );
      assert.ok(
        !brief.includes("## Coverage checklist"),
        "research brief has no coverage checklist"
      );
      assert.ok(
        !brief.includes("agent type that can write files"),
        "research brief has no writable-agent requirement"
      );

      // 2. Questions as array of strings renders one per line
      const arrayValues = {
        objective: "Research array questions.",
        questions: ["- First question?", "- Second question?"],
      };

      const arrayValuesPath = path.join(f.session, "array-questions.json");
      fs.writeFileSync(arrayValuesPath, JSON.stringify(arrayValues));
      f.lines.length = 0;

      const arrayExit = await main(
        [
          "brief",
          "explorer",
          arrayValuesPath,
          "--session",
          f.session,
          "--host",
          "codex",
        ],
        f.deps
      );

      assert.equal(arrayExit, 0, JSON.stringify(f.lines));

      const arrayBrief = fs.readFileSync(
        // eslint-disable-next-line typescript/no-unsafe-argument -- test forwards the untyped fixture value under assertion; narrowing would not change assertions
        JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8"))
          // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
          .briefPath,
        "utf-8"
      );

      assert.match(arrayBrief, /- First question\?\r?\n- Second question\?/u);

      // 3. help brief explorer states both questions forms and optional outputPath
      f.deps.skillRoot = skillRoot;
      f.lines.length = 0;
      const helpExit = await dispatchMain(["help", "brief explorer"], f.deps);
      assert.equal(helpExit, 0);
      const helpText = f.lines.join("\n");
      assert.match(helpText, /questions.*string.*array of strings/iu);
      assert.match(helpText, /optional `?outputPath`?/iu);
      assert.match(helpText, /map brief.*research brief/iu);
      assert.match(helpText, /kind.*contextLimit/iu);
    } finally {
      f.deps.skillRoot = skillRoot;
      f.deps.orchestrator = orchestrator;
      f.cleanup();
    }
  });

  test("refuses missing or unknown value without writing", async () => {
    const f = await fixture();

    try {
      await f.approve();
      const briefs = path.join(f.session, ".state", "briefs");

      const before = fs.existsSync(briefs)
        ? fs.readdirSync(briefs).toSorted()
        : [];

      const cases: Record<string, string>[] = [
        { questions: "- Q?" },
        {
          objective: "Map.",
          questions: "- Q?",
          outputPath: "out.md",
          extra: "x",
        },
        { objective: "   ", questions: "- Q?", outputPath: "out.md" },
        { objective: "Map.", questions: "- Q?", outputPath: "   " },
      ];

      for (const [index, values] of cases.entries()) {
        const valuesPath = path.join(f.session, `explorer-bad-${index}.json`);
        fs.writeFileSync(valuesPath, JSON.stringify(values));
        f.lines.length = 0;

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const exit = await main(
          [
            "brief",
            "explorer",
            valuesPath,
            "--session",
            f.session,
            "--host",
            "codex",
          ],
          f.deps
        );

        assert.equal(exit, 1, JSON.stringify(values));
        assert.equal(f.output().reason, "invalid-input");
      }

      const malformed = path.join(f.session, "explorer-malformed.json");
      fs.writeFileSync(malformed, "{");
      f.lines.length = 0;
      assert.equal(
        await main(
          [
            "brief",
            "explorer",
            malformed,
            "--session",
            f.session,
            "--host",
            "codex",
          ],
          f.deps
        ),
        1
      );
      assert.equal(f.output().reason, "invalid-input");

      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      const after = fs.existsSync(briefs)
        ? fs.readdirSync(briefs).toSorted()
        : [];

      assert.deepEqual(after, before);
    } finally {
      f.cleanup();
    }
  });
});

/** Explorer values as a caller may send them, including the removed `solo` value the toolkit refuses as unknown. */
interface ExplorerValues {
  objective: string;
  questions: string;
  outputPath?: string;
  solo?: boolean | string;
}

/** Renders an explorer brief on a codex host and returns the exit code, refusal reason and brief text. */
const renderExplorer = async (
  f: Awaited<ReturnType<typeof fixture>>,
  name: string,
  values: ExplorerValues
) => {
  const valuesPath = path.join(f.session, `${name}.json`);
  fs.writeFileSync(valuesPath, JSON.stringify(values));
  f.lines.length = 0;

  const exit = await main(
    [
      "brief",
      "explorer",
      valuesPath,
      "--session",
      f.session,
      "--host",
      "codex",
    ],
    f.deps
  );

  const output = f.output();

  if (exit !== 0) {
    return { exit, reason: output.reason, brief: "" };
  }

  const { briefPath } = readJson(
    defined(output.path),
    withFields({ briefPath: text })
  );

  return {
    exit,
    reason: output.reason,
    brief: fs.readFileSync(briefPath, "utf-8"),
  };
};

// NOTE: the lead lint-run sentence carries the interpolated lint command and session path.
const LEAD_SENTENCE =
  // NOTE: the rendered brief must carry this template clause.
  /After the lead writes the consolidated map at .*lint run .*--session .*fix every reported defect before returning/su;

const NESTING_RULES = [
  /Split threshold: /u,
  /Launch every subagent exactly this way/u,
  // NOTE: the rendered brief must carry this template clause.
  /Work solo by default/u,
  /hand off only an independent sub-topic/u,
  /nested explorer launches nothing/u,
  /no tool to launch a subagent/u,
  /assign one nested explorer the objective/u,
  // NOTE: the rendered brief must carry this template clause.
  /Assign each nested explorer a partial map path/u,
  // NOTE: the rendered brief must carry this template clause.
  /Nested map explorers reply only with their assigned partial-map path/u,
  /per-nested-explorer model and token report/u,
] as const;

// NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
const SCOPE_ROUND_RULES = [
  /For a scope round, use the confirmed spec/u,
  // NOTE: the rendered brief must carry this template clause.
  /Carry forward an entry from the spec-phase map/u,
  /no material delta/u,
] as const;

describe("explorer map brief selection", () => {
  test("pre-spec map brief keeps nesting rules and omits the scope-round paragraph", async () => {
    const f = await fixture();

    try {
      await f.approve();

      const { exit, brief } = await renderExplorer(f, "explorer-nested-pre", {
        objective: "Map a shared interface change.",
        questions: "- Which callers cover the interface?",
        outputPath: ".scratch/session/work.spec.context.md",
      });

      assert.equal(exit, 0, JSON.stringify(f.lines));

      for (const rule of NESTING_RULES) {
        assert.match(brief, rule);
      }

      for (const rule of SCOPE_ROUND_RULES) {
        assert.doesNotMatch(brief, rule);
      }

      assert.doesNotMatch(brief, /<!--/u);
      assert.match(brief, LEAD_SENTENCE);
      assert.match(brief, /lint status, counts of `Surprises`/u);
      assert.match(brief, /report the expected overrun/u);
      assert.match(brief, /Keep this map within 16,384 UTF-8 bytes/u);

      assert.match(
        brief,
        // NOTE: the rendered brief must carry this template clause.
        /Write only your assigned map \(`[^`]+`\)[\s\S]*A nested explorer writes its assigned partial map in `[^`]+`/u
      );
    } finally {
      f.cleanup();
    }
  });

  test("scope-round map briefs keep the scope-round paragraph and the nesting rules", async () => {
    const f = await fixture();

    try {
      await f.approve();

      for (const suffix of ["plan", "design"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const { exit, brief } = await renderExplorer(
          f,
          `explorer-scope-${suffix}`,
          {
            objective: "Map.",
            questions: "- Q?",
            outputPath: `.scratch/session/work.${suffix}.context.md`,
          }
        );

        assert.equal(exit, 0, JSON.stringify(f.lines));

        for (const rule of [...SCOPE_ROUND_RULES, ...NESTING_RULES]) {
          assert.match(brief, rule, suffix);
        }

        assert.match(brief, LEAD_SENTENCE, suffix);
      }
    } finally {
      f.cleanup();
    }
  });

  test("map briefs state the cited-path check once and name no slug-based map file", async () => {
    const f = await fixture();

    try {
      await f.approve();

      for (const suffix of ["spec", "plan"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const { exit, brief } = await renderExplorer(
          f,
          `explorer-once-${suffix}`,
          {
            objective: "Map.",
            questions: "- Q?",
            outputPath: `.scratch/session/work.${suffix}.context.md`,
          }
        );

        assert.equal(exit, 0, JSON.stringify(f.lines));
        assert.equal(brief.match(/git ls-tree/gu)?.length, 1, suffix);
        assert.equal(brief.match(/git diff --name-only/gu)?.length, 1, suffix);
        assert.doesNotMatch(brief, /<slug>\./u, suffix);
        assert.doesNotMatch(brief, /base grounding question/u, suffix);
        assert.doesNotMatch(brief, /For map tasks/u, suffix);
        assert.doesNotMatch(brief, /soft budget/u, suffix);
        assert.doesNotMatch(brief, /DEFAULT_MAP_BUDGET/u, suffix);
      }
    } finally {
      f.cleanup();
    }
  });

  test("research explorer brief omits map-only text", async () => {
    const f = await fixture();

    try {
      await f.approve();

      const { exit, brief } = await renderExplorer(
        f,
        "explorer-research-markers",
        { objective: "Research logs.", questions: "- Why did step 3 fail?" }
      );

      assert.equal(exit, 0, JSON.stringify(f.lines));
      assert.doesNotMatch(brief, /<!--/u);
      // NOTE: the rendered brief must carry this template clause.
      assert.match(brief, /Work solo by default/u);
      assert.match(brief, /Split threshold: /u);
      assert.match(brief, /8,192 UTF-8 bytes/u);
      assert.match(brief, /\(text-only\)/u);

      for (const mapOnly of [
        /context[- ]map/iu,
        /Coverage/u,
        /lint (?:run|status)|map lint/iu,
        /Not covered/u,
        /confirmed spec/u,
        /Map the landscape/u,
        /planned decision/iu,
        /write no map file/iu,
        /native slots/iu,
        /host rule discovery/iu,
        /soft budget/iu,
      ]) {
        assert.doesNotMatch(brief, mapOnly);
      }

      assert.equal(
        brief.match(/per-nested-explorer model and token/gu)?.length,
        1
      );
    } finally {
      f.cleanup();
    }
  });

  test("brief explorer refuses solo as an unknown value", async () => {
    const f = await fixture();

    try {
      await f.approve();
      const briefs = path.join(f.session, ".state", "briefs");

      const before = fs.existsSync(briefs)
        ? fs.readdirSync(briefs).toSorted()
        : [];

      const map = {
        objective: "Map.",
        questions: "- Q?",
        outputPath: "out.md",
      };

      const cases: ExplorerValues[] = [
        { ...map, solo: "true" },
        { ...map, solo: true },
        { ...map, solo: "false" },
        { objective: "Research.", questions: "- Q?", solo: "true" },
      ];

      for (const [index, values] of cases.entries()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const refused = await renderExplorer(
          f,
          `explorer-solo-bad-${index}`,
          values
        );

        assert.equal(refused.exit, 1, JSON.stringify(values));
        assert.equal(refused.reason, "invalid-input", JSON.stringify(values));
        assert.match(f.output().summary, /Unknown value solo/u);
      }

      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      const after = fs.existsSync(briefs)
        ? fs.readdirSync(briefs).toSorted()
        : [];

      assert.deepEqual(after, before);
    } finally {
      f.cleanup();
    }
  });

  test("explorer briefs render smaller than the untrimmed sizes", async () => {
    const f = await fixture();

    try {
      await f.approve();

      // NOTE: base sizes of the briefs before the trim, rendered from one-line inputs.
      const cases = [
        ["research", { objective: "Research.", questions: "- Q?" }, 4066],
        [
          "pre-spec map",
          {
            objective: "Map.",
            questions: "- Q?",
            outputPath: ".scratch/session/work.spec.context.md",
          },
          9494,
        ],
        [
          "scope map",
          {
            objective: "Map.",
            questions: "- Q?",
            outputPath: ".scratch/session/work.plan.context.md",
          },
          10_704,
        ],
      ] as const;

      for (const [label, values, base] of cases) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const { brief } = await renderExplorer(
          f,
          `explorer-size-${label}`,
          values
        );

        assert.ok(
          Buffer.byteLength(brief) < base,
          `${label} ${Buffer.byteLength(brief)} is below ${base}`
        );
      }
    } finally {
      f.cleanup();
    }
  });

  // NOTE: citation rules have one home in context-map.md; a second copy in the explorer brief would drift.
  test("explorer brief states no map citation rule that the context map states", () => {
    const templates = path.join(
      import.meta.dirname,
      "../../../skills/dispatch/references/templates"
    );

    const explorer = fs.readFileSync(
      path.join(templates, "explorer-brief.md"),
      "utf-8"
    );

    const contextMap = fs.readFileSync(
      path.join(templates, "context-map.md"),
      "utf-8"
    );

    for (const duplicate of [
      // NOTE: the rendered brief must carry this template clause.
      "Every backticked ref is a repository-relative file path",
      "Cite Map, Flow and Invariant entries with",
      "plain-text description rule",
    ]) {
      assert.ok(!explorer.includes(duplicate), duplicate);
    }

    assert.match(contextMap, /bare filename/u);
    assert.match(contextMap, /verbatim/u);
    assert.match(contextMap, /plain text before the/u);
  });
});

/** Copies a real directory tree into the active (possibly in-memory) filesystem. */
const copyTree = (source: string, target: string) => {
  fs.mkdirSync(target, { recursive: true });

  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);

    if (entry.isDirectory()) {
      copyTree(from, to);
    } else {
      fs.copyFileSync(from, to);
    }
  }
};

test("agy briefs carry the host-neutral launch line and the host launch rule", async () => {
  const f = await fixture();
  // NOTE: fixture deps are shared across tests, so the swapped skill root and host are restored.
  const { skillRoot, orchestrator } = f.deps;

  try {
    await f.approve();

    const skill = path.join(f.root, "agy-skill");
    copyTree(
      path.join(skillRoot, "references"),
      path.join(skill, "references")
    );

    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify({
        reasoning: { agy: { targets: [{ low: { model: "reader" } }] } },
        utility: {
          agy: { model: "agy-exp", effort: "low", "context-limit": 300_000 },
        },
        coding: { agy: { low: { model: "agy-writer" } } },
      })
    );
    f.deps.skillRoot = skill;
    f.deps.orchestrator = { platform: "agy", model: null };

    const utilityLaunch = "launch: model agy-exp, effort low";
    const hostRule = "Launch each subagent as `TypeName: self`";

    const brief = async (kind: string, values: Record<string, string>) => {
      const valuesPath = path.join(f.session, `${kind}-agy.json`);
      fs.writeFileSync(valuesPath, JSON.stringify(values));
      f.lines.length = 0;

      assert.equal(
        await main(
          ["brief", kind, valuesPath, "--session", f.session, "--host", "agy"],
          f.deps
        ),
        0,
        JSON.stringify(f.lines)
      );

      const out = f.output();

      const launch = readJson(
        defined(out.path),
        withFields({ launchAs: nullable(text), briefPath: text })
      );

      return {
        summary: out.summary,
        launchAs: launch.launchAs,
        text: fs.readFileSync(launch.briefPath, "utf-8"),
      };
    };

    const map = await brief("explorer", {
      objective: "Map.",
      questions: "- Q?",
      outputPath: "out.md",
    });

    const research = await brief("explorer", {
      objective: "Map.",
      questions: "- Q?",
    });

    for (const explorer of [map, research]) {
      assert.equal(explorer.launchAs, utilityLaunch);
      assert.doesNotMatch(explorer.summary, /TypeName/u);
      assert.ok(
        explorer.text.includes(
          `Utility tier for this host — ${utilityLaunch}. Launch every subagent exactly this way`
        ),
        explorer.text
      );
      // NOTE: the host launch paragraph names the one verified writable type; the launch line stays host-neutral.
      assert.ok(explorer.text.includes(hostRule), explorer.text);
      assert.doesNotMatch(explorer.text, /write-capable/u);
    }

    const verifier = await brief("verifier", {
      checkoutPath: "checkout",
      base: "base",
      specPath: "mission.spec.md",
      cycle: "1",
      focus: "Cycle 1. Check the proof.",
    });

    assert.equal(verifier.launchAs, utilityLaunch);
    assert.doesNotMatch(verifier.summary, /TypeName/u);

    await f.openIntegration();

    const cleanup = await brief("test-cleanup", {
      base: "a".repeat(40),
      integrationPath: ".scratch/worktrees/integration",
    });

    assert.equal(cleanup.launchAs, utilityLaunch);

    await f.launch();
    const writer = await f.call();
    assert.equal(writer.exit, 0);
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    const writerLaunch = String(writer.value.launchAs);
    // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    const writerBrief = fs.readFileSync(writer.value.path, "utf-8");

    assert.equal(writerLaunch, "launch: model agy-writer, no effort set");
    assert.ok(writerBrief.includes(hostRule));
    assert.ok(
      writerBrief.includes(`Utility tier for this host — ${utilityLaunch}.`)
    );
  } finally {
    f.deps.skillRoot = skillRoot;
    f.deps.orchestrator = orchestrator;
    f.cleanup();
  }
});

test("codex utility briefs carry the host-neutral launch line", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "codex-skill");
    copyTree(
      path.join(f.deps.skillRoot, "references"),
      path.join(skill, "references")
    );
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        utility: {
          codex: { model: "codex-exp", "context-limit": 300_000 },
        },
        coding: { codex: { low: { model: "codex-writer" } } },
      })
    );
    const file = path.join(f.session, "values.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        checkoutPath: "checkout",
        base: "base",
        specPath: "spec.md",
        cycle: "1",
        focus: "Cycle 1. Check the proof.",
      })
    );

    assert.equal(
      await main(
        ["brief", "verifier", file, "--session", f.session, "--host", "codex"],
        { ...f.deps, skillRoot: skill }
      ),
      0,
      JSON.stringify(f.lines)
    );

    const launch = readJson(
      defined(f.output().path),
      withFields({ launchAs: nullable(text) })
    );

    assert.equal(launch.launchAs, "launch: model codex-exp, no effort set");
  } finally {
    f.cleanup();
  }
});

describe("test-cleanup brief", () => {
  test("test-cleanup brief renders complete with no unfilled placeholder", async () => {
    const f = await fixture();

    try {
      await f.approve();
      await f.openIntegration();
      const base = "a".repeat(40);
      const integrationPath = ".scratch/worktrees/integration";
      const valuesPath = path.join(f.session, "cleanup-values.json");
      fs.writeFileSync(valuesPath, JSON.stringify({ base, integrationPath }));
      f.lines.length = 0;

      const exit = await main(
        [
          "brief",
          "test-cleanup",
          valuesPath,
          "--session",
          f.session,
          "--host",
          "codex",
        ],
        f.deps
      );

      assert.equal(exit, 0, JSON.stringify(f.lines));
      const output = f.output();
      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const value = JSON.parse(fs.readFileSync(defined(output.path), "utf-8"));
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.ok((value.briefPath ?? "") !== "");
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      const brief = fs.readFileSync(value.briefPath, "utf-8");
      // eslint-disable-next-line typescript/no-unsafe-argument -- test forwards the untyped fixture value under assertion; narrowing would not change assertions
      assertCompleteBrief(brief, value, output.summary, [
        base,
        `\`${fs.realpathSync(path.join(f.session, ".state/worktrees/integration"))}\``,
        "work.plan.md",
        "Run no Git write commands",
        "- Prune:",
        '{"removed": ["SC1"], "deleted": 0, "merged": 0}',
      ]);
      assert.ok(
        !brief.includes("Writer focus (task writers only"),
        "cleanup quality carries no writer directive"
      );
      const match = /`(?<g9>[^`]*work\.plan\.md)`/u.exec(brief);
      assert.ok(match, "bound plan path");
      assert.equal(
        fs.readFileSync(path.resolve(defined(match[1])), "utf-8"),
        fs.readFileSync(f.planPath, "utf-8")
      );
    } finally {
      f.cleanup();
    }
  });

  test("refuses missing, unknown or unbound plan without writing", async () => {
    const f = await fixture();

    try {
      await f.approve();
      const briefs = path.join(f.session, ".state", "briefs");

      const before = fs.existsSync(briefs)
        ? fs.readdirSync(briefs).toSorted()
        : [];

      const cases: Record<string, string>[] = [
        { integrationPath: "integration" },
        { base: "a".repeat(40), integrationPath: "integration", extra: "x" },
        { base: "", integrationPath: "integration" },
      ];

      for (const [index, values] of cases.entries()) {
        const valuesPath = path.join(f.session, `cleanup-bad-${index}.json`);
        fs.writeFileSync(valuesPath, JSON.stringify(values));
        f.lines.length = 0;

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const exit = await main(
          [
            "brief",
            "test-cleanup",
            valuesPath,
            "--session",
            f.session,
            "--host",
            "codex",
          ],
          f.deps
        );

        assert.equal(exit, 1, JSON.stringify(values));
        assert.equal(f.output().reason, "invalid-input");
      }

      const g = sessionFixture({ memory: true });

      try {
        const valuesPath = path.join(g.session, "cleanup-values.json");
        fs.writeFileSync(
          valuesPath,
          JSON.stringify({
            base: "a".repeat(40),
            integrationPath: "integration",
          })
        );

        const exit = await main(
          [
            "brief",
            "test-cleanup",
            valuesPath,
            "--session",
            g.session,
            "--host",
            "codex",
          ],
          g.deps
        );

        assert.equal(exit, 4);
        assert.equal(g.output().reason, "lint-errors");
        assert.equal(
          fs.existsSync(path.join(g.session, ".state", "briefs")),
          false
        );
      } finally {
        g.cleanup();
      }

      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      const after = fs.existsSync(briefs)
        ? fs.readdirSync(briefs).toSorted()
        : [];

      assert.deepEqual(after, before);
    } finally {
      f.cleanup();
    }
  });
});

test("brief results name the host model and effort", async () => {
  const f = await fixture(false, PLAN);
  await f.openIntegration();
  const { skillRoot, orchestrator } = f.deps;
  const skill = path.join(f.root, "launch-skill");
  const templates = path.join(skill, "references", "templates");
  fs.mkdirSync(templates, { recursive: true });

  for (const name of [
    "writer-brief.md",
    "explorer-brief.md",
    "test-cleanup-brief.md",
    "verifier-brief.md",
    "quality-bar.md",
    "context-map.md",
  ]) {
    fs.copyFileSync(
      path.join(skillRoot, "references", "templates", name),
      path.join(templates, name)
    );
  }

  fs.copyFileSync(
    path.join(skillRoot, "references/spec-stage.md"),
    path.join(skill, "references", "spec-stage.md")
  );
  copyDelegationSources(skill, skillRoot);
  const configPath = path.join(skill, "config.jsonc");

  const writeConfig = () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
          opencode: { targets: [{ low: { model: "reader" } }] },
          copilot: { targets: [{ low: { model: "reader" } }] },
          agy: { targets: [{ low: { model: "reader" } }] },
        },
        coding: {
          codex: {
            low: { model: "codex-low", effort: "low-eff" },
            high: {
              model: ["codex-high-a", "codex-high-b"],
              effort: "high-eff",
            },
          },
          opencode: {
            low: { model: "prov/model", effort: "my-eff" },
            high: { model: "prov/plain" },
          },
          agy: { low: { model: "agy-low", effort: "low" } },
          claude: { low: { model: "claude-haiku-5-5", effort: "medium" } },
        },
        utility: {
          opencode: {
            model: "exp/model",
            effort: "exp-eff",
            "context-limit": 300_000,
          },
          codex: { model: "codex-exp", "context-limit": 300_000 },
          claude: {
            model: "claude-haiku-5-5",
            effort: "medium",
            "context-limit": 300_000,
          },
        },
      })
    );
  };

  try {
    await f.approve();
    await f.launch();
    f.deps.skillRoot = skill;

    const writerCheck = withFields({
      path: text,
      launch: numeric,
      model: anything,
      effort: anything,
      launchAs: nullable(text),
      subagentModels: optional(anything),
    });

    const writerValue = async (host: ProviderId, level: string) => {
      await f.add(
        "level",
        { level },
        { by: level === "low" ? "orchestrator" : "orchestrator" }
      );
      f.deps.orchestrator = { platform: host, model: null };
      f.lines.length = 0;

      const exit = await main(
        ["brief", "render", "T1", "--session", f.session, "--host", host],
        f.deps
      );

      assert.equal(exit, 0, JSON.stringify(f.lines));
      const out = f.output();
      assert.ok((out.path ?? "").length > 0);

      return {
        summary: out.summary,
        ...readJson(defined(out.path), writerCheck),
      };
    };

    writeConfig();
    // Two distinct levels for the same host.
    const writerValueResult = await writerValue("codex", "low");

    assert.deepEqual(writerValueResult.model, ["codex-low"]);
    const writerValueResult2 = await writerValue("codex", "low");

    assert.equal(writerValueResult2.effort, "low-eff");
    const high = await writerValue("codex", "high");
    assert.deepEqual(high.model, ["codex-high-a", "codex-high-b"]);
    assert.equal(high.effort, "high-eff");
    assert.equal(
      high.launchAs,
      "launch: model codex-high-a, effort high-eff, else codex-high-b"
    );
    assert.match(
      high.summary,
      /^T1 launch \d+: launch: model codex-high-a, effort high-eff \(\+1 fallbacks in result\); /u
    );
    assert.equal("subagentModels" in high, false);
    // Level fallback through resolveLevel: medium resolves to the nearest defined below (low).
    await f.add("level", { level: "medium" });
    f.deps.orchestrator = { platform: "codex", model: null };
    f.lines.length = 0;
    assert.equal(
      await main(
        ["brief", "render", "T1", "--session", f.session, "--host", "codex"],
        f.deps
      ),
      0
    );
    const fallbackOutPath = f.output().path;
    assert.ok((fallbackOutPath ?? "").length > 0);

    const fallback = readJson(
      defined(fallbackOutPath),
      withFields({
        model: anything,
        effort: anything,
        launchAs: nullable(text),
      })
    );

    assert.deepEqual(defined(fallback).model, ["codex-low"]);
    assert.equal(defined(fallback).effort, "low-eff");
    assert.equal(
      defined(fallback).launchAs,
      "launch: model codex-low, effort low-eff"
    );
    // OpenCode writer carries the exact launchAs value with effort and keeps launch as the writer launch ID.
    const openLow = await writerValue("opencode", "low");
    assert.deepEqual(openLow.model, ["prov/model"]);
    assert.equal(openLow.effort, "my-eff");
    assert.equal(typeof openLow.launch, "number");
    assert.equal(openLow.launchAs, "launch: model prov/model, effort my-eff");
    assert.equal("subagentModels" in openLow, false);
    assert.ok(openLow.summary.includes(openLow.launchAs));
    assert.ok(
      fs
        .readFileSync(openLow.path, "utf-8")
        .includes(
          "Utility tier for this host — launch: model exp/model, effort exp-eff"
        )
    );
    // OpenCode writer without effort carries the plain value.
    const openHigh = await writerValue("opencode", "high");
    assert.deepEqual(openHigh.model, ["prov/plain"]);
    assert.equal(openHigh.effort, null);
    assert.equal(openHigh.launchAs, "launch: model prov/plain, no effort set");
    assert.equal("subagentModels" in openHigh, false);
    // agy and claude writers carry the same launchAs format.
    const agyLow = await writerValue("agy", "low");
    assert.equal(agyLow.launchAs, "launch: model agy-low, effort low");
    assert.ok(agyLow.summary.includes(agyLow.launchAs));
    const claudeLow = await writerValue("claude", "low");
    assert.equal(
      claudeLow.launchAs,
      "launch: model claude-haiku-5-5, effort medium"
    );
    assert.ok(claudeLow.summary.includes(claudeLow.launchAs));
    // Missing entry resolves to null without refusing.
    const missing = await writerValue("copilot", "low");
    assert.equal(missing.model, null);
    assert.equal(missing.effort, null);
    assert.equal(missing.launchAs, null);
    assert.equal("subagentModels" in missing, false);

    // Explorer and test-cleanup read the utility entry.
    const explorerCheck = withFields({
      briefPath: text,
      model: anything,
      effort: anything,
      launchAs: nullable(text),
      subagentModels: optional(anything),
    });

    const explorerValue = async (host: ProviderId) => {
      const valuesPath = path.join(f.session, `explorer-${host}.json`);
      fs.writeFileSync(
        valuesPath,
        JSON.stringify({
          objective: "Map.",
          questions: "- Q?",
          outputPath: "out.md",
        })
      );
      f.deps.orchestrator = { platform: host, model: null };
      f.lines.length = 0;

      const exit = await main(
        [
          "brief",
          "explorer",
          valuesPath,
          "--session",
          f.session,
          "--host",
          host,
        ],
        f.deps
      );

      assert.equal(exit, 0, JSON.stringify(f.lines));
      const out = f.output();
      assert.ok((out.path ?? "").length > 0);

      return {
        summary: out.summary,
        ...readJson(defined(out.path), explorerCheck),
      };
    };

    const expOpen = await explorerValue("opencode");
    assert.deepEqual(expOpen.model, ["exp/model"]);
    assert.equal(expOpen.effort, "exp-eff");
    assert.equal(expOpen.launchAs, "launch: model exp/model, effort exp-eff");
    assert.equal("subagentModels" in expOpen, false);
    assert.ok(expOpen.summary.includes(expOpen.launchAs));
    const expOpenBrief = fs.readFileSync(expOpen.briefPath, "utf-8");

    assert.ok(
      expOpenBrief.includes(
        `Utility tier for this host — ${expOpen.launchAs}. Launch every subagent exactly this way`
      )
    );
    assert.ok(
      expOpenBrief.includes(
        'Launch `subagent` with `model: "<provider/model>#<effort>"`'
      )
    );
    const expCodex = await explorerValue("codex");
    assert.deepEqual(expCodex.model, ["codex-exp"]);
    assert.equal(expCodex.effort, null);
    assert.equal(expCodex.launchAs, "launch: model codex-exp, no effort set");
    assert.equal("subagentModels" in expCodex, false);
    const expClaude = await explorerValue("claude");
    assert.equal(
      expClaude.launchAs,
      "launch: model claude-haiku-5-5, effort medium"
    );
    assert.ok(expClaude.summary.includes(expClaude.launchAs));
    // No utility entry gives null launch values, independent of writer entries or level.
    await f.add("level", { level: "high" });
    const expAgyHigh = await explorerValue("agy");
    await f.add("level", { level: "low" });
    const expAgyLow = await explorerValue("agy");

    for (const value of [expAgyHigh, expAgyLow]) {
      assert.equal(value.model, null);
      assert.equal(value.effort, null);
      assert.equal(value.launchAs, null);
    }

    const expMissing = await explorerValue("copilot");
    assert.equal(expMissing.model, null);
    assert.equal(expMissing.effort, null);
    assert.equal(expMissing.launchAs, null);

    // Test-cleanup shares the utility entry, including launchAs.
    const cleanupCheck = withFields({
      model: anything,
      effort: anything,
      launchAs: nullable(text),
      subagentModels: optional(anything),
    });

    const cleanupValue = async (host: ProviderId) => {
      const valuesPath = path.join(f.session, `cleanup-${host}.json`);
      fs.writeFileSync(
        valuesPath,
        JSON.stringify({ base: "a".repeat(40), integrationPath: "integration" })
      );
      f.deps.orchestrator = { platform: host, model: null };
      f.lines.length = 0;

      const exit = await main(
        [
          "brief",
          "test-cleanup",
          valuesPath,
          "--session",
          f.session,
          "--host",
          host,
        ],
        f.deps
      );

      assert.equal(exit, 0, JSON.stringify(f.lines));
      const out = f.output();
      assert.ok((out.path ?? "").length > 0);

      return {
        summary: out.summary,
        ...readJson(defined(out.path), cleanupCheck),
      };
    };

    const cleanOpen = await cleanupValue("opencode");
    assert.deepEqual(cleanOpen.model, ["exp/model"]);
    assert.equal(cleanOpen.launchAs, "launch: model exp/model, effort exp-eff");
    assert.equal("subagentModels" in cleanOpen, false);
    assert.ok(cleanOpen.summary.includes(cleanOpen.launchAs));
    const verifierValuesPath = path.join(f.session, "verifier-opencode.json");
    fs.writeFileSync(
      verifierValuesPath,
      JSON.stringify({
        checkoutPath: "integration",
        base: "a".repeat(40),
        specPath: "work.spec.md",
        cycle: "2",
        focus: "Cycle 2. Re-check the proof.",
      })
    );
    f.lines.length = 0;
    assert.equal(
      await main(
        [
          "brief",
          "verifier",
          verifierValuesPath,
          "--session",
          f.session,
          "--host",
          "opencode",
        ],
        f.deps
      ),
      0,
      JSON.stringify(f.lines)
    );
    const verifierOut = f.output();

    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const verifier = JSON.parse(
      fs.readFileSync(defined(verifierOut.path), "utf-8")
    );

    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.deepEqual(verifier.model, cleanOpen.model);
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(verifier.effort, cleanOpen.effort);
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(verifier.launchAs, cleanOpen.launchAs);
    assert.equal("subagentModels" in verifier, false);
    // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.ok(verifierOut.summary.includes(verifier.launchAs));
    const cleanMissing = await cleanupValue("copilot");
    assert.equal(cleanMissing.model, null);
    assert.equal(cleanMissing.effort, null);
    assert.equal(cleanMissing.launchAs, null);
    // Missing or invalid config never refuses a render; launch values are null.
    fs.unlinkSync(configPath);
    const nullWriter = await writerValue("codex", "low");
    assert.equal(nullWriter.model, null);
    assert.equal(nullWriter.effort, null);
    const nullExplorer = await explorerValue("codex");
    assert.equal(nullExplorer.model, null);
    fs.writeFileSync(configPath, "{");
    const invalidWriter = await writerValue("codex", "low");
    assert.equal(invalidWriter.model, null);
    assert.equal(invalidWriter.effort, null);
  } finally {
    f.deps.skillRoot = skillRoot;
    f.deps.orchestrator = orchestrator;
    f.cleanup();
  }
});

test("task markdown and brief render preserve fenced heading blocks and file entries", async () => {
  const fencedHeadingPlan = PLAN.replace(
    "### T1 — First\n- Constraints: Preserve the first invariant.",
    "### T1 — First\n- Constraints: Preserve the first invariant.\n```markdown\n## Fenced Heading Two\n### Fenced Heading Three\n```"
  );

  const parsed = parsePlan(fencedHeadingPlan);
  assert.equal(parsed.ok, true);
  const selected = selectTaskBrief(parsed.plan, "T1");
  assert.ok(selected);
  const markdown = taskMarkdown(fencedHeadingPlan, selected);
  assert.match(markdown, /## Fenced Heading Two/u);
  assert.match(markdown, /### Fenced Heading Three/u);
  assert.match(markdown, /#### \[NEW\] src\/first\.ts/u);
  assert.match(markdown, /- Purpose: First implementation detail\./u);

  const f = await fixture(false, fencedHeadingPlan);

  try {
    await f.approve();
    await f.launch();
    const result = await f.call();
    assert.equal(result.exit, 0);
    // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    const brief = fs.readFileSync(result.value.path, "utf-8");
    assert.match(brief, /## Fenced Heading Two/u);
    assert.match(brief, /### Fenced Heading Three/u);
    assert.match(brief, /#### \[NEW\] src\/first\.ts/u);
    assert.match(brief, /- Purpose: First implementation detail\./u);
  } finally {
    f.cleanup();
  }

  // A fenced criterion bullet does not swallow the trailing criterion lines.
  const fencedCriterionPlan = PLAN.replace(
    "  - Changes: src/first.ts",
    "```markdown\n- [SC99] Fenced criterion bullet\n```\n  - Changes: src/first.ts"
  );

  const criterionParsed = parsePlan(fencedCriterionPlan);
  assert.equal(criterionParsed.ok, true);
  const criterionSelected = selectTaskBrief(criterionParsed.plan, "T1");
  assert.ok(criterionSelected);

  const criterionMarkdown = taskMarkdown(
    fencedCriterionPlan,
    criterionSelected
  );

  assert.match(criterionMarkdown, /- \[SC99\] Fenced criterion bullet/u);
  assert.match(criterionMarkdown, /node first-check/u);
  assert.match(criterionMarkdown, /node first-red/u);

  const g = await fixture(false, fencedCriterionPlan);

  try {
    await g.approve();
    await g.launch();
    const criterionResult = await g.call();
    assert.equal(criterionResult.exit, 0);
    // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    const criterionBrief = fs.readFileSync(criterionResult.value.path, "utf-8");
    assert.match(criterionBrief, /- \[SC99\] Fenced criterion bullet/u);
    assert.match(criterionBrief, /node first-check/u);
    assert.match(criterionBrief, /node first-red/u);
  } finally {
    g.cleanup();
  }
});

// NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
test("verifier brief launch works without a bound plan and refuses blanks; verifier brief contract describes proof and boundaries", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const values = {
      checkoutPath: "checkout",
      base: "base",
      specPath: "spec.md",
      cycle: "2",
      focus: "Cycle 2. Re-check the proof. No test edits.",
    };

    const file = path.join(f.session, "values.json");
    fs.writeFileSync(file, JSON.stringify({ ...values, focus: " " }));
    assert.equal(
      await main(
        ["brief", "verifier", file, "--session", f.session, "--host", "codex"],
        f.deps
      ),
      1
    );
    assert.equal(fs.existsSync(path.join(f.session, "verification")), false);
    assert.equal(
      fs.existsSync(path.join(f.session, ".state", "briefs")),
      false
    );
    fs.writeFileSync(file, JSON.stringify(values));
    f.lines.length = 0;
    assert.equal(
      await main(
        ["brief", "verifier", file, "--session", f.session, "--host", "codex"],
        f.deps
      ),
      0,
      JSON.stringify(f.lines)
    );

    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const value = JSON.parse(
      fs.readFileSync(defined(f.output().path), "utf-8")
    );

    // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.ok(fs.existsSync(value.evidenceDir));
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.ok((value.briefPath ?? "") !== "");
    assert.ok("model" in value && "effort" in value);
    // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    const brief = fs.readFileSync(value.briefPath, "utf-8");
    assert.ok(
      brief.includes(
        // NOTE: the rendered brief must carry this template clause.
        // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        `Your write scope is evidence under \`${slash(value.evidenceDir)}\` and, only with \`test edits permitted\` in the focus, gap-filling tests in dedicated test files`
      )
    );
    assert.ok(
      brief.includes(
        `Store artifacts in \`${slash(path.join(f.session, "verification", "2"))}/\`.`
      )
    );

    for (const phrase of [
      "best-effort",
      "substantial",
      "NEEDS_APPROVAL",
      "not proved",
      "dedicated test files",
      "Host rule files:",
      "checks passed",
      "baseline",
      "install",
      values.focus,
      // NOTE: the rendered brief must carry this template clause.
      "Give each artifact a new path.",
      "If a report exists, append `## Cycle 2` and leave earlier content unchanged",
    ]) {
      assert.ok(brief.includes(phrase), phrase);
    }

    const before = fs.readdirSync(path.join(f.session, ".state", "briefs"));
    fs.writeFileSync(file, JSON.stringify({ ...values, focus: " " }));
    assert.equal(
      await main(
        ["brief", "verifier", file, "--session", f.session, "--host", "codex"],
        f.deps
      ),
      1
    );
    assert.deepEqual(
      fs.readdirSync(path.join(f.session, ".state", "briefs")),
      before
    );
  } finally {
    f.cleanup();
  }
});

// NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
test("verifier brief defines the five grades, the claims file and the check-evidence directory without the maintainability bullet", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const file = path.join(f.session, "values.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        checkoutPath: "checkout",
        base: "base",
        specPath: "spec.md",
        cycle: "3",
        focus: "Cycle 3. Re-check the proof. checks passed.",
      })
    );

    assert.equal(
      await main(
        ["brief", "verifier", file, "--session", f.session, "--host", "codex"],
        f.deps
      ),
      0,
      JSON.stringify(f.lines)
    );

    const brief = fs.readFileSync(
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")).briefPath,
      "utf-8"
    );

    assert.ok(
      brief.includes(slash(path.join(f.session, ".state", "evidence")))
    );

    assert.ok(
      brief.includes(
        `${slash(path.join(f.session, "verification", "3"))}/claims.json`
      )
    );

    const [grades = ""] = defined(brief.split("## Grades")[1]).split(
      "## Quality"
    );

    for (const pattern of [
      /`observed`[^\n]*`action`[^\n]*`observed`[^\n]*`evidence`/u,
      /`tested`[^\n]*`evidence` or `source`/u,
      /`inspected`[^\n]*`source`/u,
      /`not proved`[^\n]*`reason`/u,
      /`failed`[^\n]*`issue`/u,
    ]) {
      assert.match(grades, pattern);
    }

    for (const pattern of [
      // NOTE: the rendered brief must carry this template clause.
      /rerunning a test alone is `tested`, never `observed`/iu,
      /do not rerun them/iu,
      /choose the methods, for example API calls/iu,
      /proportionate to risk and token cost/iu,
      /stop when more proof adds little confidence/iu,
      /host rule files?[^\n]*verification guidance|verification guidance[^\n]*host rule/iu,
      /fail-at-base comparison/iu,
      /no outcome and no claim table/iu,
      // NOTE: the rendered brief must carry this template clause.
      /refuses the report or claims write, return the full report text or claims JSON inline/iu,
      /`claimsPath`/u,
    ]) {
      assert.match(brief, pattern);
    }

    const quality = defined(
      defined(brief.split("## Quality")[1]).split("## Report")[0]
    );

    assert.doesNotMatch(quality, /\*\*maintainability\*\*/u);
    assert.match(quality, /\*\*correctness\*\*/u);
  } finally {
    f.cleanup();
  }
});

// NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
test("rendered briefs state the git-write rule once and carry one host-rule precedence rule", async () => {
  const f = await fixture();

  try {
    await f.approve();
    await f.openIntegration();
    await f.launch();
    const writerResult = await f.call();
    assert.equal(writerResult.exit, 0);
    // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    const writerBrief = fs.readFileSync(writerResult.value.path, "utf-8");

    const cleanupValues = path.join(f.session, "cleanup-rules-values.json");
    fs.writeFileSync(
      cleanupValues,
      JSON.stringify({
        base: "a".repeat(40),
        integrationPath: ".scratch/worktrees/integration",
      })
    );
    f.lines.length = 0;
    assert.equal(
      await main(
        [
          "brief",
          "test-cleanup",
          cleanupValues,
          "--session",
          f.session,
          "--host",
          "codex",
        ],
        f.deps
      ),
      0,
      JSON.stringify(f.lines)
    );

    const cleanupBrief = fs.readFileSync(
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")).briefPath,
      "utf-8"
    );

    // NOTE: each rendered brief states the Git-write rule once; a second copy lets two rules conflict.
    const gitRule =
      // NOTE: the rendered brief must carry this template clause.
      "Run no Git write commands (add, stash, commit, checkout, reset, restore).";

    assert.equal(
      writerBrief.split(gitRule).length - 1,
      1,
      "writer brief states the Git-write rule once"
    );
    assert.doesNotMatch(writerBrief, /No Git write commands\./u);
    assert.equal(
      cleanupBrief.split(gitRule).length - 1,
      1,
      "test-cleanup brief states the Git-write rule once"
    );
    assert.doesNotMatch(cleanupBrief, /Read-only Git only\./u);

    const mapValues = path.join(f.session, "explorer-prec-map.json");
    fs.writeFileSync(
      mapValues,
      JSON.stringify({
        objective: "Map.",
        questions: "- Q?",
        outputPath: ".scratch/session/map.md",
      })
    );
    f.lines.length = 0;
    assert.equal(
      await main(
        [
          "brief",
          "explorer",
          mapValues,
          "--session",
          f.session,
          "--host",
          "codex",
        ],
        f.deps
      ),
      0
    );

    const mapBrief = fs.readFileSync(
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")).briefPath,
      "utf-8"
    );

    const researchValues = path.join(f.session, "explorer-prec-research.json");
    fs.writeFileSync(
      researchValues,
      JSON.stringify({ objective: "Research.", questions: "- Q?" })
    );
    f.lines.length = 0;
    assert.equal(
      await main(
        [
          "brief",
          "explorer",
          researchValues,
          "--session",
          f.session,
          "--host",
          "codex",
        ],
        f.deps
      ),
      0
    );

    const researchBrief = fs.readFileSync(
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")).briefPath,
      "utf-8"
    );

    // NOTE: one host-rule precedence rule per rendered brief; the older stricter-one-wins wording is retired.
    const precedenceRule =
      // NOTE: the rendered brief must carry this template clause.
      "Host rules may tighten, never widen, scope, write boundaries, verification and safety.";

    for (const [name, brief] of [
      ["writer", writerBrief],
      ["cleanup", cleanupBrief],
      ["map explorer", mapBrief],
      ["research explorer", researchBrief],
    ] as const) {
      assert.doesNotMatch(
        brief,
        /a stricter one wins/iu,
        `${name}: drops a stricter one wins`
      );
      assert.doesNotMatch(
        brief,
        /Plan scope, write boundaries, verification and safety stay fixed\./u,
        `${name}: drops old fixed clause`
      );
      assert.equal(
        brief.split(precedenceRule).length - 1,
        1,
        `${name}: single host-rule precedence rule`
      );
      assert.equal(
        brief.split("Applicable host rule files govern first.").length - 1,
        1,
        `${name}: single govern-first sentence`
      );
    }

    for (const [name, brief] of [
      ["writer", writerBrief],
      ["cleanup", cleanupBrief],
    ] as const) {
      assert.equal(
        brief.split(
          // NOTE: the rendered brief must carry this template clause.
          "Report host-rule/brief conflicts under concerns or limits."
        ).length - 1,
        1,
        `${name}: single conflict-reporting rule`
      );
    }
  } finally {
    f.cleanup();
  }
});

// NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
test("brief test-cleanup and verifier render updated pruning and gap-filling guidance", async () => {
  const f = await fixture();

  try {
    await f.approve();
    await f.openIntegration();
    const cleanupValues = path.join(f.session, "cleanup-guidance-values.json");
    fs.writeFileSync(
      cleanupValues,
      JSON.stringify({
        base: "a".repeat(40),
        integrationPath: ".scratch/worktrees/integration",
      })
    );
    f.lines.length = 0;
    assert.equal(
      await main(
        [
          "brief",
          "test-cleanup",
          cleanupValues,
          "--session",
          f.session,
          "--host",
          "codex",
        ],
        f.deps
      ),
      0,
      JSON.stringify(f.lines)
    );

    const cleanupBrief = fs.readFileSync(
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")).briefPath,
      "utf-8"
    );

    assert.match(
      cleanupBrief,
      /executing `- Prune:` and ignoring `- Writer focus`/u
    );
    assert.match(cleanupBrief, /untouched test files/iu);
    assert.match(cleanupBrief, /changed symbols/iu);
    assert.match(cleanupBrief, /modified.*requirements|spec requirements/iu);
    assert.match(cleanupBrief, /swept/iu);
    assert.match(cleanupBrief, /downgrade/iu);
    assert.match(cleanupBrief, /retained criterion's `Check:`/iu);
    assert.match(cleanupBrief, /replacement test path/iu);
    assert.match(cleanupBrief, /flag[^.\n]*under concerns/iu);
    assert.match(cleanupBrief, /test-only[^.\n]*helper/iu);
    assert.match(
      cleanupBrief,
      /`removed`[^.\n]*exclud|replaced by a cheaper test/iu
    );

    const verifierValues = path.join(
      f.session,
      "verifier-guidance-values.json"
    );

    fs.writeFileSync(
      verifierValues,
      JSON.stringify({
        checkoutPath: "checkout",
        base: "b".repeat(40),
        specPath: "spec.md",
        cycle: "1",
        focus: "Cycle 1. Verify runtime behavior. test edits permitted.",
      })
    );
    f.lines.length = 0;
    assert.equal(
      await main(
        [
          "brief",
          "verifier",
          verifierValues,
          "--session",
          f.session,
          "--host",
          "codex",
        ],
        f.deps
      ),
      0,
      JSON.stringify(f.lines)
    );

    const verifierBrief = fs.readFileSync(
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")).briefPath,
      "utf-8"
    );

    for (const gate of ["Contract:", "Defect:", "Oracle:", "Unique kill:"]) {
      assert.ok(
        verifierBrief.includes(gate),
        `verifier brief includes ${gate}`
      );
    }

    assert.ok(
      verifierBrief.includes(
        // NOTE: the rendered brief must carry this template clause.
        "Report host-rule/brief conflicts under concerns or limits."
      )
    );
    assert.doesNotMatch(verifierBrief, /^- (?:Prune|Shape|Naming):/mu);
    assert.doesNotMatch(verifierBrief, /Writer focus/u);

    const verifierQuality = defined(
      defined(verifierBrief.split("## Quality")[1]).split("## Report")[0]
    );

    assert.doesNotMatch(verifierQuality, /Run no Git write commands/u);
    assert.match(verifierBrief, /missed high-signal tests/iu);
    assert.match(verifierBrief, /cheapest observing layer/iu);
    assert.match(verifierBrief, /post-integration test cleanup/iu);
  } finally {
    f.cleanup();
  }
});

// NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
test("writer brief instructs post-GREEN self-clean on production diff", async () => {
  const f = await fixture(false, PLAN);

  try {
    await f.approve();
    await f.launch();
    const rendered = await f.call();
    assert.equal(rendered.exit, 0, JSON.stringify(rendered.output));

    const rawBrief = fs.readFileSync(
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      rendered.value.path,
      "utf-8"
    );

    const brief = rawBrief.replaceAll(/\s+/gu, " ");

    const briefBeforeQuality = defined(
      rawBrief.split("## Quality")[0]
    ).replaceAll(/\s+/gu, " ");

    assert.match(briefBeforeQuality, /post-GREEN|after tests pass GREEN/iu);
    assert.match(briefBeforeQuality, /production diff/iu);
    assert.match(
      briefBeforeQuality,
      /names?,\s*comments?,?\s*(?:and\s+)?(?:safe\s+)?DRY/iu
    );
    assert.match(
      briefBeforeQuality,
      /preserv(?:e|ing)[^.\n]*scope[^.\n]*external contracts/iu
    );
    assert.match(briefBeforeQuality, /Shortcut:/u);
    assert.match(briefBeforeQuality, /Writer focus/u);
    assert.match(
      briefBeforeQuality,
      /test pruning,\s*merging,?\s*(?:and\s+)?tier downgrades/iu
    );
    assert.ok(brief.includes("own cache or index"));

    const readme = fs
      .readFileSync(
        path.join(f.deps.skillRoot, "references/readme/implement.md"),
        "utf-8"
      )
      .replaceAll(/\s+/gu, " ");

    assert.match(readme, /post-GREEN|self-clean/iu);
    assert.match(readme, /production diff/iu);
    assert.match(readme, /no separate refactor/iu);
  } finally {
    f.cleanup();
  }
});

// NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
test("test-cleanup brief requires cited surviving proof and forbids production mutation", async () => {
  const f = await fixture();

  try {
    await f.approve();
    await f.openIntegration();
    const valuesPath = path.join(f.session, "cleanup-cited-values.json");
    fs.writeFileSync(
      valuesPath,
      JSON.stringify({
        base: "a".repeat(40),
        integrationPath: ".scratch/worktrees/integration",
      })
    );
    f.lines.length = 0;

    assert.equal(
      await main(
        [
          "brief",
          "test-cleanup",
          valuesPath,
          "--session",
          f.session,
          "--host",
          "codex",
        ],
        f.deps
      ),
      0,
      JSON.stringify(f.lines)
    );

    const brief = fs.readFileSync(
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")).briefPath,
      "utf-8"
    );

    assert.match(
      brief,
      /temporary production[- ]?code mutation|temporary production mutation/iu
    );
    assert.match(brief, /to delete or update stale tests/iu);
    assert.match(brief, /<removed\/downgraded test> -> <surviving test path>/u);
    assert.match(brief, /<removed test> -> <prune reason>/u);
    assert.match(brief, /uncited or uncertain tests/iu);
    assert.match(brief, /pre-existing defects?/iu);

    const templateBeforeQuality = defined(
      fs
        .readFileSync(
          path.join(
            f.deps.skillRoot,
            "references/templates/test-cleanup-brief.md"
          ),
          "utf-8"
        )
        .split("## Quality")[0]
    );

    // NOTE: the cleanup template carries no test-shape guidance before the quality bar; the bar owns it.
    assert.doesNotMatch(
      templateBeforeQuality,
      /Run\s*[>/]\s*File\s*[>/]\s*Test|format-pattern|boundary fake/iu
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: verifier assignment path

const assignmentSpec = (count: number) =>
  [
    "# Spec",
    "## At a Glance",
    "- What: it works.",
    "## Intent & Problem",
    "- Users need it.",
    "## Background",
    "- Notes.",
    "## Requirements",
    ...Array.from({ length: count }, (_unused, index) => [
      `### REQ-${index + 1} — Title ${index + 1}`,
      "- Acceptance: it works.",
    ]).flat(),
    "## Non-goals",
    "- None.",
    "## Constraints",
    "- None.",
    "## Decisions",
    "### DEC-1 — Choice",
    "- Choice: yes.",
    "## Discussion Record",
    "- None.",
    "## Open Questions",
    "- None.",
    "",
  ].join("\n");

const ASSIGNMENT_FILE = "verification/2/assignment.json";

type Fixture = ReturnType<typeof sessionFixture>;

const putAssignment = (f: Fixture, content: unknown) => {
  const file = path.join(f.session, ASSIGNMENT_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });

  fs.writeFileSync(
    file,
    typeof content === "string" ? content : JSON.stringify(content)
  );

  return file;
};

const verifierValueCheck = withFields({
  briefPath: text,
  warnings: optional(listOf(text)),
});

/** Runs `brief verifier` on the given values and returns the exit code, the one output line and, on success, the stored value. */
const runVerifierValues = async (f: Fixture, payload: unknown) => {
  const values = path.join(f.session, "values.json");

  fs.writeFileSync(values, JSON.stringify(payload));
  f.lines.length = 0;

  const exit = await main(
    ["brief", "verifier", values, "--session", f.session, "--host", "codex"],
    f.deps
  );

  const out = f.output();

  return {
    exit,
    out,
    value:
      exit === 0 ? readJson(defined(out.path), verifierValueCheck) : undefined,
  };
};

const runVerifierBrief = async (
  f: Fixture,
  extra: Record<string, string> = {}
) =>
  await runVerifierValues(f, {
    checkoutPath: "checkout",
    base: "base",
    specPath: "spec.md",
    cycle: "1",
    focus: "Cycle 1. Re-check the proof. No test edits.",
    ...extra,
  });

const assertNothingWritten = (f: Fixture) => {
  assert.equal(fs.existsSync(path.join(f.session, "verification")), false);

  assert.equal(fs.existsSync(path.join(f.session, ".state", "briefs")), false);
};

test("assignment path refuses a missing file, an escaping path and a directory before any write", async () => {
  const f = sessionFixture({ memory: true });

  try {
    fs.writeFileSync(path.join(f.root, "outside.json"), "{}");
    fs.writeFileSync(path.join(f.session, "outside.json"), "{}");
    fs.mkdirSync(path.join(f.session, "dir.json"));

    for (const assignmentPath of [
      "verification/2/missing.json",
      "../outside.json",
      "../../../outside.json",
      "dir.json",
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { exit, out } = await runVerifierBrief(f, { assignmentPath });
      assert.equal(exit, 1, assignmentPath);
      assert.equal(out.ok, false);
      assert.equal(out.reason, "invalid-input");

      assert.ok(
        out.summary.includes(
          // NOTE: the refusal summary is documented in toolkit.md; the two must agree.
          `assignmentPath must name an existing file in the session: ${assignmentPath}`
        ),
        out.summary
      );
      assertNothingWritten(f);
    }
  } finally {
    f.cleanup();
  }
});

test("assignment path refuses a link that resolves outside the session before any write", async () => {
  const f = sessionFixture();
  const outside = sessionFixture();

  try {
    fs.writeFileSync(path.join(outside.session, "assignment.json"), "{}");

    fs.symlinkSync(
      outside.session,
      path.join(f.session, "linked"),
      process.platform === "win32" ? "junction" : "dir"
    );

    const { exit, out } = await runVerifierBrief(f, {
      assignmentPath: "linked/assignment.json",
    });

    assert.equal(exit, 1);
    assert.equal(out.reason, "invalid-input");
    assert.ok(out.summary.includes("assignmentPath"));
    assert.ok(out.summary.includes("linked/assignment.json"));
    assertNothingWritten(f);
  } finally {
    outside.cleanup();
    f.cleanup();
  }
});

test("assignment path renders its real path and no warnings for a valid assignment, and none without it", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const spec = f.artifact("coverage.spec.md", assignmentSpec(3));

    const file = putAssignment(f, {
      claims: [
        { id: "A1", req: "REQ-1", claim: "first works" },
        { id: "A2", req: "REQ-2, REQ-3", claim: "second works" },
      ],
    });

    const { exit, value, out } = await runVerifierBrief(f, {
      assignmentPath: ASSIGNMENT_FILE,
      specPath: spec,
    });

    assert.equal(exit, 0, out.summary);
    assert.ok(value);
    assert.equal("warnings" in value, false);
    assert.doesNotMatch(out.summary, /warning/u);

    const brief = fs.readFileSync(value.briefPath, "utf-8");
    assert.ok(brief.includes(`\`${slash(fs.realpathSync(file))}\``), brief);

    const bare = await runVerifierBrief(f);
    assert.equal(bare.exit, 0);
    assert.equal("warnings" in defined(bare.value), false);

    assert.match(
      fs.readFileSync(defined(bare.value).briefPath, "utf-8"),
      /Assignment: none\b/u
    );
  } finally {
    f.cleanup();
  }
});

test("assignment path warns once and still renders the brief for an unparsable assignment", async () => {
  const cases: readonly [string, unknown][] = [
    ["not json", "{ not json"],
    ["a non-object top level", "[]"],
    ["claims missing", { uncovered: [] }],
    ["claims not an array", { claims: {} }],
    ["a claim without req", { claims: [{ id: "A1", claim: "works" }] }],
    ["a blank claim", { claims: [{ id: "A1", req: "REQ-1", claim: " " }] }],
    [
      "a duplicate id",
      {
        claims: [
          { id: "A1", req: "REQ-1", claim: "one" },
          { id: "A1", req: "REQ-2", claim: "two" },
        ],
      },
    ],
    [
      "an id with whitespace",
      { claims: [{ id: "A 1", req: "REQ-1", claim: "works" }] },
    ],
    [
      "uncovered not an array",
      {
        claims: [{ id: "A1", req: "REQ-1", claim: "works" }],
        uncovered: "REQ-2",
      },
    ],
    [
      "an uncovered entry without reason",
      {
        claims: [{ id: "A1", req: "REQ-1", claim: "works" }],
        uncovered: [{ req: "REQ-2" }],
      },
    ],
  ];

  for (const [label, content] of cases) {
    const f = sessionFixture({ memory: true });

    try {
      putAssignment(f, content);

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { exit, value, out } = await runVerifierBrief(f, {
        assignmentPath: ASSIGNMENT_FILE,
      });

      assert.equal(exit, 0, label);
      assert.equal(defined(value).warnings?.length, 1, label);

      assert.ok(
        defined(value?.warnings?.[0]).startsWith(
          `assignmentPath ${ASSIGNMENT_FILE} cannot be parsed: `
        ),
        `${label}: ${value?.warnings?.join("|")}`
      );
      assert.match(out.summary, /1 warning/u, label);
      assert.ok(fs.existsSync(defined(value).briefPath), label);
    } finally {
      f.cleanup();
    }
  }
});

test("assignment path warns for each governing REQ that no claim or uncovered entry names", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const spec = f.artifact("coverage.spec.md", assignmentSpec(12));

    putAssignment(f, {
      claims: [{ id: "A1", req: "REQ-1; REQ-10", claim: "first works" }],
      uncovered: [{ req: "REQ-2, REQ-12", reason: "later" }],
    });

    const { value } = await runVerifierBrief(f, {
      assignmentPath: ASSIGNMENT_FILE,
      specPath: spec,
    });

    assert.deepEqual(defined(value).warnings, [
      "assignment omits REQ-3, REQ-4, REQ-5, REQ-6, REQ-7, REQ-8, REQ-9, REQ-11",
    ]);

    putAssignment(f, {
      claims: [{ id: "A1", req: "REQ-1", claim: "first works" }],
      uncovered: [{ req: "REQ-2", reason: "later" }],
    });

    const three = f.artifact("three.spec.md", assignmentSpec(3));

    const partial = await runVerifierBrief(f, {
      assignmentPath: ASSIGNMENT_FILE,
      specPath: three,
    });

    assert.deepEqual(defined(partial.value).warnings, [
      "assignment omits REQ-3",
    ]);
    assert.match(partial.out.summary, /1 warning/u);
  } finally {
    f.cleanup();
  }
});

test("assignment path warns that coverage is not checked for an unreadable spec and for a spec without a REQ list", async () => {
  const f = sessionFixture({ memory: true });

  try {
    putAssignment(f, {
      claims: [{ id: "A1", req: "REQ-1", claim: "first works" }],
    });

    const noList = f.artifact("plain.spec.md", "# Plain\nno requirements\n");

    for (const specPath of ["missing.spec.md", noList]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { exit, value } = await runVerifierBrief(f, {
        assignmentPath: ASSIGNMENT_FILE,
        specPath,
      });

      assert.equal(exit, 0, specPath);

      assert.deepEqual(defined(value).warnings, [
        `specPath ${specPath} cannot be read; assignment REQ coverage not checked`,
      ]);
    }
  } finally {
    f.cleanup();
  }
});

test("assignment path warns that the file cannot be read when the read fails after the path check", async (t) => {
  const f = sessionFixture({ memory: true });

  try {
    putAssignment(f, { claims: [] });
    const real = fs.readFileSync;

    t.mock.method(
      fs,
      "readFileSync",
      (file: fs.PathOrFileDescriptor, options?: BufferEncoding | null) => {
        if (typeof file === "string" && file.endsWith("assignment.json")) {
          throw new Error("EIO");
        }

        return real(file, options);
      }
    );

    const { exit, value } = await runVerifierBrief(f, {
      assignmentPath: ASSIGNMENT_FILE,
    });

    assert.equal(exit, 0);

    assert.deepEqual(defined(value).warnings, [
      `assignmentPath ${ASSIGNMENT_FILE} cannot be parsed: cannot be read`,
    ]);
  } finally {
    f.cleanup();
  }
});

// NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
test("verifier brief states the assignment is read-only and asks for added rows, concerns and a concern count", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const file = putAssignment(f, {
      claims: [{ id: "A1", req: "REQ-1", claim: "first works" }],
    });

    const { value } = await runVerifierBrief(f, {
      assignmentPath: ASSIGNMENT_FILE,
    });

    const brief = fs.readFileSync(defined(value).briefPath, "utf-8");

    const scope = defined(
      brief.split("\n\n").find((part) => part.includes("Your write scope"))
    );

    assert.ok(
      scope.includes(
        // NOTE: the rendered brief must carry this template clause.
        "gap-filling tests in dedicated test files that test cleanup may edit, never the read-only assignment."
      ),
      scope
    );
    assert.ok(
      brief.includes(`Assignment: \`${slash(fs.realpathSync(file))}\``)
    );

    for (const pattern of [
      // NOTE: the rendered brief must carry this template clause.
      /Grade each assigned claim under its `id`, `req` and unchanged `claim` text/u,
      // NOTE: the rendered brief must carry this template clause.
      /with `none`, choose claims that cover each spec REQ/u,
      /`A1\.<k>`/u,
      /`"added": true`/u,
      /`<k>` counts from 1 within the cycle/u,
      // NOTE: the rendered brief must carry this template clause.
      /A concern questions the assignment \(claim list, scope, method or outcome\)/u,
      /not an issue or a limit/u,
      /`concerns`[^\n]*`C<n>`[^\n]*`questions`[^\n]*`evidence`[^\n]*`alternative`/u,
      /report[^\n]*each concern as in `concerns`/u,
      // NOTE: the rendered brief must carry this template clause.
      /Add no other keys but `added`/u,
      /`concerns: <n>`/u,
      /"rows":\[\{"id":"A1"/u,
    ]) {
      assert.match(brief, pattern);
    }

    assert.doesNotMatch(brief, /"id":"C1","req"/u);
  } finally {
    f.cleanup();
  }
});

test("verifier brief quality slice drops the document layers bullet that the verifier does not judge", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { value } = await runVerifierBrief(f);
    const brief = fs.readFileSync(defined(value).briefPath, "utf-8");

    const quality = defined(
      defined(brief.split("## Quality")[1]).split("## Report")[0]
    );

    assert.doesNotMatch(quality, /Altitude/u);
    assert.doesNotMatch(quality, /document layers/u);
    assert.match(quality, /\*\*correctness\*\*/u);
  } finally {
    f.cleanup();
  }
});

// SECTION: verifier cycle value and brief record

const seedVerification = async (
  f: Fixture,
  cycle: number,
  data: JsonObject = {}
) =>
  await appendRecord(
    f.session,
    {
      kind: "integrate",
      by: "orchestrator",
      key: `seed:${cycle}:${JSON.stringify(data)}`,
      data: {
        phase: "verification",
        cycle,
        outcome: "no-op",
        head: "a".repeat(40),
        reason: "seed",
        open: [],
        ...data,
      },
    },
    f.deps
  );

const briefRecords = (f: Fixture) =>
  foldLedger(f.session).records.filter(
    (row) => row.data["phase"] === "verification-brief"
  );

test("brief record: the cycle value renders the cycle directory, the claims path and the cycle in every identifier", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit, value, out } = await runVerifierBrief(f, {
      cycle: "3",
      focus: "Cycle 7. Re-check the proof. No test edits.",
    });

    assert.equal(exit, 0, out.summary);
    const brief = fs.readFileSync(defined(value).briefPath, "utf-8");
    const cycleDir = slash(path.join(f.session, "verification", "3"));

    assert.ok(brief.includes(`Store artifacts in \`${cycleDir}/\`.`), brief);
    assert.ok(brief.includes(`${cycleDir}/claims.json`));
    assert.ok(fs.existsSync(cycleDir));
    assert.equal(
      fs.existsSync(path.join(f.session, "verification", "7")),
      false
    );
    assert.ok(brief.includes("append `## Cycle 3`"));
    assert.ok(brief.includes("`A3.<k>`"));
    assert.ok(brief.includes("`3:V<k>`"));
    assert.ok(brief.includes('"evidence":["verification/3/a.json"]'));

    for (const stale of ["/<n>/", "## Cycle <n>", "<n>:V<k>", "focus cycle"]) {
      assert.equal(brief.includes(stale), false, stale);
    }

    for (const kept of ["V<n>", "C<n>", "issues: <n>", "concerns: <n>"]) {
      assert.ok(brief.includes(kept), kept);
    }

    assert.ok(
      fs.statSync(
        path.join(
          f.deps.skillRoot,
          "references",
          "templates",
          "verifier-brief.md"
        )
      ).size <= 5149
    );
  } finally {
    f.cleanup();
  }
});

test("brief record: a missing or malformed cycle refuses before any file or record is written", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const base = {
      checkoutPath: "checkout",
      base: "base",
      specPath: "spec.md",
      focus: "Cycle 2. Re-check the proof.",
    };

    const missing = await runVerifierValues(f, base);
    assert.equal(missing.exit, 1);
    assert.equal(missing.out.reason, "invalid-input");
    assert.ok(missing.out.summary.includes("Missing value cycle"));
    assertNothingWritten(f);

    for (const cycle of [3, "03", "0", "1/2", "..", "3 ", "9007199254740993"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { exit, out } = await runVerifierValues(f, { ...base, cycle });
      assert.equal(exit, 1, String(cycle));
      assert.equal(out.reason, "invalid-input", String(cycle));
      assertNothingWritten(f);
      assert.equal(foldLedger(f.session).records.length, 0);

      if (typeof cycle === "string") {
        assert.ok(
          out.summary.includes(
            "cycle must be a positive decimal integer without a leading zero"
          ),
          out.summary
        );
      }
    }
  } finally {
    f.cleanup();
  }
});

test("brief record: a valid call appends one tool record whose brief path resolves, and a second call adds a distinct key", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const first = await runVerifierBrief(f, { cycle: "2" });
    assert.equal(first.exit, 0, first.out.summary);

    const [record, ...rest] = briefRecords(f);
    assert.equal(rest.length, 0);
    assert.equal(defined(record).kind, "integrate");
    assert.equal(defined(record).by, "tool");
    assert.equal(defined(record).key, "verification-brief:2:verifier-1.md");

    assert.deepEqual(defined(record).data, {
      phase: "verification-brief",
      cycle: 2,
      briefs: [".state/briefs/verifier-1.md"],
    });

    assert.equal(
      path.join(f.session, ".state", "briefs", "verifier-1.md"),
      defined(first.value).briefPath
    );
    assert.ok(fs.existsSync(defined(first.value).briefPath));

    const second = await runVerifierBrief(f, { cycle: "2" });
    assert.equal(second.exit, 0, second.out.summary);

    assert.deepEqual(
      briefRecords(f).map((row) => row.key),
      [
        "verification-brief:2:verifier-1.md",
        "verification-brief:2:verifier-2.md",
      ]
    );
  } finally {
    f.cleanup();
  }
});

test("brief record: a refused assignment path appends no record", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit } = await runVerifierBrief(f, {
      assignmentPath: "verification/2/missing.json",
    });

    assert.equal(exit, 1);
    assert.equal(foldLedger(f.session).records.length, 0);
    assertNothingWritten(f);
  } finally {
    f.cleanup();
  }
});

test("brief record: an fsync failure after the brief write keeps the brief, leaves the ledger bytes and lets a retry write a new key", async (t) => {
  const f = sessionFixture({ memory: true });

  try {
    await appendRecord(
      f.session,
      { kind: "note", by: "orchestrator", key: "seed", data: { text: "seed" } },
      f.deps
    );

    const ledgerFile = path.join(f.session, "ledger.jsonl");
    const before = fs.readFileSync(ledgerFile, "utf-8");

    const fsync = t.mock.method(fs, "fsyncSync", () => {
      throw new Error("fsync failed");
    });

    let failed: Awaited<ReturnType<typeof runVerifierBrief>>;

    try {
      failed = await runVerifierBrief(f, { cycle: "2" });
    } finally {
      fsync.mock.restore();
    }

    assert.notEqual(failed.exit, 0);
    assert.equal(failed.out.ok, false);
    assert.equal(fs.readFileSync(ledgerFile, "utf-8"), before);
    assert.equal(briefRecords(f).length, 0);

    assert.ok(
      fs.existsSync(path.join(f.session, ".state", "briefs", "verifier-1.md"))
    );

    const retry = await runVerifierBrief(f, { cycle: "2" });
    assert.equal(retry.exit, 0, retry.out.summary);

    assert.deepEqual(
      briefRecords(f).map((row) => [row.key, row.data["briefs"]]),
      [["verification-brief:2:verifier-2.md", [".state/briefs/verifier-2.md"]]]
    );
  } finally {
    f.cleanup();
  }
});

test("brief record: a cycle other than the next warns once and still writes the brief and the record", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const first = await runVerifierBrief(f, { cycle: "1" });
    assert.equal(first.exit, 0);
    assert.equal("warnings" in defined(first.value), false);

    await seedVerification(f, 2, { target: "other" });

    const next = await runVerifierBrief(f, { cycle: "3" });
    assert.equal("warnings" in defined(next.value), false);

    for (const cycle of ["2", "5"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { exit, value } = await runVerifierBrief(f, { cycle });
      assert.equal(exit, 0, cycle);

      assert.deepEqual(defined(value).warnings, [
        `cycle ${cycle} is not the next cycle 3`,
      ]);
      assert.ok(fs.existsSync(defined(value).briefPath));
    }

    assert.equal(briefRecords(f).length, 4);
  } finally {
    f.cleanup();
  }
});

test("brief record: a re-check keeps its cycle without a warning after a launch boundary record", async () => {
  const f = sessionFixture({ memory: true });

  try {
    fs.mkdirSync(path.join(f.session, "verification"), { recursive: true });
    fs.writeFileSync(path.join(f.session, "verification", "report.txt"), "r");

    await seedVerification(f, 2, {
      outcome: "partial",
      open: ["2:V0"],
      report: "verification/report.txt",
    });

    const recheck = await runVerifierBrief(f, { cycle: "2" });
    assert.equal(recheck.exit, 0);
    assert.equal("warnings" in defined(recheck.value), false);

    await seedVerification(f, 2, { open: [] });

    const reused = await runVerifierBrief(f, { cycle: "2" });

    assert.deepEqual(defined(reused.value).warnings, [
      "cycle 2 is not the next cycle 3",
    ]);
  } finally {
    f.cleanup();
  }
});

// SECTION: verifier lanes

const LANE_ASSIGNMENT = "verification/3/assignment.json";

const laneValueCheck = withFields({
  briefPath: text,
  bytes: numeric,
  evidenceDir: text,
  warnings: optional(listOf(text)),
  lanes: optional(
    listOf(
      withFields({
        lane: numeric,
        briefPath: text,
        bytes: numeric,
        evidenceDir: text,
      })
    )
  ),
  waves: optional(listOf(listOf(numeric))),
});

const LANE_CLAIMS = [
  { id: "A1", req: "REQ-1", claim: "first works" },
  { id: "A2", req: "REQ-1", claim: "second works" },
  { id: "A3", req: "REQ-1", claim: "third works" },
];

const LANE_CONFIG = {
  reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
};

const withLimit = (limit: number) => ({
  ...LANE_CONFIG,
  "write-concurrency": limit,
});

const plainLanes = (count: number) =>
  Array.from({ length: count }, () => ({ claims: [], resources: [] }));

/** Points `f` at a skill root with the verifier templates and a `config.jsonc` (none when `config` is null; a string is written as is). */
const laneSkill = (f: Fixture, config: unknown) => {
  const source = path.resolve("skills/dispatch");
  const skill = path.join(f.root, "lane-skill");
  const templates = path.join(skill, "references", "templates");

  fs.mkdirSync(templates, { recursive: true });

  for (const name of ["verifier-brief.md", "quality-bar.md"]) {
    fs.copyFileSync(
      path.join(source, "references", "templates", name),
      path.join(templates, name)
    );
  }

  fs.copyFileSync(
    path.join(source, "references", "spec-stage.md"),
    path.join(skill, "references", "spec-stage.md")
  );

  const configFile = path.join(skill, "config.jsonc");

  fs.rmSync(configFile, { force: true });

  if (config !== null) {
    fs.writeFileSync(
      configFile,
      typeof config === "string" ? config : JSON.stringify(config)
    );
  }

  f.deps.skillRoot = skill;
};

/** Writes the assignment and renders `brief verifier` over it on a skill root holding `config`; the default cycle 3 warns that it is not the next cycle. */
const runLanes = async (
  f: Fixture,
  lanes: unknown,
  extra: Record<string, string> = {},
  config: unknown = LANE_CONFIG
) => {
  laneSkill(f, config);

  const file = path.join(f.session, LANE_ASSIGNMENT);
  fs.mkdirSync(path.dirname(file), { recursive: true });

  fs.writeFileSync(
    file,
    JSON.stringify({
      claims: LANE_CLAIMS,
      ...(lanes !== undefined && { lanes }),
    })
  );

  const run = await runVerifierBrief(f, {
    cycle: "3",
    focus: "Cycle 7, checks passed, test edits permitted.",
    assignmentPath: LANE_ASSIGNMENT,
    ...extra,
  });

  return {
    ...run,
    lanes:
      run.exit === 0
        ? readJson(defined(run.out.path), laneValueCheck)
        : undefined,
  };
};

const briefText = (file: string) => fs.readFileSync(file, "utf-8");

const focusOf = (brief: string) =>
  brief.slice(
    brief.indexOf("Focus: ") + "Focus: ".length,
    brief.indexOf(". Assignment: ")
  );

const STOP_RULE = (number: number) =>
  `Before a claim binds or changes a mutable resource that entry ${number} does not list in resources, stop that claim, grade it not proved and report a concern.`;

const UNKNOWN_RULE =
  // NOTE: the rendered brief must carry this template clause.
  "This lane runs alone and owns every resource while it runs; name each mutable resource that a claim binds or changes in a concern.";

test("verifier lanes: no lanes, an empty list and one lane render one brief as before", async () => {
  for (const lanes of [
    undefined,
    [],
    [{ claims: ["A1"], resources: ["db"] }],
  ]) {
    const f = sessionFixture({ memory: true });

    try {
      const spec = f.artifact("one.spec.md", assignmentSpec(1));

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const run = await runLanes(f, lanes, { cycle: "1", specPath: spec });
      assert.equal(run.exit, 0, run.out.summary);
      const result = defined(run.lanes);
      assert.equal("lanes" in result, false);
      assert.equal("waves" in result, false);
      assert.equal("warnings" in result, false, JSON.stringify(result));
      assert.doesNotMatch(run.out.summary, /lane/u);

      assert.equal(result.evidenceDir, path.join(f.session, "verification"));
      const brief = briefText(result.briefPath);
      const cycleDir = slash(path.join(f.session, "verification", "1"));
      assert.ok(brief.includes(`${cycleDir}/claims.json`));
      assert.ok(brief.includes(`Store artifacts in \`${cycleDir}/\`.`));
      assert.ok(brief.includes("`<k>` counts from 1 within the cycle"));
      assert.ok(brief.includes("numbering from 1 in the cycle"));
      assert.ok(brief.includes('"evidence":["verification/1/a.json"]'));

      assert.ok(
        brief.includes("Cycle 7, checks passed, test edits permitted.")
      );
      assert.equal(fs.existsSync(`${cycleDir}/lane-1`), false);

      assert.deepEqual(
        briefRecords(f).map((row) => row.data["briefs"]),
        [[".state/briefs/verifier-1.md"]]
      );
    } finally {
      f.cleanup();
    }
  }
});

test("verifier brief names report.txt", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const spec = f.artifact("one.spec.md", assignmentSpec(1));
    const single = await runLanes(f, undefined, { cycle: "1", specPath: spec });
    assert.equal(single.exit, 0, single.out.summary);
    const root = slash(f.session);

    const one = briefText(defined(single.lanes).briefPath);
    assert.ok(one.includes(`${root}/verification/report.txt`));
    assert.doesNotMatch(one, /report\.md/u);
  } finally {
    f.cleanup();
  }
});

test("verifier lanes: a lane list that cannot be parsed warns and renders one brief", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const spec = f.artifact("one.spec.md", assignmentSpec(1));

    const { exit, lanes } = await runLanes(
      f,
      [
        { claims: ["A1"], resources: "none" },
        { claims: ["A2"], resources: [] },
      ],
      { cycle: "1", specPath: spec }
    );

    assert.equal(exit, 0);
    const result = defined(lanes);
    assert.equal("lanes" in result, false);
    assert.equal("waves" in result, false);
    assert.equal(result.warnings?.length, 1);

    assert.match(
      defined(result.warnings?.[0]),
      /^assignment lanes cannot be parsed: .+; one brief rendered$/u
    );
    assert.equal(briefRecords(f).length, 1);

    assert.equal(
      fs.readdirSync(path.join(f.session, ".state", "briefs")).length,
      1
    );
  } finally {
    f.cleanup();
  }
});

test("verifier lanes: three lanes render three briefs in their own directories with waves and one record", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit, out, lanes } = await runLanes(f, [
      { claims: ["A1", "A2"], resources: ["db"] },
      { claims: ["A3"], resources: ["port 5432"], testEdits: true },
      { claims: [], resources: [] },
    ]);

    assert.equal(exit, 0, out.summary);
    const result = defined(lanes);
    const root = slash(f.session);
    assert.match(out.summary, /3 lane briefs in 1 wave(?!s)/u);
    assert.deepEqual(result.waves, [[1, 2, 3]]);
    assert.equal(result.evidenceDir, path.join(f.session, "verification"));
    const entries = defined(result.lanes);
    assert.equal(entries.length, 3);
    assert.equal(result.briefPath, entries[0]?.briefPath);
    assert.equal(result.bytes, entries[0]?.bytes);

    for (const [index, entry] of entries.entries()) {
      const number = index + 1;
      const laneDir = `${root}/verification/3/lane-${number}`;
      assert.equal(entry.lane, number);

      assert.equal(
        entry.briefPath,
        path.join(f.session, ".state", "briefs", `verifier-${number}.md`)
      );
      assert.equal(
        entry.evidenceDir,
        path.join(f.session, "verification", "3", `lane-${number}`)
      );
      assert.ok(fs.existsSync(entry.evidenceDir));
      const brief = briefText(entry.briefPath);
      assert.equal(entry.bytes, Buffer.byteLength(brief));

      for (const named of [
        `${laneDir}/report.txt`,
        `${laneDir}/claims.json`,
        `Store artifacts in \`${laneDir}/\`.`,
        `evidence under \`${laneDir}\` and, only with`,
        `"evidence":["verification/3/lane-${number}/a.json"]`,
        `\`<k>\` counts from ${number}01 within the cycle`,
        `numbering from ${number}01 in the cycle`,
      ]) {
        assert.ok(brief.includes(named), `${number}: ${named}`);
      }

      // oxlint-disable-next-line eslint/no-useless-escape -- the class escapes keep the session path literal inside the pattern
      const escaped = root.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`);

      const sessionPaths = defined(
        brief.match(new RegExp(`${escaped}/verification[^\\s\`"]*`, "gu"))
      );

      for (const found of sessionPaths) {
        if (!found.endsWith("assignment.json")) {
          assert.ok(found.startsWith(laneDir), `${number}: ${found}`);
        }
      }

      assert.equal(brief.includes("verification/7/"), false);
      assert.equal(brief.includes(f.session), path.sep === "/");

      const focus = focusOf(brief);
      assert.equal(brief.split(focus).length, 2, "focus appears once");
      assert.equal(focus.includes("`"), false);
      assert.ok(focus.startsWith("Cycle 7, checks passed. Lane "), focus);
      const phrase = number === 2 ? "test edits permitted" : "no test edits";

      assert.ok(
        focus.includes(
          `Lane ${number} of 3: grade only the claims of entry ${number} of lanes in the assignment; ${phrase}.`
        ),
        focus
      );
      assert.ok(focus.endsWith(STOP_RULE(number)), focus);
      assert.equal(focus.includes("test edits permitted"), number === 2, focus);
    }

    assert.deepEqual(
      briefRecords(f).map((row) => [row.key, row.data["briefs"]]),
      [
        [
          "verification-brief:3:verifier-1.md",
          [1, 2, 3].map((n) => `.state/briefs/verifier-${n}.md`),
        ],
      ]
    );
  } finally {
    f.cleanup();
  }
});

test("verifier lanes: test edits need a permitting call focus and an unknown lane runs alone with its own focus rule", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const lanes = [
      { claims: ["A1"], resources: [], testEdits: true },
      { claims: ["A2"], resources: "unknown" },
      { claims: ["A3"] },
    ];

    const { exit, lanes: value } = await runLanes(f, lanes, {
      focus: "Cycle 3, checks passed.",
    });

    assert.equal(exit, 0);
    const result = defined(value);
    assert.deepEqual(result.waves, [[1], [2], [3]]);

    const [first, second] = defined(result.lanes).map((entry) =>
      focusOf(briefText(entry.briefPath))
    );

    assert.ok(defined(first).includes("; no test edits."), first);
    assert.ok(defined(second).endsWith(UNKNOWN_RULE), second);
    assert.equal(defined(second).includes("stop that claim"), false);
  } finally {
    f.cleanup();
  }
});

test("verifier lanes: a failed write of lane 2 keeps lane 1, appends no record and a retry renders every lane again", async (t) => {
  const f = sessionFixture({ memory: true });

  try {
    const lanes = [
      { claims: ["A1"], resources: ["db"] },
      { claims: ["A2"], resources: ["cache"] },
      { claims: ["A3"], resources: [] },
    ];

    const real = fs.writeFileSync;

    const mocked = t.mock.method(
      fs,
      "writeFileSync",
      (
        file: fs.PathOrFileDescriptor,
        data: string | NodeJS.ArrayBufferView,
        options?: fs.WriteFileOptions
      ) => {
        if (typeof file === "string" && file.endsWith("verifier-2.md")) {
          throw new Error("disk full");
        }

        real(file, data, options);
      }
    );

    let failed: Awaited<ReturnType<typeof runLanes>>;

    try {
      failed = await runLanes(f, lanes);
    } finally {
      mocked.mock.restore();
    }

    assert.notEqual(failed.exit, 0);
    assert.equal(failed.out.ok, false);
    const briefs = path.join(f.session, ".state", "briefs");
    assert.ok(fs.existsSync(path.join(briefs, "verifier-1.md")));
    assert.equal(fs.existsSync(path.join(briefs, "verifier-2.md")), false);
    assert.equal(briefRecords(f).length, 0);

    const retry = await runLanes(f, lanes);
    assert.equal(retry.exit, 0, retry.out.summary);

    assert.deepEqual(
      defined(retry.lanes?.lanes).map((entry) =>
        path.basename(entry.briefPath)
      ),
      ["verifier-2.md", "verifier-3.md", "verifier-4.md"]
    );

    assert.deepEqual(
      briefRecords(f).map((row) => [row.key, row.data["briefs"]]),
      [
        [
          "verification-brief:3:verifier-2.md",
          [2, 3, 4].map((n) => `.state/briefs/verifier-${n}.md`),
        ],
      ]
    );

    for (const number of [1, 2, 3]) {
      assert.ok(
        fs.existsSync(
          path.join(f.session, "verification", "3", `lane-${number}`)
        )
      );
    }
  } finally {
    f.cleanup();
  }
});

test("verifier lanes: two lanes that name one resource refuse before anything is written", async () => {
  const cases: [string, unknown, string][] = [
    [
      "case and spacing",
      [
        { claims: ["A1"], resources: ["DB"] },
        { claims: ["A2"], resources: ["  db "] },
      ],
      "lanes 1 and 2 both name resource DB",
    ],
    [
      "an unknown lane between them",
      [
        { claims: ["A1"], resources: ["port 80", "DB"] },
        { claims: ["A2"], resources: "unknown" },
        { claims: ["A3"], resources: ["db"] },
      ],
      "lanes 1 and 3 both name resource DB",
    ],
  ];

  for (const [label, lanes, message] of cases) {
    const f = sessionFixture({ memory: true });

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { exit, out } = await runLanes(f, lanes);
      assert.equal(exit, 1, label);
      assert.equal(out.reason, "invalid-input", label);
      assert.ok(out.summary.includes(message), out.summary);

      assert.equal(
        fs.existsSync(path.join(f.session, ".state", "briefs")),
        false
      );
      assert.equal(foldLedger(f.session).records.length, 0);

      assert.deepEqual(
        fs.readdirSync(path.join(f.session, "verification", "3")),
        ["assignment.json"]
      );
    } finally {
      f.cleanup();
    }
  }
});

test("verifier lanes: unknown resources in two lanes do not refuse, and claim and lane gaps warn without stopping the render", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const spec = f.artifact("one.spec.md", assignmentSpec(1));
    const extra = { cycle: "1", specPath: spec };

    const unknown = await runLanes(
      f,
      [
        { claims: ["A1"], resources: "unknown" },
        { claims: ["A2"], resources: "unknown" },
      ],
      extra
    );

    assert.equal(unknown.exit, 0, unknown.out.summary);
    assert.deepEqual(unknown.lanes?.waves, [[1], [2]]);

    const warned = await runLanes(
      f,
      [{ claims: ["A1"] }, { claims: ["A1", "A9"] }, { claims: [] }],
      extra
    );

    assert.equal(warned.exit, 0, warned.out.summary);
    assert.equal(defined(warned.lanes?.lanes).length, 3);

    assert.deepEqual(warned.lanes?.warnings, [
      "claim A2 is in no lane",
      "claim A3 is in no lane",
      "claim A1 is in lanes 1, 2",
      "lane 3 names no assigned claim",
    ]);
    assert.match(warned.out.summary, /4 warnings/u);
    assert.equal(briefRecords(f).length, 2);
  } finally {
    f.cleanup();
  }
});

test("verifier lanes: write-concurrency 2 splits five plain lanes into waves of two", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit, out, lanes } = await runLanes(
      f,
      plainLanes(5),
      {},
      withLimit(2)
    );

    assert.equal(exit, 0, out.summary);
    assert.deepEqual(defined(lanes).waves, [[1, 2], [3, 4], [5]]);
  } finally {
    f.cleanup();
  }
});

test("verifier lanes: an omitted write-concurrency splits six plain lanes into waves of five", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit, out, lanes } = await runLanes(f, plainLanes(6));

    assert.equal(exit, 0, out.summary);
    assert.deepEqual(defined(lanes).waves, [[1, 2, 3, 4, 5], [6]]);
  } finally {
    f.cleanup();
  }
});

test("verifier lanes: a missing or invalid config splits six plain lanes into waves of five", async () => {
  for (const config of [null, '{"unknown":true}']) {
    const f = sessionFixture({ memory: true });

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { exit, out, lanes } = await runLanes(f, plainLanes(6), {}, config);

      assert.equal(exit, 0, out.summary);
      assert.deepEqual(defined(lanes).waves, [[1, 2, 3, 4, 5], [6]]);
    } finally {
      f.cleanup();
    }
  }
});

// NOTE: shipped brief-template sentences render verbatim; the assertions guard which briefs carry or omit each rule.
test("verifier lanes: write-concurrency 1 renders one brief for independent lanes and warns", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const spec = f.artifact("one.spec.md", assignmentSpec(1));

    const { exit, out, lanes } = await runLanes(
      f,
      [
        { claims: ["A1"], resources: ["db"] },
        { claims: ["A2"], resources: ["port 5432"], testEdits: true },
      ],
      { cycle: "1", specPath: spec },
      withLimit(1)
    );

    assert.equal(exit, 0, out.summary);
    const result = defined(lanes);
    assert.equal("lanes" in result, false);
    assert.equal("waves" in result, false);
    assert.deepEqual(result.warnings, [
      "claim A3 is in no lane",
      // NOTE: the lane warning is documented in verifier-lanes.md; the two must agree.
      "write-concurrency is 1; lanes ignored; one brief rendered",
    ]);
    assert.equal(briefRecords(f).length, 1);
    assert.deepEqual(fs.readdirSync(path.join(f.session, ".state", "briefs")), [
      "verifier-1.md",
    ]);
    assert.equal(
      fs.existsSync(path.join(f.session, "verification", "1", "lane-1")),
      false
    );
  } finally {
    f.cleanup();
  }
});

test("verifier lanes: write-concurrency 1 still refuses two lanes that name one resource", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit, out } = await runLanes(
      f,
      [
        { claims: ["A1"], resources: ["db"] },
        { claims: ["A2"], resources: ["DB"] },
      ],
      {},
      withLimit(1)
    );

    assert.equal(exit, 1);
    assert.equal(out.reason, "invalid-input");
    assert.ok(
      out.summary.includes("lanes 1 and 2 both name resource db"),
      out.summary
    );
    assert.equal(
      fs.existsSync(path.join(f.session, ".state", "briefs")),
      false
    );
    assert.equal(foldLedger(f.session).records.length, 0);
  } finally {
    f.cleanup();
  }
});

// SECTION: orchestrator brief
const ORCHESTRATOR_VALUES = {
  controllerPaths: "`skills/dispatch` (fixed controller paths)",
  designSession: "`docs/design-session` with `design.md`",
  specPath: "`docs/design-session/spec.md`",
  incrementSession: "`docs/increment-session` (increment `one`)",
  level: "medium",
  parentModelEffort: "claude-sonnet, high",
  priorWalkthroughs: "none",
  launchAuthority: "native subagents, inherited from the parent",
  incrementFacts: [
    "Plan pinned at governed hash sha256:abc",
    "Scope: brief actions",
  ],
};

const orchestratorBriefCheck = withFields({
  briefPath: text,
  bytes: numeric,
});

// The template and the delegation sources are the only files the action reads, so a copy with a chosen config sets the diagnostics state.
const orchestratorSkillRoot = (f: Fixture, name: string, config?: string) => {
  const root = path.join(f.root, name);
  const templates = path.join(root, "references", "templates");

  fs.mkdirSync(templates, { recursive: true });
  fs.copyFileSync(
    path.join(
      f.deps.skillRoot,
      "references",
      "templates",
      "increment-orchestrator-brief.md"
    ),
    path.join(templates, "increment-orchestrator-brief.md")
  );

  copyDelegationSources(root, f.deps.skillRoot);

  if (config !== undefined) {
    fs.writeFileSync(path.join(root, "config.jsonc"), config);
  }

  return root;
};

/** Runs `brief orchestrator` on the given values and returns the exit code, the output and, on success, the stored value. */
const runOrchestratorBrief = async (
  f: Fixture,
  payload: unknown,
  skillRoot = f.deps.skillRoot,
  osPlatform?: NodeJS.Platform
) => {
  const values = path.join(f.session, "orchestrator-values.json");

  fs.writeFileSync(values, JSON.stringify(payload));
  f.lines.length = 0;

  const exit = await main(
    [
      "brief",
      "orchestrator",
      values,
      "--session",
      f.session,
      "--host",
      "codex",
    ],
    osPlatform === undefined
      ? { ...f.deps, skillRoot }
      : { ...f.deps, skillRoot, osPlatform }
  );

  const out = f.output();

  return {
    exit,
    out,
    value:
      exit === 0
        ? readJson(defined(out.path), orchestratorBriefCheck)
        : undefined,
  };
};

const orchestratorBriefs = (f: Fixture) =>
  path.join(f.session, ".state", "briefs");

test("brief orchestrator renders every value into the first orchestrator brief", async () => {
  const f = sessionFixture();

  try {
    const { exit, out, value } = await runOrchestratorBrief(
      f,
      ORCHESTRATOR_VALUES
    );

    assert.equal(exit, 0, out.summary);
    const file = path.join(orchestratorBriefs(f), "orchestrator-1.md");
    const brief = fs.readFileSync(file, "utf-8");

    assert.equal(defined(value).briefPath, file);
    assert.equal(defined(value).bytes, Buffer.byteLength(brief));
    assert.ok(
      brief.includes(`- Governing spec: ${ORCHESTRATOR_VALUES.specPath}`)
    );
    assert.ok(
      brief.includes(`- Inherited level: ${ORCHESTRATOR_VALUES.level}`)
    );
    assert.ok(
      brief.includes(
        `- Launch authority: ${ORCHESTRATOR_VALUES.launchAuthority}`
      )
    );

    for (const fact of ORCHESTRATOR_VALUES.incrementFacts) {
      assert.ok(brief.includes(fact), fact);
    }

    assert.doesNotMatch(brief, /\{\{\w+\}\}/u);
    assert.doesNotMatch(brief, /\]\(\.\.\//u);
  } finally {
    f.cleanup();
  }
});

test("brief orchestrator states that no increment facts are given when the list is absent", async () => {
  const f = sessionFixture();

  try {
    const { incrementFacts: _incrementFacts, ...payload } = ORCHESTRATOR_VALUES;

    const { exit, value, out } = await runOrchestratorBrief(f, payload);

    assert.equal(exit, 0, out.summary);
    assert.match(
      fs.readFileSync(defined(value).briefPath, "utf-8"),
      /- Increment facts:\nnone\n/u
    );
  } finally {
    f.cleanup();
  }
});

test("brief orchestrator refuses a missing or unknown value and writes no brief", async () => {
  const f = sessionFixture();

  try {
    const { specPath: _specPath, ...missing } = ORCHESTRATOR_VALUES;

    const refusedMissing = await runOrchestratorBrief(f, missing);

    assert.equal(refusedMissing.exit, 1);
    assert.match(refusedMissing.out.summary, /Missing value specPath/u);

    const unknown = { ...ORCHESTRATOR_VALUES, extra: "value" };
    const refusedUnknown = await runOrchestratorBrief(f, unknown);

    assert.equal(refusedUnknown.exit, 1);
    assert.match(refusedUnknown.out.summary, /Unknown value extra/u);
    assert.equal(fs.existsSync(orchestratorBriefs(f)), false);
  } finally {
    f.cleanup();
  }
});

test("brief orchestrator takes the next number on each render", async () => {
  const f = sessionFixture();

  try {
    const first = await runOrchestratorBrief(f, ORCHESTRATOR_VALUES);
    const second = await runOrchestratorBrief(f, ORCHESTRATOR_VALUES);

    assert.equal(first.exit, 0, first.out.summary);
    assert.equal(second.exit, 0, second.out.summary);
    assert.equal(
      defined(second.value).briefPath,
      path.join(orchestratorBriefs(f), "orchestrator-2.md")
    );
    assert.ok(fs.existsSync(defined(first.value).briefPath));
  } finally {
    f.cleanup();
  }
});

test("brief orchestrator embeds the child-orchestrator delegation, host, OS and diagnostics sections", async () => {
  const f = sessionFixture();

  try {
    const disabled = orchestratorSkillRoot(f, "skill-disabled");

    const enabled = orchestratorSkillRoot(
      f,
      "skill-enabled",
      '{ "diagnostics": true }'
    );

    const read = async (skillRoot: string, osPlatform: NodeJS.Platform) => {
      const run = await runOrchestratorBrief(
        f,
        ORCHESTRATOR_VALUES,
        skillRoot,
        osPlatform
      );

      assert.equal(run.exit, 0, run.out.summary);

      return fs.readFileSync(defined(run.value).briefPath, "utf-8");
    };

    const off = await read(disabled, "linux");
    const on = await read(enabled, "win32");

    for (const brief of [off, on]) {
      // NOTE: the rendered orchestrator brief must carry the lead rule from the delegation template.
      assert.match(brief, /is a lead and may nest one level/u);
      assert.match(brief, /Set the launch tool's model and effort/u);
      assert.match(brief, /Return `blocked` when you cannot launch/u);
      assert.doesNotMatch(brief, /Host files:|Read .*hosts/u);
    }

    // NOTE: diagnostics and Windows sections follow the config and the injected OS, never the machine that renders.
    assert.doesNotMatch(off, /retro\.json|OutputEncoding/u);
    assert.match(on, /retro\.json/u);
    assert.match(on, /\$OutputEncoding = \[Text\.Encoding\]::UTF8/u);

    const targets = [...on.matchAll(/\]\(<(?<target>[^>]+)>\)/gu)].map(
      (match) => defined(match.groups?.["target"]).split("#")[0] ?? ""
    );

    assert.ok(targets.length > 0);

    for (const file of targets) {
      assert.ok(path.isAbsolute(file), `${file} is absolute`);
      // NOTE: the copied skill root holds only the render's sources, so each link target is checked in the shipped skill at the same relative path.
      assert.ok(
        fs.existsSync(
          path.join(f.deps.skillRoot, path.relative(enabled, file))
        ),
        `${file} exists`
      );
    }
  } finally {
    f.cleanup();
  }
});

test("brief orchestrator refuses and writes no brief when a host file is missing", async () => {
  const f = sessionFixture();

  try {
    const root = orchestratorSkillRoot(f, "skill-no-host");
    fs.rmSync(path.join(root, "references", "hosts", "codex.md"));

    const run = await runOrchestratorBrief(f, ORCHESTRATOR_VALUES, root);

    assert.notEqual(run.exit, 0);
    assert.ok(
      run.out.summary.includes(
        path.join(root, "references", "hosts", "codex.md")
      ),
      run.out.summary
    );
    assert.equal(fs.existsSync(orchestratorBriefs(f)), false);
  } finally {
    f.cleanup();
  }
});

test("brief orchestrator tells the child to return blocked when it cannot launch agents", async () => {
  const f = sessionFixture();

  try {
    const { exit, out, value } = await runOrchestratorBrief(
      f,
      ORCHESTRATOR_VALUES
    );

    assert.equal(exit, 0, out.summary);

    const brief = fs.readFileSync(defined(value).briefPath, "utf-8");

    assert.match(
      brief,
      /cannot launch (?:native )?subagents[^.]*return `blocked`|`blocked`[^.]*cannot launch/u
    );
  } finally {
    f.cleanup();
  }
});

test("brief value refusals name the accepted form", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { specPath: _specPath, ...missing } = ORCHESTRATOR_VALUES;
    const refusedMissing = await runOrchestratorBrief(f, missing);

    assert.equal(refusedMissing.exit, 1);
    assert.equal(refusedMissing.out.reason, "invalid-input");
    assert.match(refusedMissing.out.summary, /^Missing value specPath/u);
    assert.match(refusedMissing.out.summary, /a non-blank string is required/u);

    const unknown = await runOrchestratorBrief(f, {
      ...ORCHESTRATOR_VALUES,
      extra: "value",
    });

    assert.equal(unknown.exit, 1);
    assert.equal(unknown.out.reason, "invalid-input");
    assert.match(unknown.out.summary, /^Unknown value extra/u);

    for (const key of [
      "controllerPaths",
      "specPath",
      "parentModelEffort",
      "incrementFacts",
    ]) {
      assert.ok(unknown.out.summary.includes(key), unknown.out.summary);
    }

    const blank = await runOrchestratorBrief(f, {
      ...ORCHESTRATOR_VALUES,
      level: "  ",
    });

    assert.equal(blank.exit, 1);
    assert.match(blank.out.summary, /^Malformed value level/u);
    assert.match(blank.out.summary, /a non-blank string is required/u);

    for (const incrementFacts of [[], ["fact", " "]]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits share one fixture session
      const list = await runOrchestratorBrief(f, {
        ...ORCHESTRATOR_VALUES,
        incrementFacts,
      });

      assert.equal(list.exit, 1);
      assert.equal(list.out.reason, "invalid-input");
      assert.match(list.out.summary, /^Malformed value incrementFacts/u);
      assert.match(
        list.out.summary,
        /a non-blank string or a non-empty array of non-blank strings is required/u
      );
    }

    const verifierBase = {
      checkoutPath: "checkout",
      base: "base",
      specPath: "spec.md",
      cycle: "1",
    };

    const focus = await runVerifierValues(f, {
      ...verifierBase,
      focus: ["one", "two"],
    });

    assert.equal(focus.exit, 1);
    assert.match(focus.out.summary, /^Malformed value focus/u);
    assert.match(focus.out.summary, /focus is one string/u);

    const absentFocus = await runVerifierValues(f, verifierBase);

    assert.equal(absentFocus.exit, 1);
    assert.match(absentFocus.out.summary, /^Missing value focus/u);
    assert.match(absentFocus.out.summary, /focus is one string/u);
  } finally {
    f.cleanup();
  }
});

test("brief assignmentPath refusal names the accepted form", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit, out } = await runVerifierBrief(f, {
      assignmentPath: "../outside.json",
    });

    assert.equal(exit, 1);
    assert.equal(out.reason, "invalid-input");
    assert.match(
      out.summary,
      // NOTE: the refusal summary is documented in toolkit.md; the two must agree.
      /^assignmentPath must name an existing file in the session: \.\.\/outside\.json/u
    );
    assert.match(out.summary, /session-relative path/u);
  } finally {
    f.cleanup();
  }
});
