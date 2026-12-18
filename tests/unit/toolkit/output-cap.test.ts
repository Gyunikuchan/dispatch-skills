import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  createSessionDb,
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import type { CliDeps } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  capSummary,
  printReply,
  skeletonSummary,
  STRUCTURED_SUMMARY_MAX_BYTES,
  SUMMARY_MAX_BYTES,
  summaryWithItems,
} from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { latest } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  anything,
  defined,
  flag,
  listOf,
  nullable,
  optional,
  parseJson,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { memoryFs } from "../../helpers/memory-fs.ts";
import { planSource } from "../../helpers/review-fixture.ts";
import { useMemorySessionDb } from "../../helpers/session-db.ts";
import { seedRows } from "./helpers/ledger-row.ts";
import { copyDispatchRulesSources } from "./helpers/session.ts";

const sessionFixture = () => {
  // Quota ancestor checks stay inside this shallow virtual root.
  const root = path.join(
    path.parse(os.tmpdir()).root,
    `output-cap-${crypto.randomUUID()}`
  );

  const cleanup = memoryFs(root);

  const session = path.join(
    root,
    ".scratch/dispatch-skills/20261023T0000Z-test"
  );

  fs.mkdirSync(session, { recursive: true });

  const restoreDb = useMemorySessionDb(root);

  createSessionDb(session, {
    manifest: {
      schemaVersion: 1,
      folderName: path.basename(session),
      sessionId: "test",
      safeSessionId: "test",
      repositoryRoot: fs.realpathSync(root),
    },
  });

  const lines: string[] = [];
  const replies = new Map<string, string>();

  const deps: CliDeps = {
    run: () => {
      throw new Error("Unit tests must not spawn processes");
    },
    delegate: async (platform, request) => {
      await Promise.resolve();
      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      const text = replies.get(`${platform}:${request.model}`);

      if (text === undefined) {
        throw new Error(`Unscripted delegate ${platform}:${request.model}`);
      }

      return {
        outcome: { status: "ok", text, sessionId: null },
        invocations: [],
      };
    },
    modes: () => ["cli"],
    orchestrator: null,
    liveness: {
      claude: true,
      agy: true,
      codex: true,
      copilot: true,
      opencode: true,
    },
    stdout: (line) => {
      lines.push(line);
    },
    env: {},
    clock: () => 0,
    sleep: async () => {},
    pid: 42,
    host: "test-host",
    isAlive: () => false,
    skillRoot: path.resolve("skills/dispatch"),
  };

  return {
    root,
    session,
    lines,
    deps,
    cleanup: () => {
      restoreDb();
      cleanup();
    },
    artifact: (name: string, source: string) => {
      const file = path.join(root, name);
      fs.writeFileSync(file, source);

      return file;
    },
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    script: (platform: string, model: string, text: string) =>
      replies.set(`${platform}:${model}`, text),
    output: () => {
      assert.equal(lines.length, 1);

      return parseJson(
        defined(lines[0]),
        withFields({
          ok: flag,
          summary: text,
          path: nullable(text),
          reason: optional(text),
        })
      );
    },
  };
};

test("summary byte cap preserves large delegate answers review findings and native slots", async () => {
  const missingReasons: string[] = [];

  for (const scenario of ["delegate", "findings", "native"] as const) {
    const f = sessionFixture();

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(path.join(skill, "references/templates"), {
        recursive: true,
      });

      for (const file of [
        "review-prompt.md",
        "review-prompt-plan.md",
        "quality-bar.md",
        "review-severity.md",
      ]) {
        fs.copyFileSync(
          path.join(f.deps.skillRoot, "references/templates", file),
          path.join(skill, "references/templates", file)
        );
      }

      fs.copyFileSync(
        path.join(f.deps.skillRoot, "references/spec-stage.md"),
        path.join(skill, "references/spec-stage.md")
      );
      const native = scenario === "native";
      fs.writeFileSync(
        path.join(skill, "config.jsonc"),
        JSON.stringify({
          reasoning: {
            codex: {
              nativeSubagentsOnly: native,
              // A native-only target needs its own model and an effort to pass config validation.
              targets: Array.from({ length: native ? 20 : 1 }, (_, i) => ({
                medium: {
                  model: i === 0 ? "fixture" : `fixture-${i}`,
                  ...(native && { effort: "high" }),
                },
              })),
            },
          },
          phases: {
            "plan-review": {
              targets: { medium: native ? 20 : 1 },
              rounds: { medium: 1 },
            },
          },
        })
      );
      f.deps.skillRoot = skill;

      if (native) {
        f.deps.orchestrator = { platform: "codex", model: null };
      }

      const answer = "日本語😀".repeat(2000);

      const findings = Array.from({ length: 300 }, (_, i) => ({
        impact: "degrades",
        trigger: "realistic",
        tag: "correctness",
        locus: `§ Work ${i}`,
        defect: `日本語😀 defect ${i}`,
        proposedFix: `修正 ${i}`,
      }));

      f.script(
        "codex",
        "fixture",
        scenario === "delegate"
          ? answer
          : JSON.stringify({ status: "FINDINGS", findings })
      );

      const target = f.artifact(
        scenario === "delegate" ? "question.md" : "work.plan.md",
        planSource("日本語")
      );

      if (scenario === "delegate") {
        f.artifact("work.plan.md", "# Work\n");
      }

      f.artifact(
        "mission.spec.md",
        "# Mission\n\n> **Status:** draft\n\n## Intent & Problem\nPreserve results.\n## Requirements\n### REQ-1 — Works\n- Acceptance: results are preserved.\n"
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await appendRecords(
        f.session,
        {
          kind: "bind",
          by: "orchestrator",
          key: "bind",
          data: { spec: "mission.spec.md", plan: "work.plan.md" },
        },
        f.deps
      );
      f.artifact("work.plan.context.md", "# Context map: work\n");
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await appendRecords(
        f.session,
        {
          kind: "confirm",
          by: "user",
          quote: "Approved",
          key: "confirm",
          data: {
            spec: currentHashes(f.root, latest(foldLedger(f.session), "bind"))
              .spec,
          },
        },
        f.deps
      );

      const args =
        scenario === "delegate"
          ? ["delegate", "run", target]
          : ["review", "run", target, "--kind", "plan"];

      const host =
        // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
        (f.deps.orchestrator as { platform: string } | null)?.platform ??
        "claude";

      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await main([...args, "--session", f.session, "--host", host], f.deps),
        native ? 4 : 0,
        f.lines.join("\n")
      );
      const output = f.output();
      assert.ok(
        Buffer.byteLength(output.summary, "utf-8") <= SUMMARY_MAX_BYTES
      );
      assert.equal(output.ok, !native);

      if (!Object.hasOwn(output, "reason")) {
        missingReasons.push(scenario);
      }

      assert.ok((output.path ?? "") !== "");

      if (scenario === "delegate") {
        const result = readJson(
          defined(output.path),
          withFields({ answers: listOf(anything) })
        );

        assert.deepEqual(defined(result.answers), [
          {
            slot: "codex[0]",
            platform: "codex",
            responder: {
              slot: "codex[0]",
              platform: "codex",
              model: "fixture",
              native: false,
            },
            text: answer,
          },
        ]);
      }

      if (scenario === "findings") {
        const result = readJson(
          defined(output.path),
          withFields({ path: text })
        );

        const captured = readJson(
          defined(result.path),
          withFields({ findings: listOf(withFields({ defect: text })) })
        );

        assert.equal(captured.findings.length, 300);
        assert.deepEqual(
          captured.findings.map((finding) => finding.defect),
          findings.map((finding) => finding.defect)
        );
      }

      if (native) {
        const result = readJson(
          defined(output.path),
          withFields({
            pending: listOf(
              withFields({ slot: text, promptPath: text, replyPath: text })
            ),
          })
        );

        assert.equal(output.reason, "native-pending");
        assert.equal(defined(result.pending.length), 20);
        assert.equal(new Set(result.pending.map((slot) => slot.slot)).size, 20);
        assert.ok(
          result.pending.every(
            (slot) =>
              fs.existsSync(slot.promptPath) && slot.replyPath !== undefined
          )
        );
      }
    } finally {
      f.cleanup();
    }
  }

  assert.deepEqual(missingReasons, []);
});

test("summary byte cap includes marker and preserves multibyte code points", () => {
  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  for (const text of [
    "a".repeat(SUMMARY_MAX_BYTES * 2),
    "a".repeat(SUMMARY_MAX_BYTES - 4) + "😀".repeat(600),
    "界".repeat(SUMMARY_MAX_BYTES),
  ]) {
    const summary = capSummary(text);
    assert.ok(Buffer.byteLength(summary) <= SUMMARY_MAX_BYTES);
    assert.ok(summary.endsWith("…"));
    assert.equal(Buffer.from(summary).toString("utf-8"), summary);
    assert.ok(text.startsWith(summary.slice(0, -1)));
  }
});

const print = (summary: string, opts?: { summaryMaxBytes: number }) => {
  const lines: string[] = [];
  printReply(
    (line) => {
      lines.push(line);
    },
    { ok: true, summary },
    opts
  );

  return parseJson(defined(lines[0]), withFields({ summary: text })).summary;
};

const json = (size: number) =>
  JSON.stringify({
    pad: "x".repeat(size - Buffer.byteLength('{"pad":""}')),
  });

test("printReply clips a summary at the plain cap unless the caller sets the structured bound", () => {
  // `status show --resume` and `doctor run` print summaries up to the structured bound intact.
  const structured = { summaryMaxBytes: STRUCTURED_SUMMARY_MAX_BYTES };

  // A summary at the structured bound prints whole, and as JSON it parses.
  const whole = json(STRUCTURED_SUMMARY_MAX_BYTES);
  assert.equal(print(whole, structured), whole);

  // Without the option the same summary takes the plain clip, and so does a refusal's prose.
  for (const long of [whole, "界".repeat(STRUCTURED_SUMMARY_MAX_BYTES / 3)]) {
    const clipped = print(long);
    assert.ok(Buffer.byteLength(clipped) <= SUMMARY_MAX_BYTES);
    assert.ok(clipped.endsWith("…"));
  }
});

test("summary byte cap keeps the full gated multibyte brief for two hundred criteria", async () => {
  const f = sessionFixture();

  try {
    const ids = Array.from({ length: 200 }, (_, i) => `SC${i + 1}`);

    const source = `# Work\n日本語の共有文\n## Task Map\n| ID | Title | Outcome | Prerequisites | Criteria |\n| --- | --- | --- | --- | --- |\n| T1 | Work | Works | none | ${ids.join(
      ", "
    )} |\n## Proposed Changes\n### T1 — Work\n#### [NEW] src/file.ts\n- Purpose: 日本語.\n## Success Criteria\n\n${ids.map((id) => `- [${id}] 日本語 works`).join("\n")}\n\n<details>\n<summary>Verification fields (${ids.length})</summary>\n\n${ids
      .map(
        (id) =>
          `- [${id}]\n  - Changes: src/file.ts\n  - Check: \`node check.ts\`\n  - Evidence: check`
      )
      .join(
        "\n"
      )}\n\n</details>\n\n## Agent Details\n\n<details>\n<summary>Worker constraints, automated tests & design traceability</summary>\n\n### Automated Tests & Seams\n- \`node check.ts\`\n\n</details>\n`;

    const plan = f.artifact("large-multibyte.plan.md", source);
    f.artifact("mission.spec.md", "# Mission\n");
    const skill = path.join(f.root, "skill");
    const templates = path.join(skill, "references/templates");
    fs.mkdirSync(templates, { recursive: true });

    for (const file of ["writer-brief.md", "quality-bar.md"]) {
      fs.copyFileSync(
        path.join(f.deps.skillRoot, "references/templates", file),
        path.join(templates, file)
      );
    }

    fs.copyFileSync(
      path.join(f.deps.skillRoot, "references/spec-stage.md"),
      path.join(skill, "references/spec-stage.md")
    );

    copyDispatchRulesSources(skill, f.deps.skillRoot);

    const add = async (
      kind: string,
      data: JsonObject,
      extra: JsonObject = {}
    ) =>
      await appendRecords(
        f.session,
        { kind, by: "orchestrator", key: kind, data, ...extra },
        f.deps
      );

    await add("bind", {
      spec: "mission.spec.md",
      plan: "large-multibyte.plan.md",
    });
    await add(
      "confirm",
      {
        spec: currentHashes(f.root, latest(foldLedger(f.session), "bind")).spec,
      },
      { by: "user", quote: "Approved" }
    );
    await add(
      "approval",
      currentHashes(f.root, latest(foldLedger(f.session), "bind")),
      {
        by: "user",
        quote: "Approved",
      }
    );
    await add("writer", {
      phase: "launched",
      task: "T1",
      path: ".state/worktrees/T1-1",
      base: {
        commit: "a".repeat(40),
        taskSection: `sha256:${"b".repeat(64)}`,
        seq: 1,
      },
    });
    assert.equal(
      await main(
        ["brief", "render", "T1", "--session", f.session, "--host", "codex"],
        {
          ...f.deps,
          skillRoot: skill,
          hook: (point) => {
            if (point === "brief:after-gate") {
              fs.writeFileSync(plan, "UNGATED");
            }
          },
        }
      ),
      0
    );
    const output = f.output();
    assert.ok(Buffer.byteLength(output.summary) <= SUMMARY_MAX_BYTES);
    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const result = JSON.parse(fs.readFileSync(defined(output.path), "utf-8"));
    // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    const brief = fs.readFileSync(result.path, "utf-8");
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(result.bytes, Buffer.byteLength(brief));
    assert.match(brief, /\[SC200\] 日本語 works/u);
    assert.ok(!brief.includes("UNGATED"));
  } finally {
    f.cleanup();
  }
});

test("summary byte cap applies to every tool with full result files including refusals", async () => {
  const f = sessionFixture();

  try {
    const records: unknown[] = Array.from({ length: 500 }, (_, i) => ({
      seq: i + 1,
      key: `n${i}`,
      at: "now",
      kind: "note",
      by: "tool",
      data: { text: "界".repeat(600) },
    }));

    records.push(
      ...Array.from({ length: 100 }, (_, i) => ({
        seq: 501 + i,
        key: `e${i}`,
        at: "now",
        kind: "escalation",
        by: "tool",
        data: { id: `e${i}`, state: "open", summary: "pending" },
      }))
    );
    writeDb(f.session, (tx) => {
      insertLedgerRows(tx, seedRows(records));
    });

    const input = f.artifact(
      "record.json",
      JSON.stringify({
        kind: "note",
        key: "append",
        by: "tool",
        data: { text: "界".repeat(600) },
      })
    );

    const invalid = f.artifact("invalid.json", "{}");

    const plan = f.artifact(
      "large.plan.md",
      `## Success Criteria\n\n${Array.from(
        { length: 200 },
        (_, i) => `- [SC${i + 1}] File works`
      ).join(
        "\n"
      )}\n\n<details>\n<summary>Verification fields (200)</summary>\n\n${Array.from(
        { length: 200 },
        (_, i) =>
          `- [SC${
            i + 1
          }]\n  - Changes: src/file.ts\n  - Check: \`node check.ts\`\n  - Evidence: check\n`
      ).join("\n")}\n</details>\n`
    );

    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify(
        Object.fromEntries(
          Array.from({ length: 200 }, (_, i) => [`bad${i}`, true])
        )
      )
    );

    for (const [args, exit] of [
      [["ledger", "append", input], 0],
      [["ledger", "query"], 0],
      [["lint", "run", plan], 4],
      [["doctor", "run", "--host", "codex"], 0],
      [["status", "show"], 0],
      [["ledger", "append", invalid], 1],
      [["ledger", "query", "--kind", "unknown"], 1],
      [["lint", "run", "missing.plan.md"], 1],
    ] as const) {
      f.lines.length = 0;
      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await main(
          [...args, "--session", f.session],
          // Only `doctor run` reports an invalid config; every other action refuses it, so it reads the default root.
          args[0] === "doctor" ? { ...f.deps, skillRoot: skill } : f.deps
        ),
        exit
      );
      const output = f.output();
      // `doctor run` frames its JSON summary at the structured bound.
      assert.ok(
        Buffer.byteLength(output.summary) <=
          (args[0] === "doctor"
            ? STRUCTURED_SUMMARY_MAX_BYTES
            : SUMMARY_MAX_BYTES)
      );
      assert.ok(fs.existsSync(defined(output.path)));
      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const result = JSON.parse(fs.readFileSync(defined(output.path), "utf-8"));

      if (args[0] === "lint" && exit === 4) {
        // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        assert.ok(result.warnings.length >= 200);
      }

      if (args[0] === "doctor") {
        // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        assert.ok(result.config.problems.length >= 200);
      }

      if (args[0] === "status") {
        // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        assert.equal(result.escalations.length, 100);
      }

      if (args[0] === "ledger" && args[1] === "query" && exit === 0) {
        // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        assert.equal(result.length, 601);
      }
    }
  } finally {
    f.cleanup();
  }
});

test("summary byte cap keeps all report rows in its result file", async () => {
  const f = sessionFixture();

  try {
    const ids = Array.from({ length: 300 }, (_, i) => `SC${i + 1}`);

    const source = `# Work\n日本語の共有文\n## Task Map\n| ID | Title | Outcome | Prerequisites | Criteria |\n| --- | --- | --- | --- | --- |\n| T1 | Work | Works | none | ${ids.join(
      ", "
    )} |\n## Proposed Changes\n### T1 — Work\n#### [NEW] src/file.ts\n- Purpose: 日本語.\n## Success Criteria\n\n${ids.map((id) => `- [${id}] 日本語 works`).join("\n")}\n\n<details>\n<summary>Verification fields (${ids.length})</summary>\n\n${ids
      .map(
        (id) =>
          `- [${id}]\n  - Changes: src/file.ts\n  - Check: \`node check.ts\`\n  - Evidence: check`
      )
      .join(
        "\n"
      )}\n\n</details>\n\n## Agent Details\n\n<details>\n<summary>Worker constraints, automated tests & design traceability</summary>\n\n### Automated Tests & Seams\n- \`node check.ts\`\n\n</details>\n`;

    f.artifact("report.spec.md", "# Mission\n");
    f.artifact("report.plan.md", source);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        by: "orchestrator",
        key: "bind",
        data: { spec: "report.spec.md", plan: "report.plan.md" },
      },
      f.deps
    );

    const quotes = ids.map((_, i) => `由用户批准界😀 ${i}`);

    const records = [
      ...ids.map((criterion, i) => ({
        seq: i + 2,
        key: `waiver-${i + 1}`,
        at: "now",
        kind: "waiver",
        by: "user",
        quote: quotes[i],
        data: { criterion, reason: `accepted with evidence ${i + 1}` },
      })),
      ...ids.map((criterion, i) => ({
        seq: i + 302,
        key: `edit-${i + 1}`,
        at: "now",
        kind: "edit",
        by: "orchestrator",
        data: {
          artifact: "plan",
          before: `sha256:${"a".repeat(64)}`,
          after: `sha256:${"b".repeat(64)}`,
          class: "non-intent",
          affects: [criterion],
          rationale: `revised plan entry ${i + 1}`,
          diffRef: `diff-${i + 1}`,
        },
      })),
    ];

    writeDb(f.session, (tx) => {
      insertLedgerRows(tx, seedRows(records));
    });
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify({
        diagnostics: false,
        reasoning: { claude: { targets: [{ low: { model: "fake" } }] } },
      })
    );

    assert.equal(
      await main(["report", "render", "--session", f.session], {
        ...f.deps,
        skillRoot: skill,
      }),
      0
    );
    const output = f.output();
    assert.ok(Buffer.byteLength(output.summary, "utf-8") <= SUMMARY_MAX_BYTES);
    assert.equal(output.ok, true);
    assert.ok((output.path ?? "") !== "");

    const result = readJson(
      defined(output.path),
      withFields({
        statuses: listOf(withFields({ criterion: text, state: text })),
        deviations: withFields({
          edits: listOf(withFields({ affects: listOf(text) })),
        }),
        userRecords: listOf(withFields({ quote: text })),
      })
    );

    const criteria = result.statuses.filter(
      (row) => row.criterion !== "contract"
    );

    assert.deepEqual(
      criteria.map((row) => [row.criterion, row.state]),
      ids.map((id) => [id, "waived"])
    );
    assert.equal(defined(result.deviations.edits.length), 300);
    assert.deepEqual(
      result.deviations.edits.map((edit) => edit.affects[0]),
      ids
    );
    assert.deepEqual(
      result.userRecords.map((record) => record.quote),
      quotes
    );
  } finally {
    f.cleanup();
  }
});

test("summary items keep totals and remaining count within the cap", () => {
  const head = `plan: 4 errors, 2 warnings; sha256:${"a".repeat(64)}`;
  assert.equal(summaryWithItems(head, []), head);

  const long = [
    ...Array.from(
      { length: 4 },
      (_, i) => `L${i} long-${i} ${"x".repeat(600)}`
    ),
    ...Array.from(
      { length: 4 },
      (_, i) => `L${i} multi-${i} ${"界".repeat(300)}`
    ),
  ];

  const summary = summaryWithItems(head, long);
  assert.ok(Buffer.byteLength(summary, "utf-8") <= SUMMARY_MAX_BYTES);
  assert.equal(capSummary(summary), summary);
  assert.equal(Buffer.from(summary, "utf-8").toString("utf-8"), summary);
  assert.ok(summary.startsWith(`${head}; first `));
  const shown = Number(defined(/; first (?<g1>\d): /u.exec(summary))[1]);

  const omitted = Number(
    defined(/; \+(?<g2>\d+) more in result$/u.exec(summary))[1]
  );

  assert.ok(shown >= 1 && shown <= 5);
  assert.equal(shown + omitted, long.length);
  assert.ok(summary.includes("…"));
  const short = Array.from({ length: 8 }, (_, i) => `L${i} short`);
  const shortSummary = summaryWithItems(head, short);
  assert.match(
    shortSummary,
    /; first 5: L0 short; L1 short; L2 short; L3 short; L4 short; \+3 more in result$/u
  );
});

const bytes = (value: string) => Buffer.byteLength(value, "utf-8");

test("skeleton summary keeps the whole skeleton tail and clips the message from its end", () => {
  const skeleton = {
    kind: "note",
    by: "orchestrator",
    key: "sync-review:abc123:1",
    data: { text: "" },
  };

  const tail = `; skeleton ${JSON.stringify(skeleton)}`;

  assert.equal(
    skeletonSummary("Sync merge abc123 needs a lite review", skeleton),
    `Sync merge abc123 needs a lite review${tail}`
  );

  for (const [label, message, reserve] of [
    ["ascii", `Sync merge abc123; ${"resolved src/x.ts, ".repeat(160)}`, 0],
    ["reserved", `Sync merge abc123; ${"resolved src/x.ts, ".repeat(160)}`, 10],
    ["multibyte", `Sync merge abc123; ${"界".repeat(800)}`, 0],
  ] as const) {
    const summary = skeletonSummary(message, skeleton, reserve);

    assert.ok(summary.endsWith(`…${tail}`), label);
    assert.ok(summary.startsWith("Sync merge abc123; "), label);
    assert.ok(bytes(summary) + reserve <= SUMMARY_MAX_BYTES, label);
    // A clip never splits a code point and leaves no more than one code point of room unused.
    assert.equal(Buffer.from(summary, "utf-8").toString("utf-8"), summary);
    assert.ok(bytes(summary) + reserve > SUMMARY_MAX_BYTES - 3, label);
  }

  // A message that fits exactly the budget stays whole.
  const exact = "m".repeat(SUMMARY_MAX_BYTES - 10 - bytes(tail));
  assert.equal(skeletonSummary(exact, skeleton, 10), `${exact}${tail}`);
});

test("skeleton summary falls back to the plain cap when the skeleton alone exceeds the budget", () => {
  const skeleton = {
    kind: "note",
    data: { text: "x".repeat(SUMMARY_MAX_BYTES + 100) },
  };

  const message = "Sync merge abc123 needs a lite review";

  assert.equal(
    skeletonSummary(message, skeleton),
    capSummary(`${message}; skeleton ${JSON.stringify(skeleton)}`)
  );

  // A tail that leaves less room than the clip marker also falls back.
  const near = {
    data: {
      text: "y".repeat(
        SUMMARY_MAX_BYTES -
          2 -
          Buffer.byteLength('; skeleton {"data":{"text":""}}')
      ),
    },
  };

  assert.equal(
    skeletonSummary(message, near),
    capSummary(`${message}; skeleton ${JSON.stringify(near)}`)
  );
});
