import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";

import { incrementDesignSource } from "../../../scripts/fixtures/brief-golden-inputs.ts";
import type { IncrementRow } from "../../../scripts/fixtures/brief-golden-inputs.ts";
import { main as dispatchMain } from "../../../skills/dispatch/scripts/dispatch.ts";
import type { JsonObject as StoredObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import {
  createSessionDb,
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import type { SeedRow } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { briefQuality } from "../../../skills/dispatch/scripts/toolkit/brief-shared.ts";
import {
  specScope,
  WHOLE_SPEC_MAX_BYTES,
} from "../../../skills/dispatch/scripts/toolkit/brief.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { MAP_HARD_LIMIT } from "../../../skills/dispatch/scripts/toolkit/domain/context.ts";
import { taskMarkdown } from "../../../skills/dispatch/scripts/toolkit/domain/plan-views.ts";
import {
  parsePlan,
  selectTaskBrief,
} from "../../../skills/dispatch/scripts/toolkit/domain/plan.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { latest } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { isRelativeLinkTarget } from "../../../skills/dispatch/scripts/toolkit/template-blocks.ts";
import {
  anything,
  defined,
  flag,
  jsonObject,
  listOf,
  narrow,
  nullable,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { treeSnapshot } from "../../helpers/review-fixture.ts";
import { dropAttemptStates, storedAttempts } from "./helpers/lane-manifest.ts";
import {
  copyDispatchRulesSources,
  leaseNames,
  sessionFixture,
  skipLowApproval,
  writePhasesConfig,
} from "./helpers/session.ts";
import { specSource } from "./helpers/spec.ts";

const PLAN = `# Scoped work

> **Parent:** \`mission.spec.md\` · sha256:${"a".repeat(64)}
> **Decide:** none
> **Risk:** low — brief fixture
> **Scope:** brief tests

## At a Glance
Shared gated context 日本語.
## Background
Private background detail.
## Task Map
| ID | Title | Outcome | Prerequisites | Criteria |
| --- | --- | --- | --- | --- |
| T1 | First | First works | none | SC1 |
| T2 | Second | Second works | T1 | SC2 |
## Key Interfaces & Data
Shared interface detail.
## Proposed Changes
### T1 — First
- The first behaviour works.
<details>
<summary>Worker spec & file changes</summary>

- Constraints: Preserve the first invariant.
#### [NEW] src/first.ts
- Purpose: First implementation detail.
</details>
### T2 — Second
- The second behaviour works.
<details>
<summary>Worker spec & file changes</summary>

#### [NEW] src/second.ts
- Purpose: Private second detail.
</details>
## Key Decisions & Assumptions
Private open question.
## Out of Scope
Private out-of-scope detail.
## Success Criteria

- [SC1] First works (REQ-1 · check)
- [SC2] Second works (REQ-1 · check)

## Agent Details
<details>
<summary>Worker constraints, automated tests & design traceability</summary>

### Constraints
Shared constraint detail.
### Checks & Seams
- \`node first-check\`
- \`node second-check\`
- \`node contract-check\`
- Seams: none

</details>
`;

/** Rendered brief paths use `/` on every platform. */
const slash = (value: string) => value.split(path.sep).join("/");

const sharedFixture = sessionFixture({ memory: true });
const bindings = new Map<boolean, SeedRow[]>();
const cachedHashes = new Map<boolean, ReturnType<typeof currentHashes>>();
const designPath = path.join(sharedFixture.root, "strategy.design.md");

sharedFixture.artifact("mission.spec.md", specSource());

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
  const binding = bindings.get(design);

  writeDb(f.session, (tx) => {
    tx.exec("DELETE FROM ledger; DELETE FROM leases");
    insertLedgerRows(tx, binding ?? []);
  });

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
  let key = binding === undefined ? 0 : 2;
  let lastSeq = key;

  const add = async (
    kind: string,
    data: StoredObject,
    extra: StoredObject = {}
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

    writeDb(f.session, (tx) => {
      insertLedgerRows(tx, [record]);
    });

    return record;
  };

  if (binding === undefined) {
    const seeded = [
      await add("bind", {
        spec: "mission.spec.md",
        plan: "work.plan.md",
        ...(design && { design: "strategy.design.md" }),
      }),
      await add(
        "confirm",
        { spec: currentHashes(f.root, { spec: "mission.spec.md" }).spec },
        { by: "user", quote: "Approved" }
      ),
    ];

    bindings.set(design, seeded);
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

  /** Opens an integration whose stubbed Git reports one code path and one test path, so `brief test-cleanup` classifies and renders. */
  const openIntegration = async (
    changed = ["src/file.ts", "src/file.test.ts"]
  ) => {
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

      // The dirty-path guard reads the working tree against HEAD: clean.
      const clean =
        argv.includes("ls-files") ||
        (argv.includes("diff") && argv.includes("HEAD"));

      if (argv.includes("rev-parse")) {
        return { exit: 0, stdout: `${"b".repeat(40)}\n`, stderr: "" };
      }

      return {
        exit: 0,
        stdout: clean ? "" : changed.map((file) => `${file}\0`).join(""),
        stderr: "",
      };
    };
  };

  const call = async (task = "T1") => {
    f.lines.length = 0;

    const host =
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      (f.deps.orchestrator as { platform: string } | null)?.platform ?? "codex";

    const exit = await main(
      ["brief", "render", task, "--session", f.session, "--host", host],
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
      const missing = await f.call();
      assert.equal(missing.exit, 4);
      assert.equal(missing.output.reason, "missing-approval");
      await f.approve();
      await f.add("level", { level: "medium" });
      // oxlint-disable-next-line eslint/no-useless-call -- f.call is the fixture invocation method, not Function.prototype.call
      const unknown = await f.call("UNKNOWN");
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

  test("zero plan-review targets at low need no approval and design is included only when bound", async () => {
    for (const design of [false, true]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const f = await fixture(design);

      try {
        skipLowApproval(f);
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
          bound[kind] = slash(
            path.relative(f.root, path.join(directory, name))
          );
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
        assert.equal(result.exit, 0, JSON.stringify(result.output));
        // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        const brief = fs.readFileSync(result.value.path, "utf-8");

        const addresses = {
          spec: /Governing spec: `(?<g3>[^`]+)`/u.exec(brief)?.[1],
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
        } else {
          assert.doesNotMatch(brief, /Governing design:|strategy\.design\.md/u);
        }
      } finally {
        fs.rmSync(path.join(f.root, "config.local.jsonc"), { force: true });
        f.cleanup();
      }
    }
  });

  test("a zero low target does not skip approval at medium or without config", async () => {
    const f = await fixture();

    try {
      for (const level of ["low", "medium"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.add("level", { level });
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.launch();
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const unconfigured = await f.call();
        assert.equal(unconfigured.exit, 4, `${level} without config`);
        assert.equal(unconfigured.output.reason, "missing-approval");
      }

      writePhasesConfig(f, {
        "plan-review": { targets: { low: 0 }, rounds: { low: 1 } },
      });
      const medium = await f.call();
      assert.equal(medium.exit, 4);
      assert.equal(medium.output.reason, "missing-approval");
    } finally {
      fs.rmSync(path.join(f.root, "config.local.jsonc"), { force: true });
      f.cleanup();
    }
  });

  test("records a stale lock break once before rendering without caller ledger writes or Git", async () => {
    const f = await fixture();

    try {
      await f.approve();
      await f.launch();
      const before = foldLedger(f.session);

      writeDb(f.session, (tx) => {
        tx.prepare(
          "INSERT INTO leases(name, pid, host, at) VALUES ('session', 99, ?, 'old')"
        ).run(f.deps.host);
      });
      const callResult3 = await f.call();

      assert.equal(callResult3.exit, 0);
      assert.deepEqual(leaseNames(f.session), []);
      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      const after = foldLedger(f.session);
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
    } finally {
      f.cleanup();
    }
  });

  test("gated snapshot supplies scoped context criteria quality and short report", async () => {
    const f = await fixture(false);

    try {
      await f.approve();
      await f.launch();
      f.deps.hook = (point) => {
        assert.equal(point, "brief:after-gate");
        fs.writeFileSync(
          f.planPath,
          PLAN.replaceAll("node first-check", "node poison-check")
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
      const embedded = defined(brief.split("\n## Quality\n\n")[1]).trimEnd();
      assert.equal(embedded, briefQuality(f.deps.skillRoot, "writer"));
      assert.ok(!brief.includes("quality-bar.md"));

      for (const link of embedded.matchAll(
        /\[[^\]]+\]\((?<target>[^)]+)\)/gu
      )) {
        assert.ok(
          !isRelativeLinkTarget(defined(link.groups?.["target"])),
          link[0]
        );
      }

      assert.ok(
        brief.includes(
          `(governed hash ${defined(f.hashes.spec)}); read it whole. These`
        )
      );

      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      for (const text of [
        path.resolve(f.session, ".state/worktrees/T1-1"),
        "mission.spec.md",
        defined(f.hashes.spec),
        "work.plan.md",
        defined(f.hashes.plan),
        "Shared gated context 日本語.",
        "Shared interface detail.",
        "Shared constraint detail.",
        "## Task Map",
        "| T2 | Second | Second works | T1 | SC2 |",
        "### T1",
        "Preserve the first invariant",
        "First implementation detail",
        "SC1",
        "node first-check",
        "node second-check",
        "src/first.ts",
        "node contract-check",
      ]) {
        assert.ok(brief.includes(text), text);
      }

      for (const forbidden of [
        "poison-check",
        "### T2",
        "Private second detail",
        "Private background detail.",
        "Private open question.",
        "Private out-of-scope detail.",
        "# Scoped work",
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

      assert.ok(template.includes("{{reportPath}}"));
      assert.ok(brief.includes(reportPath));
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.equal(result.value.bytes, Buffer.byteLength(brief));
    } finally {
      f.cleanup();
    }
  });

  test("a spec above the whole-read size scopes the writer to its constraints, non-goals and the sorted REQ and DEC IDs the task cites", () => {
    const task = [
      "Preserve DEC-3, REQ-2 and DEC-3.",
      "Satisfies: REQ-10, REQ-2",
    ];

    assert.equal(
      specScope(WHOLE_SPEC_MAX_BYTES + 1, ...task),
      "read its `## Constraints`, `## Non-goals` and the sections of DEC-3, REQ-2, REQ-10; read it whole when the change reaches behaviour another REQ or DEC governs"
    );
    assert.equal(specScope(WHOLE_SPEC_MAX_BYTES, ...task), "read it whole");
    assert.equal(
      specScope(WHOLE_SPEC_MAX_BYTES + 1, "No cited IDs."),
      "read it whole"
    );
  });

  test("the spec line reads a spec of at most the whole-read size whole and scopes a larger one to the sections the task cites", async () => {
    const cited = PLAN.replace(
      "- Constraints: Preserve the first invariant.",
      "- Constraints: Preserve the first invariant of DEC-3, REQ-2 and DEC-3."
    )
      .replace(
        "- [SC1] First works (REQ-1 · check)",
        "- [SC1] First works (REQ-10, REQ-2 · check)"
      )
      .replace(
        "- [SC2] Second works (REQ-1 · check)",
        "- [SC2] Second works (REQ-1, REQ-3, REQ-4, REQ-5, REQ-6, REQ-7, REQ-8, REQ-9 · check)"
      )
      .replace(
        "- Purpose: Private second detail.",
        "- Purpose: Private second detail of DEC-9."
      );

    const f = await fixture(false, cited);
    const specFile = path.join(f.root, "mission.spec.md");
    const small = fs.readFileSync(specFile, "utf-8");

    const cites = specSource(10);

    try {
      fs.writeFileSync(specFile, cites);

      const respecced = currentHashes(
        f.root,
        latest(foldLedger(f.session), "bind")
      );

      await f.add(
        "confirm",
        { spec: defined(respecced.spec) },
        { by: "user", quote: "Approved" }
      );
      await f.add("approval", respecced, { by: "user", quote: "Approved" });
      await f.launch();
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result.output));
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      const brief = fs.readFileSync(result.value.path, "utf-8");

      assert.ok(brief.includes("; read it whole. These"));
      assert.doesNotMatch(brief, /sections of (?:REQ|DEC)-/u);

      // NOTE: the shared spec is padded past the limit, then confirmed and approved again.
      fs.writeFileSync(
        specFile,
        `${cites}${"x".repeat(WHOLE_SPEC_MAX_BYTES)}\n`
      );
      const bind = latest(foldLedger(f.session), "bind");
      const padded = currentHashes(f.root, bind);
      await f.add(
        "confirm",
        { spec: defined(padded.spec) },
        { by: "user", quote: "Approved" }
      );
      await f.add("approval", padded, { by: "user", quote: "Approved" });
      const scoped = await f.call();
      assert.equal(scoped.exit, 0, JSON.stringify(scoped.output));
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions
      const large = fs.readFileSync(scoped.value.path, "utf-8");

      assert.ok(
        large.includes(
          "; read its `## Constraints`, `## Non-goals` and the sections of DEC-3, REQ-2, REQ-10; read it whole when"
        )
      );
    } finally {
      fs.writeFileSync(specFile, small);
      f.cleanup();
    }
  });

  test("the shared plan context holds the shared sections and the Task Map rows of the task, its prerequisites and its dependents", async () => {
    const source = PLAN.replace(
      "| T2 | Second | Second works | T1 | SC2 |",
      "| T2 | Second | Second works | T1 | SC2 |\n| T3 | Third | Third works | none | SC3 |\n| T4 | Fourth | Fourth works | T2 | SC4 |"
    )
      .replace(
        "## Key Decisions & Assumptions",
        "### T3 — Third\n#### [NEW] src/third.ts\n- Purpose: Private third detail.\n### T4 — Fourth\n#### [NEW] src/fourth.ts\n- Purpose: Private fourth detail.\n## Key Decisions & Assumptions"
      )
      .replace(
        "- [SC2] Second works (REQ-1 · check)",
        "- [SC2] Second works (REQ-1 · check)\n- [SC3] Third works (REQ-1 · check)\n- [SC4] Fourth works (REQ-1 · check)"
      )
      .replace(
        "- `node second-check`",
        "- `node second-check`\n- `node third-check`\n- `node fourth-check`"
      );

    const f = await fixture(false, source);

    try {
      await f.approve();
      await f.launch("T2");
      // oxlint-disable-next-line eslint/no-useless-call -- f.call is the fixture invocation method, not Function.prototype.call
      const result = await f.call("T2");
      assert.equal(result.exit, 0, JSON.stringify(result.output));

      const brief = fs.readFileSync(
        // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        result.value.path,
        "utf-8"
      );

      const shared = defined(
        defined(brief.split("## Shared plan context\n\n")[1]).split(
          "\n\n## Task scope"
        )[0]
      );

      assert.equal(
        shared,
        [
          "## At a Glance\nShared gated context 日本語.",
          "## Key Interfaces & Data\nShared interface detail.",
          "### Constraints\nShared constraint detail.",
          [
            "## Task Map",
            "",
            "| ID | Title | Outcome | Prerequisites | Criteria |",
            "| --- | --- | --- | --- | --- |",
            "| T1 | First | First works | none | SC1 |",
            "| T2 | Second | Second works | T1 | SC2 |",
            "| T4 | Fourth | Fourth works | T2 | SC4 |",
          ].join("\n"),
        ].join("\n\n")
      );

      for (const omitted of ["| T3 |", "Private background detail."]) {
        assert.ok(!brief.includes(omitted), omitted);
      }
    } finally {
      f.cleanup();
    }
  });
});

// Every REQ and DEC is sequential and clean, as a governing spec must be; REQ-11 sits only inside a fence.
const CITED_SPEC = specSource(10)
  .replace(
    "### REQ-1 — Title 1\n",
    "### REQ-1 — Works\nOne body.\n\n```md\n### REQ-11 — Fenced\nFenced body.\n```\n"
  )
  .replace("### REQ-10 — Title 10\n", "### REQ-10 — Ten\nTen body.\n")
  .replace(
    "## Constraints",
    "### DEC-2 — Other\n- Choice: no.\n### DEC-3 — Choice\n- Choice: yes.\nChoice body.\n## Constraints"
  );

const CITING = PLAN.replace(
  "- [SC2] Second works (REQ-1 · check)",
  `- [SC2] Second works (${Array.from({ length: 10 }, (_unused, index) => `REQ-${index + 1}`).join(", ")} · check)`
).replace(
  "- Constraints: Preserve the first invariant.",
  "- Constraints: Preserve DEC-3, REQ-11 and REQ-99.\n- Overlap: src/shared.ts — read only\n- Overlap: src/dir/ — read only"
);

/** A writer launch on `plan` with `spec` confirmed and approved; `render` returns the brief text. */
const scenario = async (plan: string, spec: string, design = false) => {
  const f = await fixture(design, plan);
  const specFile = path.join(f.root, "mission.spec.md");
  const mapFile = path.join(f.root, "work.plan.context.md");
  const original = fs.readFileSync(specFile, "utf-8");

  const respec = async (source: string) => {
    fs.writeFileSync(specFile, source);

    const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));

    await f.add(
      "confirm",
      { spec: defined(hashes.spec) },
      { by: "user", quote: "Approved" }
    );
    await f.add("approval", hashes, { by: "user", quote: "Approved" });
  };

  await respec(spec);
  await f.launch();

  const render = async () => {
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));

    // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    return fs.readFileSync(result.value.path, "utf-8");
  };

  const restore = () => {
    fs.writeFileSync(specFile, original);
    fs.rmSync(mapFile, { force: true });
    f.cleanup();
  };

  return { ...f, render, respec, restore, mapFile };
};

/** The text of the `## <title>` block, up to the next `##` heading of the brief. */
const block = (brief: string, title: string) =>
  brief.split(`\n## ${title}\n\n`)[1]?.split(/\n\n## /u)[0] ?? null;

const padded = (bytes: number) =>
  `${CITED_SPEC}${"x".repeat(bytes - Buffer.byteLength(CITED_SPEC) - 1)}\n`;

describe("writer brief added context", () => {
  test("only a spec above the whole-read size quotes the whole section of each cited ID", async () => {
    const f = await scenario(CITING, padded(WHOLE_SPEC_MAX_BYTES));

    try {
      const small = await f.render();
      assert.equal(block(small, "Spec excerpts"), null);

      await f.respec(padded(WHOLE_SPEC_MAX_BYTES + 1));
      const large = await f.render();
      const excerpts = defined(block(large, "Spec excerpts"));

      // REQ-1 comes from the criterion, DEC-3 from the task; REQ-11 is fenced and REQ-99 absent.
      assert.deepEqual(
        excerpts.replaceAll(/```[^]*?```/gu, "").match(/^### .*$/gmu),
        ["### DEC-3 — Choice", "### REQ-1 — Works"]
      );
      assert.ok(excerpts.includes("Choice body."));
      assert.ok(excerpts.includes("### REQ-1 — Works\nOne body."));
      assert.ok(excerpts.includes("### REQ-11 — Fenced"));
      assert.ok(!excerpts.includes("Ten body."));
      assert.ok(
        large.indexOf("## Criteria") < large.indexOf("## Spec excerpts")
      );
      assert.ok(
        large.indexOf("## Spec excerpts") < large.indexOf("## Plan checks")
      );
    } finally {
      f.restore();
    }
  });

  // Only an increment plan can cite an ID that its spec lacks: its governing design scopes its REQs.
  test("a task that cites no ID with a section adds no excerpt block", async () => {
    const strategy = incrementDesignSource([["I01", "none", "none", "none"]])
      .replace("REQ-1 strategy", "- REQ-98 → I01")
      .replace("| src/i01.ts |", "| src/ |");

    fs.writeFileSync(designPath, strategy);

    const revision = currentHashes(sharedFixture.root, {
      design: "strategy.design.md",
    }).design;

    const source = PLAN.replace(
      /\*\*Parent:\*\* .*/u,
      "**Parent:** `strategy.design.md` · I01"
    )
      .replaceAll("(REQ-1 ·", "(REQ-98 ·")
      .replace("first invariant.", "first invariant of REQ-99.")
      .replace(
        "### Checks & Seams",
        [
          "### Technical-Design Traceability",
          `- Approved revision: ${defined(revision)}`,
          "- Increment ID and inherited contract: I01 — step",
          "- Prerequisite evidence: none",
          "- Acceptance mapping: SC1, SC2",
          "### Checks & Seams",
        ].join("\n")
      );

    const f = await scenario(source, padded(WHOLE_SPEC_MAX_BYTES + 1), true);

    try {
      assert.equal(block(await f.render(), "Spec excerpts"), null);
    } finally {
      f.restore();
      fs.rmSync(designPath, { force: true });
    }
  });

  test("quotes whole each map entry that cites a task or overlapped path and counts the screened ones", async () => {
    const f = await scenario(CITING, CITED_SPEC);

    try {
      const without = await f.render();
      assert.equal(block(without, "Scope map entries"), null);

      const quoted = {
        Map: ["- first, case variant — `SRC/First.ts:3`"],
        Flows: ["- flow: `other.ts:1` → `src/first.ts:2-9`"],
        Coverage: ["- surface: `src/first.ts`, `src/consumer.ts`"],
        Precedent: ["- overlap only: {{task}} [x](y) — `src/shared.ts`"],
        Surprises: ["- under directory — `Src/dir/deep/file.ts:1`"],
      };

      fs.writeFileSync(
        f.mapFile,
        [
          "# Context map",
          "",
          ...Object.entries(quoted).flatMap(([section, entries]) => [
            `## ${section}`,
            "",
            ...entries,
            "",
          ]),
          "## Invariants",
          "",
          "- no match — `src/first.tsx:1`",
          "- sensitive — `src/first.ts:1`, `.env:1`",
          "- unsafe — `src/first.ts:1`, `../outside.ts:1`",
          "- session — `src/first.ts:1`, `.scratch/dispatch-skills/other/note.md:1`",
          "",
        ].join("\n")
      );

      const brief = await f.render();
      const scope = defined(block(brief, "Scope map entries"));

      assert.deepEqual(
        scope.split("\n").filter((line) => /^(?:###|-) /u.test(line)),
        Object.entries(quoted).flatMap(([section, entries]) => [
          `### ${section}`,
          ...entries.map((entry) =>
            entry.replace("{{task}}", "{ {task} }").replace("](", "] (")
          ),
        ])
      );
      assert.match(scope, /left out [^\n]*: 3\./u);
      assert.ok(!scope.includes(".env:1"));

      for (const title of ["Shared plan context", "Plan checks", "Quality"]) {
        assert.equal(block(brief, title), block(without, title), title);
      }
    } finally {
      f.restore();
    }
  });
});

test("writer brief keeps the task behaviour and criterion line of collapsed plan sections", async () => {
  // Collapsed plan sections still contribute task behaviour and the criterion line.
  const behaviour = "- First returns the validated value after retrying once.";

  const collapsed = PLAN.replace(
    "### T1 — First",
    `### T1 — First\n${behaviour}`
  )
    .replace(
      "#### [NEW] src/first.ts",
      "<details>\n<summary>First files</summary>\n\n#### [NEW] src/first.ts"
    )
    .replace("### T2 — Second", "</details>\n\n### T2 — Second");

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
      "- [SC1] First works (REQ-1 · check)",
    ]) {
      assert.ok(collapsedBrief.includes(text), text);
    }

    assert.equal(collapsedBrief.split(behaviour).length - 1, 1);
  } finally {
    g.cleanup();
  }
});

test("diagnostics add only the friction request to each subagent reply list", async () => {
  const f = await fixture();
  const { skillRoot } = f.deps;

  try {
    await f.approve();
    await f.launch();

    const skill = path.join(f.root, "friction-skill");
    limitSkill(skill, skillRoot);
    f.deps.skillRoot = skill;

    for (const name of ["writer-brief.md", "verifier-brief.md"]) {
      fs.copyFileSync(
        path.join(skillRoot, "references", "templates", name),
        path.join(skill, "references", "templates", name)
      );
    }

    const map = {
      objective: "Map.",
      questions: "- Q?",
      outputPath: ".scratch/session/work.plan.context.md",
    };

    const research = { objective: "Research.", questions: "- Q?" };

    const explorer =
      (values: ExplorerValues, flags: string[] = []) =>
      async () => {
        const rendered = await renderExplorer(
          f,
          "friction-explorer",
          values,
          flags
        );

        return rendered.brief;
      };

    const verifier = async () => {
      f.lines.length = 0;

      const valuesPath = path.join(f.session, "friction-verifier.json");
      fs.writeFileSync(
        valuesPath,
        JSON.stringify({
          checkoutPath: "checkout",
          base: "base",
          specPath: "mission.spec.md",
          cycle: "1",
        })
      );
      assert.equal(
        await main(
          [
            "brief",
            "verifier",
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

      const { briefPath } = readJson(
        defined(f.output().path),
        withFields({ briefPath: text })
      );

      return fs.readFileSync(briefPath, "utf-8");
    };

    const writer = async () => {
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(f.lines));

      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion
      return fs.readFileSync(narrow(result.value.path, text), "utf-8");
    };

    // Each entry holds the reply-list text that the request follows, once per reply list; the verifier renders last, since its Git reads would trip the writer fixture's no-Git guard.
    const renders = [
      ["explorer map", explorer(map), ["`Not covered` entries"]],
      ["explorer solo", explorer(map, ["--solo"]), ["`Not covered` entries"]],
      ["explorer research", explorer(research), ["dynamic dispatch"]],
      ["writer", writer, ["`concerns: <n>`", "and check results"]],
      ["verifier", verifier, ["`concerns: <n>`"]],
    ] as const;

    const config = path.join(skill, "config.jsonc");
    const base = readJson(config, jsonObject);

    const setDiagnostics = (diagnostics: boolean) => {
      fs.writeFileSync(config, JSON.stringify({ ...base, diagnostics }));
    };

    for (const [label, render, anchors] of renders) {
      /* oxlint-disable eslint/no-await-in-loop -- sequential awaits build and observe fixture state */
      setDiagnostics(false);
      const off = await render();
      setDiagnostics(true);
      const on = await render();
      /* oxlint-enable eslint/no-await-in-loop */

      const request =
        /(?:; and |\n- )only when a Dispatch instruction [^\n]*?absolute path/gu;

      const found = [...on.matchAll(request)];
      assert.equal(found.length, anchors.length, label);

      for (const [index, anchor] of anchors.entries()) {
        const at = defined(found[index]).index;
        assert.ok(on.slice(0, at).endsWith(anchor), `${label}: ${anchor}`);
      }

      assert.equal(on.replaceAll(request, ""), off, label);
      assert.doesNotMatch(off, /Dispatch friction/u, label);
    }
  } finally {
    f.deps.skillRoot = skillRoot;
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
  copyDispatchRulesSources(skill, skillRoot);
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
      ]);
      assert.ok(
        !brief.includes("Writer focus"),
        "explorer quality carries no writer directive"
      );
    } finally {
      f.cleanup();
    }
  });

  test("explorer brief carries a double-brace token in a question verbatim", async () => {
    const f = await fixture();

    try {
      await f.approve();

      const values = {
        objective: "Find the {{slot}} syntax users.",
        questions: "- Where does `{{objective}}` appear in templates?",
      };

      const valuesPath = path.join(f.session, "explorer-braces.json");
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

      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const value = JSON.parse(
        fs.readFileSync(defined(f.output().path), "utf-8")
      );

      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      const brief = fs.readFileSync(value.briefPath, "utf-8");

      assert.ok(brief.includes(values.objective));
      assert.ok(brief.includes(values.questions));
    } finally {
      f.cleanup();
    }
  });

  test("explorer brief renders the reading budget and utility launch values", async () => {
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

      assert.match(
        brief,
        /Reading budget for this host: 150 KB of file and command output\./u
      );
      assert.match(
        brief,
        /launch: model cheap-a, effort medium, else cheap-b/u
      );
      assert.match(brief, /never ends coverage early/u);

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
        readJson(defined(f.output().path), withFields({ briefPath: text }))
          .briefPath,
        "utf-8"
      );

      assert.match(splitResearchBrief, /150 KB of file and command output/u);

      // Another host's limit changes the figure with no text edit.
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
            "codex",
          ],
          f.deps
        ),
        0
      );

      assert.match(
        fs.readFileSync(
          readJson(defined(f.output().path), withFields({ briefPath: text }))
            .briefPath,
          "utf-8"
        ),
        /300 KB of file and command output/u
      );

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
      assert.match(unresBrief, /utility entry not configured/u);
    } finally {
      f.deps.skillRoot = skillRoot;
      f.deps.orchestrator = orchestrator;
      f.cleanup();
    }
  });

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
      assert.match(
        brief,
        /Reading budget for this host: 150 KB of file and command output\./u
      );
      assert.match(brief, /8,192 UTF-8 bytes/u);

      // Launch model and effort
      assert.match(
        brief,
        /launch: model cheap-a, effort medium, else cheap-b/u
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
        readJson(defined(f.output().path), withFields({ briefPath: text }))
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

/** Explorer values as a caller may send them, including `solo`, which only the `--solo` flag sets and a values file refuses as unknown. */
interface ExplorerValues {
  objective: string;
  questions: string;
  outputPath?: string;
  solo?: boolean | string;
}

/** Renders an explorer brief on a codex host from `input` (values-file argument or direct flags) and returns the exit code, refusal reason and brief text. */
const runExplorer = async (
  f: Awaited<ReturnType<typeof fixture>>,
  input: string[]
) => {
  f.lines.length = 0;

  const exit = await main(
    ["brief", "explorer", ...input, "--session", f.session, "--host", "codex"],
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

/** Renders an explorer brief from a values file, with optional extra flags such as `--solo`. */
const renderExplorer = async (
  f: Awaited<ReturnType<typeof fixture>>,
  name: string,
  values: ExplorerValues,
  flags: string[] = []
) => {
  const valuesPath = path.join(f.session, `${name}.json`);
  fs.writeFileSync(valuesPath, JSON.stringify(values));

  return await runExplorer(f, [valuesPath, ...flags]);
};

const occurrences = (source: string, pattern: RegExp) =>
  source.match(new RegExp(pattern, "gu"))?.length ?? 0;

// The lint sentence carries the interpolated lint command, map path and session path.
const LEAD_SENTENCE = /`node [^`]+ lint run [^`\s]+ --session [^`]+`/u;

// Text only a non-solo render holds: the split rule, the hand-off cost, consolidation, partial maps, the explorer lead and the launch rules.
const NESTING_TEXT = [
  /only decides whether to split/u,
  /startup cost/u,
  /Consolidate the partial maps|Consolidate their replies/u,
  /Launch each subagent as its `launchAs`/u,
  /explorer lead/u,
];

// NOTE: anchor: the `scope` phase markers in explorer-brief.md select this paragraph for scope-round maps; the golden shows the fullest variant only.
const SCOPE_ROUND = /For a scope round/u;

describe("explorer map brief selection", () => {
  test("pre-spec map brief omits the scope-round paragraph and fills the lint command and budget", async () => {
    const f = await fixture();

    try {
      await f.approve();

      const { exit, brief } = await renderExplorer(f, "explorer-nested-pre", {
        objective: "Map a shared interface change.",
        questions: "- Which callers cover the interface?",
        outputPath: ".scratch/session/work.spec.context.md",
      });

      assert.equal(exit, 0, JSON.stringify(f.lines));
      assert.doesNotMatch(brief, SCOPE_ROUND);
      assert.doesNotMatch(brief, /<!--/u);
      assert.match(brief, LEAD_SENTENCE);
      assert.match(brief, /16,384/u);
      assert.match(
        brief,
        new RegExp(
          `warns above it and fails above ${MAP_HARD_LIMIT.toLocaleString("en-US")}`,
          "u"
        )
      );
      assert.match(brief, /lint run "[^"]+" --session "[^"]+"/u);
    } finally {
      f.cleanup();
    }
  });

  test("each map brief holds one reply section that names every field it needs once and addresses you", async () => {
    const f = await fixture();

    try {
      await f.approve();

      // A field reads once in the whole brief and once in the reply section, or in neither.
      const fields = {
        path: /the map path/u,
        lint: /the lint status/u,
        counts: /counts of `Surprises` and `Not covered`/u,
        explorers: /the model and tokens of each explorer/u,
        delta: /no material delta/u,
      };

      for (const { phase, solo } of [
        { phase: "spec", solo: false },
        { phase: "spec", solo: true },
        { phase: "plan", solo: false },
        { phase: "plan", solo: true },
      ]) {
        const label = `${phase}${solo ? " solo" : " nesting"}`;

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const { exit, brief } = await renderExplorer(
          f,
          `explorer-reply-${phase}-${solo ? "solo" : "nesting"}`,
          {
            objective: "Map.",
            questions: "- Q?",
            outputPath: `.scratch/session/work.${phase}.context.md`,
          },
          solo ? ["--solo"] : []
        );

        assert.equal(exit, 0, label);

        const headings = brief.match(/^## Reply$/gmu) ?? [];
        assert.equal(headings.length, 1, label);

        const reply = defined(
          defined(brief.split(/^## Reply$/mu)[1]).split(/^## /mu)[0]
        );

        // Only a nesting render lists explorers, and only a scope round lists its delta.
        const absent = new Set([
          ...(solo ? ["explorers"] : []),
          ...(phase === "spec" ? ["delta"] : []),
        ]);

        for (const [name, pattern] of Object.entries(fields)) {
          const count = absent.has(name) ? 0 : 1;

          assert.equal(occurrences(brief, pattern), count, `${label}: ${name}`);

          assert.equal(
            occurrences(reply, pattern),
            count,
            `${label}: ${name} in reply`
          );
        }

        assert.doesNotMatch(brief, /the explorer lead/iu, label);
        assert.doesNotMatch(
          brief.replace(`## Reply${reply}`, ""),
          /Reply only|your reply|replies only/u,
          label
        );
      }
    } finally {
      f.cleanup();
    }
  });

  test("scope-round map briefs keep the scope-round paragraph", async () => {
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

        assert.match(brief, SCOPE_ROUND, suffix);
        assert.match(brief, LEAD_SENTENCE, suffix);
      }
    } finally {
      f.cleanup();
    }
  });

  test("research explorer brief consumes its markers and states the reply limit", async () => {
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
      assert.match(brief, /8,192 UTF-8 bytes/u);
    } finally {
      f.cleanup();
    }
  });

  test("solo map and research briefs drop the nesting, consolidation and launch rules and keep the limit, lint and reply rules", async () => {
    const f = await fixture();

    try {
      await f.approve();

      const mapValues = {
        objective: "Map.",
        questions: "- Q?",
        outputPath: ".scratch/session/work.plan.context.md",
      };

      const cases = [
        { name: "map", values: mapValues },
        {
          name: "research",
          values: { objective: "Research.", questions: "- Q?" },
        },
      ];

      for (const { name, values } of cases) {
        /* oxlint-disable eslint/no-await-in-loop -- sequential awaits build and observe fixture state */
        const full = await renderExplorer(f, `explorer-full-${name}`, values);

        const solo = await renderExplorer(f, `explorer-solo-${name}`, values, [
          "--solo",
        ]);
        /* oxlint-enable eslint/no-await-in-loop */

        assert.equal(full.exit, 0, name);
        assert.equal(solo.exit, 0, name);

        for (const nesting of NESTING_TEXT) {
          assert.match(full.brief, nesting, `${name}: non-solo ${nesting}`);
          assert.doesNotMatch(solo.brief, nesting, `${name}: solo ${nesting}`);
        }

        assert.doesNotMatch(solo.brief, /<!--/u, name);
        assert.match(
          solo.brief,
          /Reading budget for this host: .+ Finish the topic whole .+ past the budget/u,
          name
        );
        assert.match(solo.brief, /launch no subagent/u, name);
        assert.doesNotMatch(full.brief, /overrun/u, name);
        assert.doesNotMatch(solo.brief, /overrun/u, name);
        assert.ok(solo.brief.length < full.brief.length, name);
      }

      const map = await renderExplorer(f, "explorer-solo-map-lint", mapValues, [
        "--solo",
      ]);

      assert.match(map.brief, LEAD_SENTENCE);
      assert.match(map.brief, /Append `\(uncommitted\)` to each entry/u);
      assert.match(map.brief, /16,384/u);
      assert.match(map.brief, /## Tool order/u);
      assert.match(map.brief, /## Coverage/u);
    } finally {
      f.cleanup();
    }
  });

  test("--solo works from direct flags and from a values file", async () => {
    const f = await fixture();

    try {
      await f.approve();

      const direct = await runExplorer(f, [
        "--objective",
        "Map.",
        "--questions",
        "Which callers cover it?",
        "--output-path",
        "out.md",
        "--solo",
      ]);

      assert.equal(direct.exit, 0, JSON.stringify(f.output()));

      const withoutFlag = await runExplorer(f, [
        "--objective",
        "Map.",
        "--questions",
        "Which callers cover it?",
        "--output-path",
        "out.md",
      ]);

      const fromFile = await renderExplorer(
        f,
        "explorer-solo-file",
        {
          objective: "Map.",
          questions: "Which callers cover it?",
          outputPath: "out.md",
        },
        ["--solo"]
      );

      assert.equal(direct.exit, 0, JSON.stringify(f.output()));
      assert.equal(withoutFlag.exit, 0);
      assert.equal(fromFile.exit, 0);
      assert.match(direct.brief, /launch no subagent/u);

      for (const nesting of NESTING_TEXT) {
        assert.doesNotMatch(direct.brief, nesting);
        assert.match(withoutFlag.brief, nesting);
      }

      assert.equal(fromFile.brief, direct.brief);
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
        questions: "Which callers cover it?",
        outputPath: "out.md",
      };

      const cases: ExplorerValues[] = [
        { ...map, solo: "true" },
        { ...map, solo: true },
        { ...map, solo: "false" },
        {
          objective: "Research.",
          questions: "Which callers cover it?",
          solo: "true",
        },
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

test("agy briefs carry the host-neutral launch line", async () => {
  const f = await fixture();
  // NOTE: fixture deps are shared across tests, so the swapped skill root and host are restored.
  const { skillRoot, orchestrator } = f.deps;

  try {
    await f.approve();

    const skill = path.join(f.root, "agy-skill");
    fs.mkdirSync(skill, { recursive: true });
    fs.copyFileSync(
      path.join(skillRoot, "SKILL.md"),
      path.join(skill, "SKILL.md")
    );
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
      questions: "Which callers cover it?",
      outputPath: "out.md",
    });

    const research = await brief("explorer", {
      objective: "Map.",
      questions: "Which callers cover it?",
    });

    for (const explorer of [map, research]) {
      assert.equal(explorer.launchAs, utilityLaunch);
      assert.doesNotMatch(explorer.summary, /TypeName/u);
      assert.ok(
        explorer.text.includes(
          `Utility tier for this host — ${utilityLaunch}.`
        ),
        explorer.text
      );
    }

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

    assert.equal(writerLaunch, "launch: model agy-writer, no effort set");

    // The verifier lead runs in the utility tier, like the explorer. It renders last: its Git reads would trip the writer fixture's no-Git guard.
    const verifier = await brief("verifier", {
      checkoutPath: "checkout",
      base: "base",
      specPath: "mission.spec.md",
      cycle: "1",
      constraints: "Cycle 1. Check the proof.",
    });

    assert.doesNotMatch(verifier.summary, /TypeName/u);

    assert.equal(verifier.launchAs, utilityLaunch);
  } finally {
    f.deps.skillRoot = skillRoot;
    f.deps.orchestrator = orchestrator;
    f.cleanup();
  }
});

test("the codex verifier lead brief carries the utility tier launch line", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "codex-skill");
    fs.mkdirSync(skill, { recursive: true });
    fs.copyFileSync(
      path.join(f.deps.skillRoot, "SKILL.md"),
      path.join(skill, "SKILL.md")
    );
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
        specPath: f.artifact("spec.md", specWithCriteria(1)),
        cycle: "1",
        constraints: "Cycle 1. Check the proof.",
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
        '{"deleted": 0, "merged": 0}',
      ]);
      assert.ok(
        !brief.includes("Writer focus"),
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

// SECTION: brief test-cleanup classification
// `brief test-cleanup` classifies the integration diff: a diff with no test path appends the skip checkpoint, any other diff renders the brief.

const PINNED_PLAN = PLAN.replace(
  "#### [NEW] src/second.ts\n- Purpose: Private second detail.",
  "#### [NEW] src/second.ts\n- Purpose: Private second detail.\n#### [NEW] docs/pinned.md\n- Purpose: Pinned doc."
).replace(
  "  - Changes: src/second.ts\n",
  "  - Changes: src/second.ts, docs/pinned.md\n"
);

const RECORDED_BASE = "a".repeat(40);
const INTEGRATION_HEAD = "b".repeat(40);

const isClassified = withFields({
  skipped: flag,
  head: text,
  paths: listOf(text),
  required: listOf(text),
  reason: optional(text),
  briefPath: optional(text),
  seq: optional(numeric),
  warnings: optional(listOf(text)),
});

// Opens an integration whose Git reads report `changed` (read at each call) since the base, one HEAD and tree id, and a clean status.
const openedWith = async (changed: string[], source = PLAN) => {
  const f = await fixture(false, source);

  await f.approve();
  await f.openIntegration();
  f.deps.run = async (argv) => {
    await Promise.resolve();

    if (argv.includes("status")) {
      return { exit: 0, stdout: "", stderr: "" };
    }

    if (argv.includes("rev-parse")) {
      return { exit: 0, stdout: `${INTEGRATION_HEAD}\n`, stderr: "" };
    }

    assert.ok(
      argv.includes("diff") || argv.includes("ls-files"),
      JSON.stringify(argv)
    );

    // The dirty-path guard reads the working tree against HEAD: clean.
    if (argv.includes("ls-files") || argv.includes("HEAD")) {
      return { exit: 0, stdout: "", stderr: "" };
    }

    return {
      exit: 0,
      stdout: changed.map((file) => `${file}\0`).join(""),
      stderr: "",
    };
  };

  return f;
};

const cleanupFlags = (f: Fixture) => [
  "--base",
  RECORDED_BASE,
  "--integration-path",
  fs.realpathSync(path.join(f.session, ".state/worktrees/integration")),
];

const classify = async (f: Fixture, values = cleanupFlags(f)) => {
  f.lines.length = 0;

  const exit = await main(
    [
      "brief",
      "test-cleanup",
      ...values,
      "--session",
      f.session,
      "--host",
      "codex",
    ],
    f.deps
  );

  const output = f.output();

  return {
    exit,
    output,
    value:
      exit === 0 && (output.path ?? "").length > 0
        ? readJson(defined(output.path), isClassified)
        : null,
  };
};

const skipNotes = (f: Fixture) =>
  foldLedger(f.session).records.filter((row) =>
    row.key.startsWith("test-cleanup:skip:")
  );

const cleanupBriefs = (f: Fixture) => {
  const directory = path.join(f.session, ".state/briefs");

  return fs.existsSync(directory) ? fs.readdirSync(directory).toSorted() : [];
};

describe("brief test-cleanup classification", () => {
  test("brief test-cleanup skips a doc-only diff with the proving checkpoint and renders no brief", async () => {
    const f = await openedWith(["README.txt", "docs/notes.md"]);

    try {
      const briefs = cleanupBriefs(f);
      const done = await classify(f);

      assert.equal(done.exit, 0, JSON.stringify(done));

      const value = defined(done.value);

      assert.equal(value.skipped, true);
      assert.equal(value.head, INTEGRATION_HEAD);
      assert.deepEqual(value.paths, ["README.txt", "docs/notes.md"]);
      assert.deepEqual(value.required, []);
      assert.equal(value.reason, "doc-only");
      assert.equal(value.briefPath, undefined);
      assert.deepEqual(cleanupBriefs(f), briefs);

      const [note, ...rest] = skipNotes(f);

      assert.equal(rest.length, 0);
      assert.equal(defined(note).by, "tool");
      assert.match(
        defined(note).key,
        new RegExp(`^test-cleanup:skip:\\d+:${INTEGRATION_HEAD}$`, "u")
      );
      assert.equal(defined(note).seq, value.seq);

      // The skip route is the one `ledger append - --cleanup skip` takes, so its replay dedupes onto the same record.
      f.lines.length = 0;

      const replay = await main(
        ["ledger", "append", "-", "--cleanup", "skip", "--session", f.session],
        { ...f.deps, readStdin: () => JSON.stringify({ head: value.head }) }
      );

      assert.equal(replay, 0, JSON.stringify(f.lines));
      assert.equal(skipNotes(f).length, 1);
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup skips a doc-only diff without reading a broken config, and a diff that touches a test path refuses it before any brief", async () => {
    const changed = ["docs/notes.md"];
    const f = await openedWith(changed);
    const { skillRoot } = f.deps;

    try {
      f.deps.skillRoot = workerSkill(f, "broken-cleanup-skill", "{");

      const briefs = cleanupBriefs(f);
      const skipped = await classify(f);

      assert.equal(skipped.exit, 0, JSON.stringify(skipped));
      assert.equal(defined(skipped.value).skipped, true);

      changed.push("src/code.test.ts");

      const refused = await classify(f);

      assert.equal(refused.exit, 2, JSON.stringify(refused));
      assert.equal(refused.output.reason, "config-invalid");
      assert.deepEqual(cleanupBriefs(f), briefs);
    } finally {
      f.deps.skillRoot = skillRoot;
      f.cleanup();
    }
  });

  test("brief test-cleanup refuses to skip on a dirty integration checkout and records nothing", async () => {
    const f = await openedWith(["docs/notes.md"]);
    const { run } = f.deps;

    try {
      f.deps.run = async (argv, options) =>
        argv.includes("status")
          ? { exit: 0, stdout: "?? stray.txt\n", stderr: "" }
          : await run(argv, options);

      const briefs = cleanupBriefs(f);
      const done = await classify(f);

      assert.equal(done.exit, 4, JSON.stringify(done));
      assert.equal(done.output.reason, "target-moved");
      assert.equal(skipNotes(f).length, 0);
      assert.deepEqual(cleanupBriefs(f), briefs);
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup skips an empty diff", async () => {
    const f = await openedWith([]);

    try {
      const briefs = cleanupBriefs(f);
      const done = await classify(f);

      assert.equal(done.exit, 0, JSON.stringify(done));

      const value = defined(done.value);

      assert.equal(value.skipped, true);
      assert.deepEqual(value.paths, []);
      assert.equal(skipNotes(f).length, 1);
      assert.deepEqual(cleanupBriefs(f), briefs);
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup keeps a doc that a check criterion pins required but skips cleanup", async () => {
    const f = await openedWith(["docs/pinned.md"], PINNED_PLAN);

    try {
      const done = await classify(f);
      const value = defined(done.value);

      assert.equal(done.exit, 0, JSON.stringify(done));
      assert.equal(value.skipped, true);
      assert.equal(value.reason, "doc-only");
      assert.deepEqual(value.required, ["docs/pinned.md"]);
      assert.equal(skipNotes(f).length, 1);
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup skips a code-only diff with reason no-test-paths and renders no brief", async () => {
    const f = await openedWith(["src/file.ts", "docs/notes.md"]);

    try {
      const briefs = cleanupBriefs(f);
      const done = await classify(f);
      const value = defined(done.value);

      assert.equal(done.exit, 0, JSON.stringify(done));
      assert.equal(value.skipped, true);
      assert.equal(value.reason, "no-test-paths");
      assert.deepEqual(value.required, ["src/file.ts"]);
      assert.equal(value.briefPath, undefined);
      assert.match(done.output.summary, /no-test-paths/u);
      assert.equal(skipNotes(f).length, 1);
      assert.deepEqual(cleanupBriefs(f), briefs);
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup renders the brief for a code diff that also touches a test path and lists the paths that need cleanup", async () => {
    const f = await openedWith([
      "src/file.ts",
      "src/file.test.ts",
      "docs/notes.md",
    ]);

    try {
      const done = await classify(f);
      const value = defined(done.value);

      assert.equal(done.exit, 0, JSON.stringify(done));
      assert.equal(value.skipped, false);
      assert.equal(value.reason, undefined);
      assert.deepEqual(value.paths, [
        "docs/notes.md",
        "src/file.test.ts",
        "src/file.ts",
      ]);
      assert.deepEqual(value.required, ["src/file.test.ts", "src/file.ts"]);
      assert.ok(fs.existsSync(defined(value.briefPath)));
      assert.equal(skipNotes(f).length, 0);
      assert.match(done.output.summary, /2 path\(s\) need cleanup/u);
    } finally {
      f.cleanup();
    }
  });

  test("a direct cleanup skip refuses a test-touching diff and appends nothing", async () => {
    const f = await openedWith(["src/file.ts", "src/file.test.ts"]);

    try {
      const exit = await main(
        ["ledger", "append", "-", "--cleanup", "skip", "--session", f.session],
        {
          ...f.deps,
          readStdin: () => JSON.stringify({ head: INTEGRATION_HEAD }),
        }
      );

      assert.equal(exit, 4, JSON.stringify(f.lines));
      assert.equal(f.output().reason, "review-required");
      assert.match(f.output().summary, /src\/file\.test\.ts/u);
      assert.match(f.output().summary, /brief test-cleanup/u);
      assert.equal(skipNotes(f).length, 0);
    } finally {
      f.cleanup();
    }
  });

  test("a direct cleanup skip on a code-only diff appends once and dedupes on replay", async () => {
    const f = await openedWith(["src/file.ts"]);

    try {
      const skip = async () => {
        f.lines.length = 0;

        return await main(
          [
            "ledger",
            "append",
            "-",
            "--cleanup",
            "skip",
            "--session",
            f.session,
          ],
          {
            ...f.deps,
            readStdin: () => JSON.stringify({ head: INTEGRATION_HEAD }),
          }
        );
      };

      assert.equal(await skip(), 0, JSON.stringify(f.lines));
      assert.equal(skipNotes(f).length, 1);
      assert.equal(await skip(), 0, JSON.stringify(f.lines));
      assert.equal(skipNotes(f).length, 1);
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup refuses without an open integration and writes nothing", async () => {
    const f = await fixture();

    try {
      await f.approve();

      const briefs = cleanupBriefs(f);
      const done = await classify(f);

      assert.equal(done.exit, 4);
      assert.equal(done.output.reason, "nothing-to-review");
      assert.deepEqual(cleanupBriefs(f), briefs);
      assert.equal(skipNotes(f).length, 0);
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup renders the recorded base and warns when the given base differs, on a test-touching diff and on a doc-only skip", async () => {
    const other = "c".repeat(40);

    for (const [changed, skipped] of [
      [["src/file.ts", "src/file.test.ts"], false],
      [["docs/notes.md"], true],
    ] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const f = await openedWith([...changed]);
      const { skillRoot } = f.deps;

      try {
        // A configured skill keeps the missing-config warning out of the warning list.
        f.deps.skillRoot = workerSkill(
          f,
          "configured-cleanup-skill",
          VALID_WORKER_CONFIG
        );

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const done = await classify(f, [
          "--base",
          other,
          "--integration-path",
          fs.realpathSync(path.join(f.session, ".state/worktrees/integration")),
        ]);

        assert.equal(done.exit, 0, JSON.stringify(done));

        const value = defined(done.value);

        assert.equal(value.skipped, skipped);
        assert.equal(skipNotes(f).length, skipped ? 1 : 0);

        if (!skipped) {
          const brief = fs.readFileSync(defined(value.briefPath), "utf-8");

          assert.ok(brief.includes(`base \`${RECORDED_BASE}\``));
          assert.ok(!brief.includes(other));
        }

        const [warning, ...rest] = value.warnings ?? [];

        assert.equal(rest.length, 0, JSON.stringify(value.warnings));
        assert.match(
          defined(warning),
          new RegExp(`base.*${RECORDED_BASE}`, "u")
        );
      } finally {
        f.deps.skillRoot = skillRoot;
        f.cleanup();
      }
    }
  });

  test("brief test-cleanup refuses when the recorded checkout no longer exists", async () => {
    const f = await openedWith(["src/file.ts"]);

    try {
      fs.rmSync(path.join(f.session, ".state/worktrees/integration"), {
        recursive: true,
        force: true,
      });

      const briefs = cleanupBriefs(f);
      const done = await classify(f, []);

      assert.equal(done.exit, 4);
      assert.equal(done.output.reason, "nothing-to-review");
      assert.deepEqual(cleanupBriefs(f), briefs);
      assert.equal(skipNotes(f).length, 0);
    } finally {
      f.cleanup();
    }
  });
});

// SECTION: brief test-cleanup lanes
// Lane state and numstat feed the lane plan; the working tree against HEAD feeds the dirty-path guard.

const isLaneStep = withFields({
  skipped: flag,
  mode: text,
  head: text,
  paths: listOf(text),
  briefPath: optional(text),
  model: anything,
  effort: anything,
  launchAs: nullable(text),
  warnings: listOf(text),
  lanes: optional(
    listOf(
      withFields({
        id: text,
        kind: text,
        paths: listOf(text),
        attempt: numeric,
        briefPath: text,
        reportPath: text,
      })
    )
  ),
  open: optional(
    listOf(
      withFields({
        id: text,
        attempt: numeric,
        reportPath: text,
        diagnostic: optional(text),
      })
    )
  ),
  reports: optional(listOf(text)),
});

const nulSeparated = (paths: string[]) =>
  paths.map((file) => `${file}\0`).join("");

/** Opens an integration whose Git reads report `numstat` lines per test path and `dirty` working-tree paths. */
const openedWithNumstat = async (
  numstat: Record<string, number>,
  dirty: string[] = []
) => {
  const f = await openedWith(Object.keys(numstat));
  const { run } = f.deps;

  // The fixture session outlives a test, so drop the lane state an earlier test left.
  fs.rmSync(path.join(f.session, ".state/cleanup"), {
    recursive: true,
    force: true,
  });

  f.deps.run = async (argv, options) => {
    if (argv.includes("--numstat")) {
      return {
        exit: 0,
        stdout: Object.entries(numstat)
          .map(([file, lines]) => `${lines}\t0\t${file}\0`)
          .join(""),
        stderr: "",
      };
    }

    if (argv.includes("log")) {
      return { exit: 0, stdout: "message\n", stderr: "" };
    }

    if (argv.includes("ls-files")) {
      return { exit: 0, stdout: "", stderr: "" };
    }

    return argv.includes("diff") && argv.includes("HEAD")
      ? { exit: 0, stdout: nulSeparated(dirty), stderr: "" }
      : await run(argv, options);
  };

  return f;
};

/** Opens two diff lanes: `a` (700 lines) and `b` (500 lines) split at the 800-line threshold. */
const openedTwoLanes = async () =>
  await openedWithNumstat({
    "tests/a.test.ts": 700,
    "tests/b.test.ts": 500,
  });

/** Moves the integration HEAD past the lane plan without a cleanup trailer. */
const moveHead = (f: Fixture, head: string) => {
  const { run } = f.deps;

  f.deps.run = async (argv, options) =>
    argv.includes("rev-parse") && !argv.includes("HEAD^")
      ? { exit: 0, stdout: `${head}\n`, stderr: "" }
      : await run(argv, options);
};

const laneStep = async (f: Fixture, ...more: string[]) => {
  const done = await classify(f, [...cleanupFlags(f), ...more]);

  assert.equal(done.exit, 0, JSON.stringify(done));

  return {
    ...readJson(defined(done.output.path), isLaneStep),
    summary: done.output.summary,
  };
};

/** The lanes one call launches; a wait or a finished call launches none. */
const launchedLanes = async (f: Fixture, ...more: string[]) => {
  const step = await laneStep(f, ...more);

  return defined(step.lanes);
};

const laneManifest = (f: Fixture) =>
  path.join(f.session, ".state/cleanup/manifest.json");

const SAMPLE_COUNTS = { deleted: 1, merged: 0 };

const finishLane = (
  reportPath: string,
  counts: { deleted: number; merged: number } = SAMPLE_COUNTS,
  status = "Status: DONE"
) => {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });

  fs.writeFileSync(
    reportPath,
    `${status}\n\nCleaned.\n\n\`\`\`json\n${JSON.stringify(counts)}\n\`\`\`\n`
  );
};

const refusedStep = async (f: Fixture, reason: string, ...more: string[]) => {
  const done = await classify(f, [...cleanupFlags(f), ...more]);

  assert.equal(done.output.reason, reason, JSON.stringify(done));

  return done;
};

describe("brief test-cleanup lanes", () => {
  test("brief test-cleanup keeps one worker for two test files at or below the line threshold and names the launch fields", async () => {
    const f = await openedWithNumstat({
      "tests/a.test.ts": 500,
      "tests/b.test.ts": 300,
    });

    try {
      const step = await laneStep(f);

      assert.equal(step.mode, "single");
      assert.equal(step.lanes, undefined);
      assert.equal(step.open, undefined);
      assert.ok("model" in step && "effort" in step);
      assert.ok(fs.existsSync(defined(step.briefPath)));
      assert.ok(!fs.existsSync(path.join(f.session, ".state/cleanup")));
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup launches a wave with one brief per lane and writes the manifest last, waits while an attempt is open and sweeps alone", async () => {
    const f = await openedTwoLanes();
    const seen: number[] = [];

    f.deps.launch = () => {
      seen.push(
        fs.existsSync(laneManifest(f))
          ? storedAttempts(laneManifest(f)).flat().length
          : -1
      );
    };

    try {
      const wave = await laneStep(f);
      const lanes = defined(wave.lanes);

      assert.equal(wave.mode, "lane");
      assert.ok("model" in wave && "effort" in wave);
      assert.equal(wave.briefPath, undefined);
      assert.deepEqual(wave.open, []);
      assert.deepEqual(wave.reports, []);

      assert.deepEqual(
        lanes.map(({ id, kind, paths, attempt }) => [id, kind, paths, attempt]),
        [
          ["L1", "diff", ["tests/a.test.ts"], 1],
          ["L2", "diff", ["tests/b.test.ts"], 2],
        ]
      );

      // Every brief existed before the manifest recorded any attempt.
      assert.deepEqual(seen, [0, 0]);
      assert.equal(new Set(lanes.map(({ briefPath }) => briefPath)).size, 2);

      const [first, second] = lanes;
      const brief = fs.readFileSync(defined(first).briefPath, "utf-8");

      assert.match(brief, /\.state[\\/]cleanup[\\/]L1-1\.report\.md/u);
      assert.match(brief, /tests\/a\.test\.ts/u);
      assert.doesNotMatch(brief, /tests\/b\.test\.ts/u);
      assert.match(wave.summary, /launch L1@1 .*; L2@2 /u);

      // No report exists, and age never closes an attempt, so the call waits and changes nothing.
      const stored = fs.readFileSync(laneManifest(f), "utf-8");
      const wait = await laneStep(f);

      assert.deepEqual(wait.lanes, []);
      assert.deepEqual(
        wait.open?.map(({ id, attempt }) => [id, attempt]),
        [
          ["L1", 1],
          ["L2", 2],
        ]
      );
      assert.deepEqual(wait.reports, []);
      assert.match(wait.summary, /wait for the report of/u);
      assert.equal(fs.readFileSync(laneManifest(f), "utf-8"), stored);

      finishLane(defined(first).reportPath);
      finishLane(defined(second).reportPath);

      const sweep = await laneStep(f);
      const swept = defined(sweep.lanes);

      assert.deepEqual(
        swept.map(({ id, kind, attempt }) => [id, kind, attempt]),
        [["sweep", "sweep", 3]]
      );
      assert.deepEqual(sweep.open, []);

      const sweepBrief = fs.readFileSync(defined(swept[0]).briefPath, "utf-8");

      assert.match(sweepBrief, /L1-1\.report\.md/u);
      assert.match(sweepBrief, /L2-2\.report\.md/u);

      finishLane(defined(swept[0]).reportPath);

      const done = await laneStep(f);

      assert.deepEqual(done.lanes, []);
      assert.deepEqual(done.open, []);
      assert.deepEqual(done.reports, [
        ".state/cleanup/L1-1.report.md",
        ".state/cleanup/L2-2.report.md",
        ".state/cleanup/sweep-3.report.md",
      ]);
      assert.match(done.summary, /worktree commit --test-cleanup-json/u);

      const finished = fs.readFileSync(laneManifest(f), "utf-8");

      const again = await laneStep(f);

      assert.deepEqual(again.reports, done.reports);
      assert.equal(fs.readFileSync(laneManifest(f), "utf-8"), finished);
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup relaunches a lane after --lane-failed or a blocked report with a fresh report path, caps it at 2 attempts and sweeps in the same call", async () => {
    const f = await openedTwoLanes();

    try {
      const [first, second] = await launchedLanes(f);

      finishLane(defined(second).reportPath);

      const [retry] = await launchedLanes(
        f,
        "--lane-failed",
        "L1@1=handle lost"
      );

      assert.deepEqual([defined(retry).id, defined(retry).attempt], ["L1", 3]);
      assert.match(defined(retry).reportPath, /L1-3\.report\.md$/u);
      assert.notEqual(defined(retry).reportPath, defined(first).reportPath);

      finishLane(
        defined(retry).reportPath,
        { deleted: 0, merged: 0 },
        "Status: BLOCKED"
      );

      const swept = await laneStep(f);

      assert.deepEqual(
        defined(swept.lanes).map(({ id, attempt }) => [id, attempt]),
        [["sweep", 4]]
      );
      assert.match(
        swept.warnings.join("\n"),
        /^L1: capped after 2 attempts: report \.state\/cleanup\/L1-3\.report\.md has Status: BLOCKED$/mu
      );
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup refuses --lane-failed that names no open attempt, on a lane plan and without one, and changes and records nothing", async () => {
    const f = await openedTwoLanes();

    try {
      await laneStep(f);

      const stored = fs.readFileSync(laneManifest(f), "utf-8");
      const briefs = cleanupBriefs(f);

      for (const key of ["L1@9", "L9@1", "L1@1x", "L1"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const done = await refusedStep(
          f,
          "invalid-input",
          "--lane-failed",
          `${key}=gone`
        );

        assert.equal(done.exit, 1);
      }

      const named = await refusedStep(
        f,
        "invalid-input",
        "--lane-failed",
        "L1@9=gone"
      );

      assert.match(named.output.summary, /open attempts: L1@1, L2@2/u);
      assert.equal(fs.readFileSync(laneManifest(f), "utf-8"), stored);
      assert.deepEqual(cleanupBriefs(f), briefs);

      // The accepting call for the same open key relaunches the lane once the other lane settled.
      const [, second] = storedAttempts(laneManifest(f));

      finishLane(path.join(f.session, defined(second?.[0]).report));

      const [retry] = await launchedLanes(f, "--lane-failed", "L1@1=gone");

      assert.equal(defined(retry).attempt, 3);
    } finally {
      f.cleanup();
    }

    const single = await openedWithNumstat({ "tests/a.test.ts": 100 });
    const docs = await openedWith(["docs/notes.md"]);

    try {
      const before = cleanupBriefs(single);

      await refusedStep(single, "invalid-input", "--lane-failed", "L1@1=x");
      assert.ok(!fs.existsSync(path.join(single.session, ".state/cleanup")));
      assert.deepEqual(cleanupBriefs(single), before);

      const done = await classify(docs, [
        ...cleanupFlags(docs),
        "--lane-failed",
        "L1@1=x",
      ]);

      assert.equal(done.output.reason, "invalid-input", JSON.stringify(done));
      assert.equal(skipNotes(docs).length, 0);
    } finally {
      single.cleanup();
      docs.cleanup();
    }
  });

  test("brief test-cleanup refuses a manifest of an earlier version, names the lane folder, writes nothing, and plans from the first lane once the folder is gone", async () => {
    const f = await openedTwoLanes();

    try {
      await laneStep(f);

      dropAttemptStates(laneManifest(f));

      const briefs = cleanupBriefs(f);
      const refused = await refusedStep(f, "invalid-record");
      const folder = path.join(f.session, ".state", "cleanup");

      assert.equal(refused.exit, 1);
      assert.ok(
        refused.output.summary.includes(folder),
        refused.output.summary
      );
      assert.match(refused.output.summary, /no earlier worker runs/u);
      assert.deepEqual(cleanupBriefs(f), briefs);
      assert.equal(skipNotes(f).length, 0);

      fs.rmSync(folder, { recursive: true });

      const [again] = await launchedLanes(f);

      assert.deepEqual([defined(again).id, defined(again).attempt], ["L1", 1]);
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup plans again over a lane folder that holds no manifest", async () => {
    const f = await openedTwoLanes();

    try {
      const stray = path.join(f.session, ".state/cleanup/L1-1.report.md");

      finishLane(stray);

      const [first] = await launchedLanes(f);

      assert.deepEqual([defined(first).id, defined(first).attempt], ["L1", 1]);
      assert.ok(!fs.existsSync(stray));
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup keeps a lane state at a moved HEAD while an attempt is open and plans again once none is open", async () => {
    const f = await openedTwoLanes();

    try {
      const [first, second] = await launchedLanes(f);

      moveHead(f, "c".repeat(40));

      const stored = fs.readFileSync(laneManifest(f), "utf-8");
      const held = await laneStep(f);

      assert.deepEqual(held.lanes, []);
      assert.equal(held.open?.length, 2);
      assert.match(held.warnings.join("\n"), /HEAD moved since the lane plan/u);
      assert.equal(fs.readFileSync(laneManifest(f), "utf-8"), stored);

      // Both handles ended: a valid report settles one attempt, `--lane-failed` closes the other, and the lanes plan again.
      finishLane(defined(first).reportPath);

      const [replanned] = await launchedLanes(
        f,
        "--lane-failed",
        `L2@${defined(second).attempt}=handle lost`
      );

      assert.deepEqual(
        [defined(replanned).id, defined(replanned).attempt],
        ["L1", 1]
      );

      // The old plan's valid report stood at this path, and the new attempt does not settle on it.
      assert.ok(!fs.existsSync(defined(replanned).reportPath));

      const wait = await laneStep(f);

      assert.deepEqual(wait.lanes, []);
      assert.equal(wait.open?.length, 2);
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup leaves no lane state when the config refuses the launch", async () => {
    const f = await openedTwoLanes();
    const { skillRoot } = f.deps;

    try {
      f.deps.skillRoot = workerSkill(f, "broken-lane-skill", "{");

      const refused = await classify(f);

      assert.equal(refused.exit, 2, JSON.stringify(refused));
      assert.equal(refused.output.reason, "config-invalid");
      assert.ok(!fs.existsSync(path.join(f.session, ".state/cleanup")));
    } finally {
      f.deps.skillRoot = skillRoot;
      f.cleanup();
    }
  });

  test("brief test-cleanup refuses a dirty path outside the cleanup scope before it renders anything", async () => {
    const f = await openedWithNumstat(
      { "src/file.ts": 10, "tests/a.test.ts": 10 },
      ["src/other.ts", "tests/ok.test.ts"]
    );

    try {
      const briefs = cleanupBriefs(f);
      const done = await classify(f);

      assert.equal(done.exit, 1, JSON.stringify(done));
      assert.equal(done.output.reason, "invalid-input");
      assert.match(done.output.summary, /src\/other\.ts/u);
      assert.doesNotMatch(done.output.summary, /tests\/ok\.test\.ts/u);
      assert.match(done.output.summary, /git show HEAD:/u);
      assert.deepEqual(cleanupBriefs(f), briefs);
      assert.ok(!fs.existsSync(path.join(f.session, ".state/cleanup")));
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
  copyDispatchRulesSources(skill, skillRoot);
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
      warnings: optional(listOf(text)),
    });

    const writerValue = async (host: PlatformId, level: string) => {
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
    assert.ok(openLow.summary.includes(openLow.launchAs));
    // OpenCode writer without effort carries the plain value.
    const openHigh = await writerValue("opencode", "high");
    assert.deepEqual(openHigh.model, ["prov/plain"]);
    assert.equal(openHigh.effort, null);
    assert.equal(openHigh.launchAs, "launch: model prov/plain, no effort set");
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

    // Explorer and test-cleanup read the utility entry.
    const explorerCheck = withFields({
      briefPath: text,
      model: anything,
      effort: anything,
      launchAs: nullable(text),
      warnings: optional(listOf(text)),
    });

    const explorerValue = async (host: PlatformId) => {
      const valuesPath = path.join(f.session, `explorer-${host}.json`);
      fs.writeFileSync(
        valuesPath,
        JSON.stringify({
          objective: "Map.",
          questions: "Which callers cover it?",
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
    assert.ok(expOpen.summary.includes(expOpen.launchAs));
    const expOpenBrief = fs.readFileSync(expOpen.briefPath, "utf-8");

    assert.ok(
      expOpenBrief.includes(`Utility tier for this host — ${expOpen.launchAs}.`)
    );
    const expCodex = await explorerValue("codex");
    assert.deepEqual(expCodex.model, ["codex-exp"]);
    assert.equal(expCodex.effort, null);
    assert.equal(expCodex.launchAs, "launch: model codex-exp, no effort set");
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
    });

    const cleanupValue = async (host: PlatformId) => {
      const valuesPath = path.join(f.session, `cleanup-${host}.json`);
      fs.writeFileSync(
        valuesPath,
        JSON.stringify({
          base: "a".repeat(40),
          integrationPath: "integration",
        })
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
    assert.ok(cleanOpen.summary.includes(cleanOpen.launchAs));
    // The verifier lead shares the utility entry, never the writer's coding entry.
    const verifierValuesPath = path.join(f.session, "verifier-opencode.json");
    fs.writeFileSync(
      verifierValuesPath,
      JSON.stringify({
        checkoutPath: "integration",
        base: "a".repeat(40),
        specPath: f.artifact("verifier.spec.md", specWithCriteria(1)),
        cycle: "2",
        constraints: "Cycle 2. Re-check the proof.",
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
    assert.equal(verifier.effort, "exp-eff");
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(verifier.launchAs, cleanOpen.launchAs);
    // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.ok(verifierOut.summary.includes(verifier.launchAs));
    const cleanMissing = await cleanupValue("copilot");
    assert.equal(cleanMissing.model, null);
    assert.equal(cleanMissing.effort, null);
    assert.equal(cleanMissing.launchAs, null);
    // A missing config never refuses a render: launch values are null and the result warns.
    fs.unlinkSync(configPath);
    const nullWriter = await writerValue("codex", "low");
    assert.equal(nullWriter.model, null);
    assert.equal(nullWriter.effort, null);
    assert.match(
      nullWriter.warnings?.[0] ?? "",
      /^Config file not found: tried /u
    );
    assert.match(nullWriter.summary, /; 1 warning/u);
    const nullExplorer = await explorerValue("codex");
    assert.equal(nullExplorer.model, null);
    assert.match(
      nullExplorer.warnings?.[0] ?? "",
      /^Config file not found: tried /u
    );
    assert.match(nullExplorer.summary, /; 1 warning/u);
  } finally {
    f.deps.skillRoot = skillRoot;
    f.deps.orchestrator = orchestrator;
    f.cleanup();
  }
});

// SECTION: worker renders and the config

/** A skill root holding every template a worker render reads and a `config.jsonc` with the given text (none when null). */
const workerSkill = (f: Fixture, name: string, config: string | null) => {
  const source = path.resolve("skills/dispatch");
  const skill = path.join(f.root, name);
  const templates = path.join(skill, "references", "templates");

  fs.mkdirSync(templates, { recursive: true });

  for (const template of [
    "writer-brief.md",
    "explorer-brief.md",
    "test-cleanup-brief.md",
    "verifier-brief.md",
    "increment-orchestrator-brief.md",
    "quality-bar.md",
    "context-map.md",
  ]) {
    fs.copyFileSync(
      path.join(source, "references", "templates", template),
      path.join(templates, template)
    );
  }

  fs.copyFileSync(
    path.join(source, "references", "spec-stage.md"),
    path.join(skill, "references", "spec-stage.md")
  );
  copyDispatchRulesSources(skill, source);

  if (config !== null) {
    fs.writeFileSync(path.join(skill, "config.jsonc"), config);
  }

  return skill;
};

const VALID_WORKER_CONFIG = JSON.stringify({
  reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
  coding: { codex: { low: { model: "codex-low" } } },
  utility: { codex: { model: "codex-exp", "context-limit": 300_000 } },
});

/** The session tree without the values files that `renderWorkers` writes and the result envelopes that each CLI call stores, so a refused render must leave the rest as it was. */
const stored = (session: string) =>
  Object.fromEntries(
    Object.entries(treeSnapshot(session) ?? {}).filter(
      ([key]) =>
        !key.endsWith("-values.json") &&
        !key.startsWith(path.join(".state", "results"))
    )
  );

/** The design session that the orchestrator render of `renderWorkers` reads; it sits beside the plan session and is created once. */
const workerDesign = async (f: Awaited<ReturnType<typeof fixture>>) => {
  const session = path.join(
    f.root,
    ".scratch",
    "dispatch-skills",
    "20261023T0001Z-worker-design"
  );

  if (!fs.existsSync(session)) {
    fs.mkdirSync(session, { recursive: true });
    const manifest = readManifest(f.session);

    createSessionDb(session, {
      manifest: { ...manifest, folderName: path.basename(session) },
    });

    const design = await seedDesignSession(f, session, SAFE_INCREMENTS);
    await design.mark("I01", "seeded");
  }

  return session;
};

/** Renders each worker brief on the host `codex` and returns every exit code and result in order. */
const renderWorkers = async (f: Awaited<ReturnType<typeof fixture>>) => {
  const design = await workerDesign(f);

  const values = (name: string, body: unknown) => {
    const file = path.join(f.session, `${name}-values.json`);
    fs.writeFileSync(file, JSON.stringify(body));

    return file;
  };

  const calls: [string, string[], string?][] = [
    ["writer", ["brief", "render", "T1"]],
    [
      "explorer",
      [
        "brief",
        "explorer",
        values("explorer", {
          objective: "Map.",
          questions: "Which callers cover it?",
        }),
      ],
    ],
    ["test-cleanup", ["brief", "test-cleanup"]],
    [
      "verifier",
      [
        "brief",
        "verifier",
        values("verifier", {
          checkoutPath: "checkout",
          base: "base",
          specPath: f.artifact("spec.md", specWithCriteria(1)),
          cycle: "1",
          constraints: "Cycle 1. Re-check the proof. No test edits.",
        }),
      ],
    ],
    [
      "orchestrator",
      ["brief", "orchestrator", ...orchestratorFlags("I01")],
      design,
    ],
  ];

  const results: {
    label: string;
    exit: number;
    out: ReturnType<typeof f.output>;
  }[] = [];

  for (const [label, args, session = f.session] of calls) {
    f.lines.length = 0;

    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits share one session and one output line each
    const exit = await main(
      [...args, "--session", session, "--host", "codex"],
      f.deps
    );

    results.push({ label, exit, out: f.output() });
  }

  return results;
};

test("worker renders refuse an existing invalid config before any brief, directory or launch", async () => {
  const f = await fixture(false, PLAN);
  await f.openIntegration();
  const { skillRoot, orchestrator } = f.deps;
  const launched: string[] = [];

  try {
    await f.approve();
    await f.launch();
    f.deps.orchestrator = { platform: "codex", model: null };

    f.deps.launch = (role, file) => {
      launched.push(`${role} ${file}`);
    };

    const design = await workerDesign(f);

    for (const config of ["{", "[]", '{"unknown":true}', "{}"]) {
      f.deps.skillRoot = workerSkill(f, "invalid-skill", config);

      const before = stored(f.session);

      // oxlint-disable-next-line eslint/no-await-in-loop -- each config renders against the one session
      const results = await renderWorkers(f);

      for (const { label, exit, out } of results) {
        assert.equal(exit, 2, `${label} with ${config}`);
        assert.equal(out.reason, "config-invalid", `${label} with ${config}`);
      }

      assert.deepEqual(launched, [], config);
      assert.deepEqual(stored(f.session), before, config);
      assert.equal(
        fs.existsSync(path.join(design, ".state", "briefs")),
        false,
        config
      );
    }

    f.deps.skillRoot = workerSkill(f, "invalid-skill", '{"unknown":true}');
    const [writer] = await renderWorkers(f);

    assert.match(
      defined(writer).out.summary,
      /Unrecognized top-level key "unknown"/u
    );
  } finally {
    f.deps.skillRoot = skillRoot;
    f.deps.orchestrator = orchestrator;
    delete f.deps.launch;
    f.cleanup();
  }
});

test("worker renders warn about a missing config, render null launch values and still launch", async () => {
  const f = await fixture(false, PLAN);
  await f.openIntegration();
  const { skillRoot, orchestrator } = f.deps;
  const launched: string[] = [];

  try {
    await f.approve();
    await f.launch();
    f.deps.orchestrator = { platform: "codex", model: null };
    f.deps.skillRoot = workerSkill(f, "bare-skill", null);

    f.deps.launch = (role, file) => {
      launched.push(`${role} ${file}`);
    };

    const results = await renderWorkers(f);

    assert.equal(launched.length, results.length);

    for (const { label, exit, out } of results) {
      assert.equal(exit, 0, `${label}: ${out.summary}`);

      const value = readJson(
        defined(out.path),
        withFields({
          warnings: listOf(text),
          model: optional(nullable(anything)),
        })
      );

      // The verifier brief also warns that the bound plan has no credited check.
      const expected = label === "verifier" ? 2 : 1;
      assert.match(
        out.summary,
        new RegExp(`; ${expected} warnings?`, "u"),
        label
      );
      assert.equal(value.warnings.length, expected, label);
      assert.match(
        defined(value.warnings[0]),
        /^Config file not found: tried .*config\.local\.jsonc.*config\.jsonc\. Copy config\.sample\.jsonc to /u,
        label
      );

      if ("model" in value) {
        assert.equal(value.model, null, label);
      }
    }
  } finally {
    f.deps.skillRoot = skillRoot;
    f.deps.orchestrator = orchestrator;
    delete f.deps.launch;
    f.cleanup();
  }
});

test("worker renders with a valid config add no warning", async () => {
  const f = await fixture(false, PLAN);
  await f.openIntegration();
  const { skillRoot, orchestrator } = f.deps;

  try {
    await f.approve();
    await f.launch();
    f.deps.orchestrator = { platform: "codex", model: null };
    f.deps.skillRoot = workerSkill(f, "valid-skill", VALID_WORKER_CONFIG);

    for (const { label, exit, out } of await renderWorkers(f)) {
      assert.equal(exit, 0, `${label}: ${out.summary}`);

      // The verifier brief warns that the bound plan has no credited check, and only that.
      if (label === "verifier") {
        assert.match(out.summary, /; 1 warning/u, label);
      } else {
        assert.doesNotMatch(out.summary, /warning/u, label);
      }
    }
  } finally {
    f.deps.skillRoot = skillRoot;
    f.deps.orchestrator = orchestrator;
    f.cleanup();
  }
});

// SECTION: writer launch tier

const TIER_CONFIG = JSON.stringify({
  reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
  coding: {
    codex: {
      low: { model: "codex-low", effort: "low-eff" },
      high: { model: "codex-high", effort: "high-eff" },
    },
  },
  utility: {
    codex: {
      model: "codex-exp",
      effort: "exp-eff",
      "context-limit": 300_000,
    },
  },
});

const withTier = (tier: string) =>
  PLAN.replace(
    "- Constraints: Preserve the first invariant.",
    `- Constraints: Preserve the first invariant.\n- Tier: ${tier}`
  );

/** Renders T1 at the `high` level on the codex host with the given skill config and plan. */
const tierFixture = async (source: string, config: string) => {
  const f = await fixture(false, source);
  const restore = { ...f.deps };

  await f.approve();
  await f.launch();
  await f.add("level", { level: "high" });
  f.deps.orchestrator = { platform: "codex", model: null };
  f.deps.skillRoot = workerSkill(f, "tier-skill", config);

  return {
    f,
    done: () => {
      f.deps.skillRoot = restore.skillRoot;
      f.deps.orchestrator = restore.orchestrator;
      f.cleanup();
    },
  };
};

test("a utility task launches on the utility entry regardless of level; coding and undeclared tasks use the coding table", async () => {
  const expected = [
    [withTier("utility"), "utility", "launch: model codex-exp, effort exp-eff"],
    [withTier("coding"), "coding", "launch: model codex-high, effort high-eff"],
    [PLAN, "coding", "launch: model codex-high, effort high-eff"],
  ] as const;

  for (const [source, tier, launchAs] of expected) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each plan renders in its own session state
    const { f, done } = await tierFixture(source, TIER_CONFIG);

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each plan renders in its own session state
      const rendered = await f.call();

      assert.equal(rendered.exit, 0, tier);

      const value = readJson(
        defined(rendered.output.path),
        withFields({ tier: text, launchAs: nullable(text) })
      );

      assert.equal(value.tier, tier);
      assert.equal(value.launchAs, launchAs);
    } finally {
      done();
    }
  }
});

test("a utility task without a utility entry refuses config-invalid before any brief or worktree, for brief render and worktree create --brief", async () => {
  const config = JSON.stringify({
    reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
    coding: { codex: { low: { model: "codex-low" } } },
    utility: { claude: { model: "claude-exp", "context-limit": 300_000 } },
  });

  const { f, done } = await tierFixture(withTier("utility"), config);

  try {
    const before = stored(f.session);
    const render = await f.call();

    assert.equal(render.exit, 2);
    assert.equal(render.output.reason, "config-invalid");

    f.lines.length = 0;

    const create = await main(
      [
        "worktree",
        "create",
        "T1",
        "--brief",
        "--session",
        f.session,
        "--host",
        "codex",
      ],
      f.deps
    );

    assert.equal(create, 2);
    assert.equal(f.output().reason, "config-invalid");
    assert.deepEqual(stored(f.session), before);
  } finally {
    done();
  }
});

test("task markdown and brief render preserve fenced heading blocks and file entries", async () => {
  const fencedHeadingPlan = PLAN.replace(
    "- Constraints: Preserve the first invariant.",
    "- Constraints: Preserve the first invariant.\n```markdown\n## Fenced Heading Two\n### Fenced Heading Three\n```"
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
});

test("verifier brief refuses blank constraints before any write, then renders the cycle, constraints and evidence paths", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const values = {
      checkoutPath: "checkout",
      base: "base",
      specPath: f.artifact("spec.md", specWithCriteria(1)),
      cycle: "2",
      constraints: "Cycle 2. Re-check the proof. No test edits.",
    };

    const file = path.join(f.session, "values.json");
    fs.writeFileSync(file, JSON.stringify({ ...values, constraints: " " }));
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
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      brief.includes(slash(value.evidenceDir))
    );
    assert.ok(
      brief.includes(slash(path.join(f.session, "verification", "2"))),
      "the cycle directory is named"
    );

    // NOTE: gate: an approval request the verifier cannot grant itself must return as NEEDS_APPROVAL; the constraints interpolate verbatim.
    for (const phrase of ["NEEDS_APPROVAL", values.constraints]) {
      assert.ok(brief.includes(phrase), phrase);
    }

    const before = fs.readdirSync(path.join(f.session, ".state", "briefs"));
    fs.writeFileSync(file, JSON.stringify({ ...values, constraints: " " }));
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

test("verifier brief names the claims file of its cycle directory", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const file = path.join(f.session, "values.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        checkoutPath: "checkout",
        base: "base",
        specPath: f.artifact("spec.md", specWithCriteria(1)),
        cycle: "3",
        constraints: "Cycle 3. Re-check the proof. checks passed.",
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
      brief.includes(
        `${slash(path.join(f.session, "verification", "3"))}/claims.json`
      )
    );
  } finally {
    f.cleanup();
  }
});

test("writer and test-cleanup briefs state the Git-write rule", async () => {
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

    // NOTE: gate: delegates run no Git write commands; the integrating orchestrator owns Git state.
    assert.match(writerBrief, /Git write commands/u);
    assert.match(cleanupBrief, /Git write commands/u);
  } finally {
    f.cleanup();
  }
});

test("test-cleanup brief forbids production mutation", async () => {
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

    // NOTE: gate: the cleanup delegate edits test files only and leaves production code untouched.
    assert.match(brief, /production mutation/iu);
  } finally {
    f.cleanup();
  }
});

// SECTION: verifier brief render paths

const specWithCriteria = (count: number) =>
  [
    "# Spec",
    "",
    "> **Status:** draft",
    "",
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
    "## Open Questions",
    "- None.",
    "## Decisions",
    "### DEC-1 — Choice",
    "- Choice: yes.",
    "## Constraints",
    "- None.",
    "## Discussion Record",
    "- None.",
    "",
  ].join("\n");

type Fixture = ReturnType<typeof sessionFixture>;

const verifierValueCheck = withFields({
  briefPath: text,
  warnings: optional(listOf(text)),
});

const gitReady = new WeakSet<Fixture>();

/** Answers the Git reads of a verifier render for a clean checkout: HEAD, its tree and the tree of HEAD plus the working files are the same two objects. */
const stubCleanGit = (f: Fixture) => {
  if (gitReady.has(f)) {
    return;
  }

  gitReady.add(f);
  f.deps.run = async (argv) => {
    await Promise.resolve();

    let stdout = "";

    if (argv.includes("HEAD^{tree}") || argv.includes("write-tree")) {
      stdout = "b".repeat(40);
    } else if (argv.includes("rev-parse")) {
      stdout = "a".repeat(40);
    }

    return { exit: 0, stdout, stderr: "" };
  };
};

/** Runs `brief verifier` on the given values and flags and returns the exit code and the one output line; an undefined payload passes no values file. */
const runVerifierCommand = async (
  f: Fixture,
  payload: unknown,
  flags: readonly string[] = []
) => {
  // The shipped skill root holds no config in CI, so a render there warns about it; these cases render on a configured copy.
  if (f.deps.skillRoot === path.resolve("skills/dispatch")) {
    f.deps.skillRoot = workerSkill(f, "configured-skill", VALID_WORKER_CONFIG);
  }

  stubCleanGit(f);

  const values = path.join(f.session, "values.json");

  if (payload !== undefined) {
    fs.writeFileSync(values, JSON.stringify(payload));
  }

  f.lines.length = 0;

  const exit = await main(
    [
      "brief",
      "verifier",
      ...(payload === undefined ? [] : [values]),
      "--session",
      f.session,
      "--host",
      "codex",
      ...flags,
    ],
    f.deps
  );

  return { exit, out: f.output() };
};

/** Runs `brief verifier` on the given values and flags and returns the exit code, the one output line and, on success, the stored value. */
const runVerifierValues = async (
  f: Fixture,
  payload: unknown,
  flags: readonly string[] = []
) => {
  const { exit, out } = await runVerifierCommand(f, payload, flags);

  return {
    exit,
    out,
    value:
      exit === 0 ? readJson(defined(out.path), verifierValueCheck) : undefined,
  };
};

/** The verifier values a case overrides. */
interface VerifierExtra {
  base?: string;
  checkoutPath?: string;
  cycle?: string;
  constraints?: string;
  specPath?: string;
}

const runVerifierBrief = async (
  f: Fixture,
  extra: VerifierExtra = {},
  flags: readonly string[] = []
) =>
  await runVerifierValues(
    f,
    {
      checkoutPath: "checkout",
      base: "base",
      specPath: f.artifact("default.spec.md", specWithCriteria(1)),
      cycle: "1",
      constraints: "Cycle 1. Re-check the proof. No test edits.",
      ...extra,
    },
    flags
  );

const assertNothingWritten = (f: Fixture) => {
  assert.equal(fs.existsSync(path.join(f.session, "verification")), false);

  assert.equal(fs.existsSync(path.join(f.session, ".state", "briefs")), false);
};

// SECTION: verifier cycle value and brief record

const seedVerification = async (
  f: Fixture,
  cycle: number,
  data: JsonObject = {}
) =>
  await appendRecords(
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
    (row) => row.data.phase === "verification-brief"
  );

test("brief record: the cycle value renders the cycle directory, the claims path and the cycle in every identifier", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit, value, out } = await runVerifierBrief(f, {
      cycle: "3",
      constraints: "Cycle 7. Re-check the proof. No test edits.",
    });

    assert.equal(exit, 0, out.summary);
    const brief = fs.readFileSync(defined(value).briefPath, "utf-8");
    const cycleDir = slash(path.join(f.session, "verification", "3"));

    assert.ok(brief.includes(`${cycleDir}/report.txt`), brief);
    assert.ok(brief.includes(`${cycleDir}/claims.json`));
    assert.ok(fs.existsSync(cycleDir));
    assert.equal(
      fs.existsSync(path.join(f.session, "verification", "7")),
      false
    );
    assert.ok(brief.includes('"id":"A3.1"'));
    assert.ok(brief.includes("`A3.<k>`"));
    assert.ok(brief.includes("`3:V<k>`"));
    assert.ok(brief.includes('"evidence":["verification/3/a.json"]'));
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
      specPath: f.artifact("spec.md", specWithCriteria(1)),
      constraints: "Cycle 2. Re-check the proof.",
    };

    const missing = await runVerifierValues(f, base);
    assert.equal(missing.exit, 1);
    assert.equal(missing.out.reason, "invalid-input");
    assertNothingWritten(f);

    for (const cycle of [
      0,
      -3,
      1.5,
      2 ** 53,
      "03",
      "0",
      "1/2",
      "..",
      "3 ",
      "9007199254740993",
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { exit, out } = await runVerifierValues(f, { ...base, cycle });
      assert.equal(exit, 1, String(cycle));
      assert.equal(out.reason, "invalid-input", String(cycle));
      assertNothingWritten(f);
      assert.equal(foldLedger(f.session).records.length, 0);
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

test("brief record: a ledger write failure after the brief write keeps the brief, leaves the ledger and lets a retry write a new key", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await appendRecords(
      f.session,
      { kind: "note", by: "orchestrator", key: "seed", data: { text: "seed" } },
      f.deps
    );

    const before = foldLedger(f.session).records;

    // Only the brief record insert fails; the atomic writes of the brief input and result still land.
    writeDb(f.session, (tx) => {
      tx.exec(
        "CREATE TRIGGER abort_brief BEFORE INSERT ON ledger WHEN NEW.key LIKE 'verification-brief:%' BEGIN SELECT RAISE(ABORT, 'brief'); END"
      );
    });

    const failed = await runVerifierBrief(f, { cycle: "2" });

    writeDb(f.session, (tx) => {
      tx.exec("DROP TRIGGER abort_brief");
    });

    assert.notEqual(failed.exit, 0);
    assert.equal(failed.out.ok, false);
    assert.deepEqual(foldLedger(f.session).records, before);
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

// NOTE: closure by a later verification or ruling is `isRecheckClosed`'s own matrix in the integration-state tests; the brief only reads it.
test("brief record: a cycle keeps its number while a verification-recheck is open", async () => {
  const f = sessionFixture({ memory: true });

  try {
    fs.mkdirSync(path.join(f.session, "verification"), { recursive: true });
    fs.writeFileSync(path.join(f.session, "verification", "report.txt"), "r");

    await seedVerification(f, 2, {
      outcome: "partial",
      open: ["2:V1"],
      report: "verification/report.txt",
    });

    // A record without a re-check gives the cycle no second run.
    const reused = await runVerifierBrief(f, { cycle: "2" });
    assert.deepEqual(defined(reused.value).warnings, [
      "cycle 2 is not the next cycle 3",
    ]);

    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "orchestrator",
        key: "recheck:2",
        data: {
          phase: "verification-recheck",
          cycle: 2,
          head: "a".repeat(40),
          reason: "late fix",
        },
      },
      f.deps
    );

    const recheck = await runVerifierBrief(f, { cycle: "2" });
    assert.equal(recheck.exit, 0);
    assert.equal("warnings" in defined(recheck.value), false);

    const other = await runVerifierBrief(f, { cycle: "1" });
    assert.deepEqual(defined(other.value).warnings, [
      "cycle 1 is not the next cycle 3",
    ]);
  } finally {
    f.cleanup();
  }
});

// SECTION: verifier lead limits

const LEAD_CONFIG = {
  reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
};

/** Points `f` at a skill root with the verifier templates and a `config.jsonc` (none when `config` is null; a string is written as is). */
const leadSkill = (f: Fixture, config: unknown) => {
  const source = path.resolve("skills/dispatch");
  const skill = path.join(f.root, "lead-skill");
  const templates = path.join(skill, "references", "templates");

  fs.mkdirSync(templates, { recursive: true });

  fs.copyFileSync(
    path.join(source, "references", "templates", "verifier-brief.md"),
    path.join(templates, "verifier-brief.md")
  );

  fs.copyFileSync(
    path.join(source, "references", "spec-stage.md"),
    path.join(skill, "references", "spec-stage.md")
  );
  copyDispatchRulesSources(skill, source);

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

const briefText = (file: string) => fs.readFileSync(file, "utf-8");

test("verifier brief names its cycle's report.txt and the tested-grade evidence rule", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const run = await runVerifierBrief(f);
    assert.equal(run.exit, 0, run.out.summary);
    const root = slash(f.session);

    const one = briefText(defined(run.value).briefPath);
    assert.ok(one.includes(`${root}/verification/1/report.txt`));
    assert.equal(one.includes(`${root}/verification/report.txt`), false);
    assert.match(one, /`tested`: .*Requires `evidence`/u);
  } finally {
    f.cleanup();
  }
});

const verifierLimitOf = async (config: unknown) => {
  const f = sessionFixture({ memory: true });

  try {
    leadSkill(f, config);

    const run = await runVerifierBrief(f);

    return {
      exit: run.exit,
      out: run.out,
      warnings: run.value?.warnings ?? [],
      limit: /at most (?<n>\d+) at once/u.exec(
        run.value ? briefText(run.value.briefPath) : ""
      )?.groups?.["n"],
      written: fs.existsSync(path.join(f.session, "verification")),
    };
  } finally {
    f.cleanup();
  }
};

test("verifier lead limits: write-concurrency sets the verifier limit, an omitted one gives 5, a missing config gives 5 and warns, and an invalid config refuses before any write", async () => {
  const two = await verifierLimitOf({ ...LEAD_CONFIG, "write-concurrency": 2 });
  const one = await verifierLimitOf({ ...LEAD_CONFIG, "write-concurrency": 1 });
  const unset = await verifierLimitOf(LEAD_CONFIG);
  assert.equal(two.limit, "2");
  assert.equal(one.limit, "1");
  assert.equal(unset.limit, "5");

  const missing = await verifierLimitOf(null);
  assert.equal(missing.limit, "5");
  assert.ok(
    missing.warnings.some((warning) => /Config file not found/u.test(warning))
  );

  const invalid = await verifierLimitOf("{ not json");
  assert.notEqual(invalid.exit, 0);
  assert.equal(invalid.written, false);
});

// SECTION: orchestrator brief
const SAFE_INCREMENTS: readonly IncrementRow[] = [
  ["I01", "none", "all", "none"],
  ["I02", "I01", "all", "none"],
  ["I03", "I02", "all", "none"],
];

const GIT_COMMIT = "c".repeat(40);

const incrementFolder = (id: string) =>
  `.scratch/dispatch-skills/20261023T0000Z-${id.toLowerCase()}`;

const walkthroughFile = (id: string) =>
  `docs/${id.toLowerCase()}.walkthrough.md`;

type IncrementPhase = "seeded" | "launched" | "completed" | "blocked";

interface DesignSessionOptions {
  /** Appends the design approval; `allIncrements` adds the opt-in flag to it. */
  approval?: { allIncrements?: boolean } | null;
  level?: string;
  /** The design text to bind, in place of `incrementDesignSource(rows)`. */
  source?: string;
}

/** Binds, confirms and approves a design in `session`; a `mark` appends one `increment` record and creates the folders and walkthrough it names. */
const seedDesignSession = async (
  f: ReturnType<typeof sessionFixture>,
  session: string,
  rows: readonly IncrementRow[],
  { approval = {}, level = "high", source }: DesignSessionOptions = {}
) => {
  fs.mkdirSync(f.root, { recursive: true });
  fs.writeFileSync(
    path.join(f.root, "increments.design.md"),
    source ?? incrementDesignSource(rows)
  );

  const append = async (record: {
    kind: string;
    key?: string;
    by: string;
    quote?: string;
    data: JsonObject;
  }) => await appendRecords(session, record, f.deps);

  await append({
    kind: "bind",
    key: "bind",
    by: "tool",
    data: { spec: "mission.spec.md", design: "increments.design.md" },
  });
  await append({
    kind: "level",
    key: "level",
    by: "orchestrator",
    data: { level },
  });

  const hashes = () =>
    currentHashes(f.root, latest(foldLedger(session), "bind"));

  await append({
    kind: "confirm",
    key: "confirm",
    by: "user",
    quote: "confirmed",
    data: { spec: defined(hashes().spec) },
  });

  const approve = async (flags: { allIncrements?: boolean } = {}) => {
    await append({
      kind: "approval",
      key: `approval:${foldLedger(session).lastSeq}`,
      by: "user",
      quote: "approved",
      data: {
        spec: defined(hashes().spec),
        design: defined(hashes().design),
        ...flags,
      },
    });
  };

  if (approval !== null) {
    await approve(approval);
  }

  const mark = async (
    id: string,
    phase: IncrementPhase,
    { folder = true }: { folder?: boolean } = {}
  ) => {
    if (folder) {
      fs.mkdirSync(path.join(f.root, incrementFolder(id)), { recursive: true });
    }

    if (phase === "completed" && folder) {
      fs.mkdirSync(path.join(f.root, "docs"), { recursive: true });
      fs.writeFileSync(path.join(f.root, walkthroughFile(id)), `${id} done\n`);
    }

    await append({
      kind: "increment",
      key: `increment:${id}:${phase}:1`,
      by: phase === "seeded" ? "tool" : "orchestrator",
      data: {
        phase,
        increment: id,
        sessionDir: incrementFolder(id),
        ...(phase === "completed" && {
          commit: GIT_COMMIT,
          walkthrough: walkthroughFile(id),
        }),
        ...(phase === "blocked" && { reason: "needs a user decision" }),
      },
    });
  };

  return { append, approve, mark };
};

/** A design session in its own repository with the marks applied in order. */
const designFixture = async (
  rows: readonly IncrementRow[],
  marks: readonly (readonly [string, IncrementPhase])[],
  options: DesignSessionOptions = {}
) => {
  const f = sessionFixture({ memory: true });
  f.artifact(
    "mission.spec.md",
    "# Mission\n\n> **Status:** draft\n\n## Requirements\n### REQ-1 — Works\n"
  );
  const design = await seedDesignSession(f, f.session, rows, options);

  for (const [id, phase] of marks) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- records append in the order the scenario states
    await design.mark(id, phase);
  }

  return { f, ...design };
};

const orchestratorFlags = (id: string) => [
  "--increment",
  id,
  "--parent-model-effort",
  "claude-sonnet, high",
];

// The template and the dispatch-rules sources are the only files the action reads, so a copy with a chosen config sets the diagnostics state.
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

  copyDispatchRulesSources(root, f.deps.skillRoot);

  if (config !== undefined) {
    fs.writeFileSync(path.join(root, "config.jsonc"), config);
  }

  return root;
};

/** Runs `brief orchestrator` with the given arguments and returns the exit code, the output and, on success, the stored value. */
const runOrchestratorBrief = async (
  f: Fixture,
  args: readonly string[],
  skillRoot = f.deps.skillRoot,
  hostOs?: NodeJS.Platform,
  host = "codex"
) => {
  f.lines.length = 0;

  const exit = await main(
    ["brief", "orchestrator", ...args, "--session", f.session, "--host", host],
    hostOs === undefined
      ? { ...f.deps, skillRoot }
      : { ...f.deps, skillRoot, hostOs }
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

const orchestratorBriefCheck = withFields({
  briefPath: text,
  bytes: numeric,
});

const orchestratorBriefs = (f: Fixture) =>
  path.join(f.session, ".state", "briefs");

/** The brief text of a render that must succeed. */
const renderedOrchestrator = async (
  f: Fixture,
  id: string,
  skillRoot = f.deps.skillRoot
) => {
  const run = await runOrchestratorBrief(f, orchestratorFlags(id), skillRoot);

  assert.equal(run.exit, 0, run.out.summary);

  return fs.readFileSync(defined(run.value).briefPath, "utf-8");
};

test("brief orchestrator derives every value from the design ledger, the bound design and the flags", async () => {
  const { f, append, mark } = await designFixture(SAFE_INCREMENTS, [
    ["I01", "seeded"],
    ["I01", "launched"],
    ["I01", "completed"],
    ["I02", "seeded"],
  ]);

  try {
    await append({
      kind: "note",
      key: "increment:I02:decision",
      by: "orchestrator",
      data: { text: "Keep the parser pure" },
    });
    await append({
      kind: "note",
      key: "increment:I03:decision",
      by: "orchestrator",
      data: { text: "Only the third increment" },
    });
    await mark("I03", "seeded");

    const brief = await renderedOrchestrator(f, "I02");
    const { repositoryRoot } = readManifest(f.session);
    const at = (relative: string) => path.join(repositoryRoot, relative);

    assert.ok(
      brief.includes(
        `- Repository and fixed controller paths: \`${repositoryRoot}\` (repository), \`${f.deps.skillRoot}\` (controller)`
      ),
      brief
    );
    assert.ok(
      brief.includes(
        `- Design session and artifact: \`${f.session}\` with \`${at("increments.design.md")}\``
      )
    );
    assert.ok(brief.includes(`- Governing spec: ${at("mission.spec.md")}`));
    assert.ok(
      brief.includes(
        `- Increment session and ID: \`${at(incrementFolder("I02"))}\` (increment \`I02\`)`
      )
    );
    assert.ok(brief.includes("- Inherited level: high\n"));
    assert.ok(
      brief.includes("- Parent model and effort: claude-sonnet, high\n")
    );
    assert.ok(
      brief.includes(
        `- Prior walkthroughs: \`${at(walkthroughFile("I01"))}\` (I01)\n`
      )
    );

    const facts = brief.slice(brief.indexOf("- Increment facts:\n"));

    for (const fact of [
      "- Summary: Step I02",
      "- Paths: src/i02.ts",
      "- Behaviour: I02 behaviour is implemented.",
      "- Scope: src/i02.ts",
      "- Parallel with: all",
      "- Conflicts with: none",
      "- Note: Keep the parser pure",
    ]) {
      assert.ok(facts.includes(`${fact}\n`), fact);
    }

    // Other increments' details and notes, and the increment records that share the note key prefix, stay out.
    assert.doesNotMatch(
      facts,
      /I03 behaviour|Only the third increment|I01 behaviour/u
    );
    assert.doesNotMatch(facts, /- Outcome:|- Observable behavior:/u);
    assert.doesNotMatch(brief, /\{\{\w+\}\}/u);
    assert.doesNotMatch(brief, /\]\(\.\.\//u);
  } finally {
    f.cleanup();
  }
});

/** `incrementDesignSource` with approach bullets that map REQs to increments, which its default design lacks. */
const requirementDesign = () =>
  incrementDesignSource(SAFE_INCREMENTS).replace(
    "REQ-1 strategy\nWhat.",
    "- REQ-3 → finish in `I02`\n- REQ-1 → stage in `I01`, `I02`"
  );

const designRevision = (f: Fixture) =>
  defined(currentHashes(f.root, latest(foldLedger(f.session), "bind")).design);

test("brief orchestrator names the design revision, the inherited requirements and the design context maps after the paths", async () => {
  const { f } = await designFixture(
    SAFE_INCREMENTS,
    [
      ["I01", "seeded"],
      ["I01", "completed"],
      ["I02", "seeded"],
    ],
    { source: requirementDesign() }
  );

  try {
    const revision = designRevision(f);
    const map = (name: string) => path.join(f.session, name);

    const brief1 = await renderedOrchestrator(f, "I02");
    assert.ok(
      brief1.includes(
        `- Paths: src/i02.ts\n- Design revision: ${revision}\n- Inherited requirements: REQ-1, REQ-3\n- Design context maps: none\n`
      )
    );

    // A map keyed by the bound design only, then by the spec as well; the spec map comes first.
    fs.writeFileSync(map("increments.design.context.md"), "design map");
    const brief2 = await renderedOrchestrator(f, "I02");
    assert.ok(
      brief2.includes(
        `- Design context maps: \`${map("increments.design.context.md")}\`\n`
      )
    );

    fs.writeFileSync(map("mission.spec.context.md"), "spec map");
    fs.writeFileSync(map("other.plan.context.md"), "unrelated map");
    const brief3 = await renderedOrchestrator(f, "I01");
    assert.ok(
      brief3.includes(
        `- Inherited requirements: REQ-1\n- Design context maps: \`${map("mission.spec.context.md")}\`, \`${map("increments.design.context.md")}\`\n`
      )
    );
  } finally {
    f.cleanup();
  }
});

test("brief orchestrator names the design revision of a design that needed no approval", async () => {
  const { f } = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]], {
    approval: null,
    level: "low",
  });

  try {
    skipLowApproval(f);

    const brief4 = await renderedOrchestrator(f, "I01");
    assert.ok(brief4.includes(`- Design revision: ${designRevision(f)}\n`));
  } finally {
    f.cleanup();
  }
});

test("brief orchestrator takes the parent model and effort from the host that inherits it and refuses the flag's absence elsewhere", async () => {
  const { f } = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]]);

  try {
    const read = async (args: readonly string[], host: string) => {
      const run = await runOrchestratorBrief(
        f,
        args,
        f.deps.skillRoot,
        undefined,
        host
      );

      return {
        run,
        brief:
          run.value === undefined
            ? ""
            : fs.readFileSync(run.value.briefPath, "utf-8"),
      };
    };

    const inherited = await read(["--increment", "I01"], "claude");
    assert.equal(inherited.run.exit, 0, inherited.run.out.summary);
    assert.ok(
      inherited.brief.includes("- Parent model and effort: inherited\n")
    );

    // A given value still wins on the host that inherits.
    const given = await read(orchestratorFlags("I01"), "claude");
    assert.ok(
      given.brief.includes("- Parent model and effort: claude-sonnet, high\n")
    );

    for (const host of ["agy", "codex", "copilot", "opencode"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each host renders against the one design session
      const { run } = await read(["--increment", "I01"], host);

      assert.equal(run.exit, 1, host);
      assert.equal(run.out.reason, "invalid-input", host);
      assert.ok(run.out.summary.includes("--parent-model-effort"), host);
    }
  } finally {
    f.cleanup();
  }
});

test("brief orchestrator states no prior walkthroughs when no increment is completed", async () => {
  const { f } = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]]);

  try {
    assert.match(
      await renderedOrchestrator(f, "I01"),
      /- Prior walkthroughs: none\n/u
    );
  } finally {
    f.cleanup();
  }
});

// The template text names the opt-in for every brief, so only the launch authority line decides.
const authority = async (f: Fixture) =>
  defined(
    /^- Launch authority: .*$/mu.exec(await renderedOrchestrator(f, "I01"))
  )[0];

test("brief orchestrator names the all-increments plan approval authority only for a current approval that holds the opt-in", async () => {
  const granted = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]], {
    approval: { allIncrements: true },
  });

  const withheld = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]]);

  const superseded = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]], {
    approval: { allIncrements: true },
  });

  try {
    // A later approval without the flag replaces the opt-in, though an older one granted it.
    await superseded.approve();

    assert.equal(
      await authority(granted.f),
      "- Launch authority: Level high: the parent appends your plan approval under the all-increments opt-in."
    );

    const returned = await Promise.all(
      [withheld, superseded].map(async ({ f }) => await authority(f))
    );

    assert.deepEqual(returned, [
      "- Launch authority: Level high: your plan returns to the user for approval.",
      "- Launch authority: Level high: your plan returns to the user for approval.",
    ]);
  } finally {
    granted.f.cleanup();
    withheld.f.cleanup();
    superseded.f.cleanup();
  }
});

test("brief orchestrator follows the plan-review config: zero targets at the level need no approval and tell the child to continue", async () => {
  const { f } = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]], {
    approval: null,
    level: "low",
  });

  try {
    skipLowApproval(f);

    assert.match(
      await authority(f),
      /^- Launch authority: Level low: plan approval is not required, so after a clean plan checkpoint .* continue without waiting\.$/u
    );
  } finally {
    f.cleanup();
  }
});

test("brief orchestrator keeps the approval pause at a level the zero target does not cover", async () => {
  const { f } = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]], {
    level: "medium",
  });

  try {
    skipLowApproval(f);

    assert.equal(
      await authority(f),
      "- Launch authority: Level medium: your plan returns to the user for approval."
    );
  } finally {
    f.cleanup();
  }
});

test("brief orchestrator takes the next number on each render", async () => {
  const { f } = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]]);

  try {
    const first = await runOrchestratorBrief(f, orchestratorFlags("I01"));
    const second = await runOrchestratorBrief(f, orchestratorFlags("I01"));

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

test("brief orchestrator refuses an unusable request and writes no brief", async () => {
  const noApproval = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]], {
    approval: null,
  });

  const editedDesign = await designFixture(SAFE_INCREMENTS, [
    ["I01", "seeded"],
  ]);

  const unseeded = await designFixture(SAFE_INCREMENTS, []);

  const lostWalkthrough = await designFixture(SAFE_INCREMENTS, [
    ["I01", "seeded"],
    ["I01", "completed"],
    ["I02", "seeded"],
  ]);

  try {
    // An approval of an earlier design hash is no current approval.
    const designFile = path.join(editedDesign.f.root, "increments.design.md");

    fs.writeFileSync(
      designFile,
      fs
        .readFileSync(designFile, "utf-8")
        .replace("Run everything.", "Run all twice.")
    );
    fs.rmSync(path.join(lostWalkthrough.f.root, walkthroughFile("I01")));

    const cases: [string, Fixture, string[], string, string][] = [
      [
        "no design approval",
        noApproval.f,
        orchestratorFlags("I01"),
        "design-approval-pending",
        "",
      ],
      [
        "an edited design",
        editedDesign.f,
        orchestratorFlags("I01"),
        "design-approval-pending",
        "",
      ],
      [
        "an increment without a seeded record",
        unseeded.f,
        orchestratorFlags("I01"),
        "increment-not-seeded",
        "I01",
      ],
      [
        "an unknown increment",
        unseeded.f,
        orchestratorFlags("I09"),
        "invalid-input",
        "I09",
      ],
      [
        "an unreadable prior walkthrough",
        lostWalkthrough.f,
        orchestratorFlags("I02"),
        "invalid-input",
        path.normalize(walkthroughFile("I01")),
      ],
      [
        "a values file",
        unseeded.f,
        ["values.json", ...orchestratorFlags("I01")],
        "invalid-input",
        "",
      ],
      [
        "stdin values",
        unseeded.f,
        ["-", ...orchestratorFlags("I01")],
        "invalid-input",
        "",
      ],
      [
        "inline JSON",
        unseeded.f,
        ["--json", "{}", ...orchestratorFlags("I01")],
        "invalid-input",
        "",
      ],
      [
        "a missing increment flag",
        unseeded.f,
        ["--parent-model-effort", "high"],
        "invalid-input",
        "increment",
      ],
      [
        "a missing parent model effort",
        unseeded.f,
        ["--increment", "I01"],
        "invalid-input",
        "parent-model-effort",
      ],
    ];

    for (const [label, f, args, reason, mention] of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each case runs against its own fixture session
      const run = await runOrchestratorBrief(f, args);

      assert.equal(run.exit, 1, label);
      assert.equal(run.out.reason, reason, label);
      assert.ok(
        run.out.summary.includes(mention),
        `${label}: ${run.out.summary}`
      );
      assert.equal(fs.existsSync(orchestratorBriefs(f)), false, label);
    }
  } finally {
    for (const { f } of [noApproval, editedDesign, unseeded, lostWalkthrough]) {
      f.cleanup();
    }
  }
});

// The ledger order below differs from the graph order, so a refusal that lists ids in ledger order fails.
const UNSAFE_INCREMENTS: readonly IncrementRow[] = [
  ["I01", "none", "all", "none"],
  ["I02", "none", "I01, I04, I05", "I03"],
  ["I03", "none", "I01, I05", "I02, I04"],
  ["I04", "none", "I01, I02, I05", "I03"],
  ["I05", "none", "all", "none"],
];

test("brief orchestrator refuses increment-unsafe beside exactly the incompatible active increments in graph order", async () => {
  const active: readonly (readonly [string, IncrementPhase])[] = [
    ["I05", "launched"],
    ["I04", "seeded"],
    ["I02", "launched"],
    ["I03", "seeded"],
  ];

  const clash = await designFixture(UNSAFE_INCREMENTS, active);

  // The same design renders once the two increments that name I03 have completed.
  const settled = await designFixture(UNSAFE_INCREMENTS, [
    ["I05", "launched"],
    ["I04", "seeded"],
    ["I04", "completed"],
    ["I02", "launched"],
    ["I02", "completed"],
    ["I03", "seeded"],
  ]);

  try {
    const refused = await runOrchestratorBrief(
      clash.f,
      orchestratorFlags("I03")
    );

    assert.equal(refused.exit, 1, refused.out.summary);
    assert.equal(refused.out.reason, "increment-unsafe");
    // The target leads the message; I05 is active and unnamed, so it stays out.
    assert.deepEqual(refused.out.summary.match(/I\d{2,}/gu), [
      "I03",
      "I02",
      "I04",
    ]);
    assert.match(
      refused.out.summary,
      /^I03 is unsafe beside I02, I04; rerun status show --resume after they complete or block$/u
    );
    assert.equal("blockedBy" in refused.out, false);
    assert.equal(fs.existsSync(orchestratorBriefs(clash.f)), false);

    const rendered = await runOrchestratorBrief(
      settled.f,
      orchestratorFlags("I03")
    );

    assert.equal(rendered.exit, 0, rendered.out.summary);
    assert.ok(fs.existsSync(defined(rendered.value).briefPath));
  } finally {
    clash.f.cleanup();
    settled.f.cleanup();
  }
});

test("brief orchestrator refuses a retried blocked increment beside an incompatible launched one", async () => {
  const blocked: readonly (readonly [string, IncrementPhase])[] = [
    ["I03", "seeded"],
    ["I03", "launched"],
    ["I03", "blocked"],
    ["I02", "launched"],
  ];

  const { f, mark } = await designFixture(UNSAFE_INCREMENTS, blocked);

  try {
    const refused = await runOrchestratorBrief(f, orchestratorFlags("I03"));

    assert.equal(refused.out.reason, "increment-unsafe", refused.out.summary);
    assert.match(
      refused.out.summary,
      /^I03 is unsafe beside I02; rerun status show --resume after they complete or block$/u
    );
    assert.equal(fs.existsSync(orchestratorBriefs(f)), false);

    // The blocked increment keeps its seeded record, so it retries once the clash completes.
    await mark("I02", "completed");
    assert.match(await renderedOrchestrator(f, "I03"), /- Increment facts:\n/u);
  } finally {
    f.cleanup();
  }
});

test("brief orchestrator renders beside a blocked incompatible increment", async () => {
  // I02 names I03 unsafe but waits blocked on a user decision, so it holds nothing back.
  const { f } = await designFixture(UNSAFE_INCREMENTS, [
    ["I02", "seeded"],
    ["I02", "launched"],
    ["I02", "blocked"],
    ["I03", "seeded"],
  ]);

  try {
    assert.match(await renderedOrchestrator(f, "I03"), /- Increment facts:\n/u);
  } finally {
    f.cleanup();
  }
});

test("brief orchestrator embeds the diagnostics and Windows sections by config and injected OS", async () => {
  const { f } = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]]);

  try {
    const disabled = orchestratorSkillRoot(f, "skill-disabled");

    const enabled = orchestratorSkillRoot(
      f,
      "skill-enabled",
      JSON.stringify({
        reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
        diagnostics: true,
      })
    );

    const read = async (skillRoot: string, hostOs: NodeJS.Platform) => {
      const run = await runOrchestratorBrief(
        f,
        orchestratorFlags("I01"),
        skillRoot,
        hostOs
      );

      assert.equal(run.exit, 0, run.out.summary);

      return fs.readFileSync(defined(run.value).briefPath, "utf-8");
    };

    const off = await read(disabled, "linux");
    const on = await read(enabled, "win32");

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
  const { f } = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]]);

  try {
    const root = orchestratorSkillRoot(f, "skill-no-host");
    fs.rmSync(path.join(root, "references", "hosts", "codex.md"));

    const run = await runOrchestratorBrief(f, orchestratorFlags("I01"), root);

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

test("brief value refusals name the accepted form", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const verifierBase = {
      checkoutPath: "checkout",
      base: "base",
      specPath: f.artifact("spec.md", specWithCriteria(1)),
      cycle: "1",
    };

    const constraints = await runVerifierValues(f, {
      ...verifierBase,
      constraints: ["one", "two"],
    });

    assert.equal(constraints.exit, 1);
    assert.match(constraints.out.summary, /^Malformed value constraints/u);
    assert.match(constraints.out.summary, /constraints is one string/u);

    // The removed `focus` value, a JSON null and a blank flag each refuse as invalid input before any write.
    const removed = await runVerifierValues(f, {
      ...verifierBase,
      focus: "Check it.",
    });

    assert.equal(removed.exit, 1);
    assert.equal(removed.out.reason, "invalid-input");
    assert.match(removed.out.summary, /^Unknown value focus/u);

    const nulled = await runVerifierValues(f, null);
    assert.equal(nulled.exit, 1);
    assert.equal(nulled.out.reason, "invalid-input");

    const blank = await runVerifierValues(f, undefined, ["--constraints", " "]);
    assert.equal(blank.exit, 1);
    assert.equal(blank.out.reason, "invalid-input");
    assertNothingWritten(f);
  } finally {
    f.cleanup();
  }
});

/** The CLI path that a brief's `node <cli> lint run` command names, with any double quotes dropped. */
const lintCliOf = (brief: string) =>
  defined(/`node "?(?<cli>[^"\s]+)"? lint run /u.exec(brief)?.groups?.["cli"]);

test("verifier and explorer briefs name the same forward-slash CLI path for lint", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const spec = f.artifact("spec.md", specWithCriteria(1));
    const run = await runVerifierBrief(f, { specPath: spec });
    assert.equal(run.exit, 0, run.out.summary);

    const valuesPath = path.join(f.session, "explorer-values.json");

    fs.writeFileSync(
      valuesPath,
      JSON.stringify({
        objective: "Map.",
        questions: "Which callers cover it?",
        outputPath: "out.md",
      })
    );

    f.lines.length = 0;

    assert.equal(
      await main(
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
      ),
      0,
      JSON.stringify(f.lines)
    );

    const explorer = readJson(
      defined(f.output().path),
      withFields({ briefPath: text })
    );

    const cli = lintCliOf(briefText(defined(run.value).briefPath));

    assert.equal(cli, lintCliOf(briefText(explorer.briefPath)));
    assert.ok(cli.endsWith("/scripts/dispatch.ts"), cli);
    assert.equal(cli.includes("\\"), false, cli);
  } finally {
    f.cleanup();
  }
});

test("brief verifier embeds the Windows shell block by injected OS", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const spec = f.artifact("spec.md", specWithCriteria(1));

    const read = async (hostOs: NodeJS.Platform, cycle: string) => {
      f.deps.hostOs = hostOs;
      const run = await runVerifierBrief(f, { specPath: spec, cycle });
      assert.equal(run.exit, 0, run.out.summary);

      return briefText(defined(run.value).briefPath);
    };

    const windows = await read("win32", "1");
    const linux = await read("linux", "2");

    assert.match(windows, /\$OutputEncoding = \[Text\.Encoding\]::UTF8/u);
    assert.doesNotMatch(linux, /OutputEncoding/u);
    assert.doesNotMatch(windows, /\{\{|retro\.json/u);
    assert.doesNotMatch(linux, /\{\{/u);
  } finally {
    f.cleanup();
  }
});

// SECTION: verifier values from records and assignment scaffold

const BOUND_SPEC = "bound.spec.md";
const INTEGRATION_PATH = ".state/worktrees/integration";
const INTEGRATION_BASE = "c".repeat(40);

/** Binds `BOUND_SPEC` (three REQs unless given) and opens an integration, so each omitted verifier value has a record. */
const openVerifyIntegration = async (
  f: Fixture,
  spec = specWithCriteria(3)
) => {
  f.artifact(BOUND_SPEC, spec);
  f.artifact("work.plan.md", PLAN);
  fs.mkdirSync(path.join(f.session, INTEGRATION_PATH), { recursive: true });

  await appendRecords(
    f.session,
    {
      kind: "bind",
      by: "orchestrator",
      key: "bind-verify",
      data: { spec: BOUND_SPEC, plan: "work.plan.md" },
    },
    f.deps
  );

  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      data: {
        phase: "opened",
        path: INTEGRATION_PATH,
        branch: "dispatch/test/integration",
        base: INTEGRATION_BASE,
        dest: { path: f.root, branch: "main" },
      },
    },
    f.deps
  );
};

/** Runs `brief verifier` with only the values given, so every other value must come from a record. */
const runDefaultedVerifier = async (
  f: Fixture,
  values: JsonObject = {},
  flags: readonly string[] = []
) => await runVerifierValues(f, values, flags);

// The bound plan of `openVerifyIntegration` holds three commands and the session holds no evidence for them.
const NO_CREDIT =
  "no plan check earned credit for 3 command(s): no passing check evidence is recorded (missing); run `check run`";

const assertNothingWrittenOrRecorded = (f: Fixture, records = 0) => {
  assertNothingWritten(f);
  assert.equal(foldLedger(f.session).records.length, records);
};

test("verifier values: an omitted value comes from the open integration and the bind record, and a given value wins", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f);

    const checkout = slash(
      fs.realpathSync(path.join(f.session, INTEGRATION_PATH))
    );

    const defaulted = await runDefaultedVerifier(f);
    assert.equal(defaulted.exit, 0, defaulted.out.summary);
    assert.deepEqual(defined(defaulted.value).warnings, [NO_CREDIT]);

    const brief = fs.readFileSync(defined(defaulted.value).briefPath, "utf-8");
    assert.ok(brief.includes(checkout), brief);
    assert.ok(brief.includes(INTEGRATION_BASE), brief);
    assert.ok(brief.includes(BOUND_SPEC), brief);
    assert.ok(brief.includes(slash(path.join(f.session, "verification", "1"))));
    assert.equal(briefRecords(f).at(-1)?.data["cycle"], 1);

    const given = await runDefaultedVerifier(f, {
      base: "d".repeat(40),
      cycle: "4",
    });

    const givenBrief = fs.readFileSync(defined(given.value).briefPath, "utf-8");
    assert.ok(givenBrief.includes("d".repeat(40)));
    assert.equal(givenBrief.includes(INTEGRATION_BASE), false);
    assert.equal(briefRecords(f).at(-1)?.data["cycle"], 4);
  } finally {
    f.cleanup();
  }
});

test("verifier values: a call with no input renders on the session defaults and states no constraints", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f);

    const bare = await runVerifierValues(f, undefined);
    assert.equal(bare.exit, 0, bare.out.summary);

    const brief = fs.readFileSync(defined(bare.value).briefPath, "utf-8");
    assert.ok(brief.includes(BOUND_SPEC), brief);
    assert.doesNotMatch(brief, /Constraints:/u);
    assert.equal(briefRecords(f).at(-1)?.data["cycle"], 1);
  } finally {
    f.cleanup();
  }
});

test("verifier values: the default cycle follows the latest recorded cycle and an open re-check keeps it", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f);

    const cycleOf = async () => {
      const run = await runDefaultedVerifier(f);
      assert.equal(run.exit, 0, run.out.summary);
      assert.deepEqual(defined(run.value).warnings, [NO_CREDIT]);

      return briefRecords(f).at(-1)?.data["cycle"];
    };

    assert.equal(await cycleOf(), 1);

    fs.mkdirSync(path.join(f.session, "verification"), { recursive: true });
    fs.writeFileSync(path.join(f.session, "verification", "report.txt"), "r");

    await seedVerification(f, 2, {
      outcome: "partial",
      open: ["2:V1"],
      report: "verification/report.txt",
    });

    assert.equal(await cycleOf(), 3);

    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "orchestrator",
        key: "recheck:2",
        data: {
          phase: "verification-recheck",
          cycle: 2,
          head: "a".repeat(40),
          reason: "late fix",
        },
      },
      f.deps
    );

    assert.equal(await cycleOf(), 2);
  } finally {
    f.cleanup();
  }
});

test("verifier flags render the same brief as the JSON values, and flags beside a JSON input refuse before any write", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f);

    const constraints = "Re-check the proof. No test edits.";
    const viaJson = await runVerifierValues(f, { constraints });

    const viaFlags = await runVerifierValues(f, undefined, [
      "--constraints",
      constraints,
    ]);

    assert.equal(viaFlags.exit, 0, viaFlags.out.summary);

    assert.equal(
      fs.readFileSync(defined(viaFlags.value).briefPath, "utf-8"),
      fs.readFileSync(defined(viaJson.value).briefPath, "utf-8")
    );

    const all = await runVerifierValues(f, undefined, [
      "--constraints",
      constraints,
      "--cycle",
      "4",
      "--base",
      "d".repeat(40),
    ]);

    assert.equal(all.exit, 0, all.out.summary);
    assert.equal(briefRecords(f).at(-1)?.data["cycle"], 4);
    assert.ok(
      fs
        .readFileSync(defined(all.value).briefPath, "utf-8")
        .includes("d".repeat(40))
    );
  } finally {
    f.cleanup();
  }

  const refusing = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(refusing);

    const both = await runVerifierValues(refusing, { constraints: "f" }, [
      "--constraints",
      "f",
    ]);

    assert.equal(both.exit, 1);
    assert.match(both.out.summary, /accepts only one input form/u);

    const removed = await runVerifierValues(refusing, undefined, [
      "--focus",
      "f",
    ]);

    assert.equal(removed.exit, 1);
    assert.equal(removed.out.reason, "usage");
    assertNothingWrittenOrRecorded(refusing, 2);
  } finally {
    refusing.cleanup();
  }
});

test("verifier values: a value with neither a given value nor a record refuses before any write", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const base = { checkoutPath: "checkout", base: "base", cycle: "1" };

    // No bind record: only the spec lacks a default.
    const noSpec = await runDefaultedVerifier(f, base);
    assert.equal(noSpec.exit, 1);
    assert.equal(noSpec.out.reason, "invalid-input");
    assert.match(noSpec.out.summary, /^Missing value specPath/u);
    assertNothingWrittenOrRecorded(f);

    // A bind record alone gives the spec but no checkout, base or cycle.
    f.artifact(BOUND_SPEC, specWithCriteria(3));
    f.artifact("work.plan.md", "# Plan");

    await appendRecords(
      f.session,
      {
        kind: "bind",
        by: "orchestrator",
        key: "bind-only",
        data: { spec: BOUND_SPEC, plan: "work.plan.md" },
      },
      f.deps
    );

    for (const missing of ["checkoutPath", "base", "cycle"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const run = await runDefaultedVerifier(f, {
        ...base,
        specPath: BOUND_SPEC,
        [missing]: undefined,
      });

      assert.equal(run.exit, 1, missing);
      assert.equal(run.out.reason, "invalid-input", missing);
      assert.ok(run.out.summary.includes(`Missing value ${missing}`), missing);
      assertNothingWrittenOrRecorded(f, 1);
    }
  } finally {
    f.cleanup();
  }
});
