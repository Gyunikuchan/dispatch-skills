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
  writeManifestBody,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import type { SeedRow } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { briefQuality } from "../../../skills/dispatch/scripts/toolkit/brief-shared.ts";
import {
  specScope,
  WHOLE_SPEC_MAX_BYTES,
} from "../../../skills/dispatch/scripts/toolkit/brief.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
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
import { loadAssignment } from "../../../skills/dispatch/scripts/toolkit/verification-record.ts";
import {
  anything,
  defined,
  flag,
  listOf,
  narrow,
  nullable,
  numeric,
  optional,
  parseJson,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { treeSnapshot } from "../../helpers/review-fixture.ts";
import {
  copyDispatchRulesSources,
  leaseNames,
  sessionFixture,
  skipLowApproval,
  writePhasesConfig,
} from "./helpers/session.ts";

const PLAN = `# Scoped work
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
<details>
<summary>Worker spec & file changes</summary>

- Constraints: Preserve the first invariant.
#### [NEW] src/first.ts
- Purpose: First implementation detail.
</details>
### T2 — Second
#### [NEW] src/second.ts
- Purpose: Private second detail.
## Key Decisions & Assumptions
Private open question.
## Out of Scope
Private out-of-scope detail.
## Success Criteria
- [SC1] First works
- [SC2] Second works
<details>
<summary>Verification fields (2)</summary>

- [SC1]
  - Changes: src/first.ts
  - Tests: src/first.ts
  - Check: \`node first-check\`
  - Evidence: check
- [SC2]
  - Changes: src/second.ts
  - Check: \`node second-check\`
  - Evidence: check

</details>
## Agent Details
<details>
<summary>Worker constraints, automated tests & design traceability</summary>

### Constraints
Shared constraint detail.
### Automated Tests & Seams
- \`node first-check\`
- \`node second-check\`
- \`node contract-check\`

</details>
`;

/** Rendered brief paths use `/` on every platform. */
const slash = (value: string) => value.split(path.sep).join("/");

const sharedFixture = sessionFixture({ memory: true });
const bindings = new Map<boolean, SeedRow[]>();
const cachedHashes = new Map<boolean, ReturnType<typeof currentHashes>>();
const designPath = path.join(sharedFixture.root, "strategy.design.md");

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
        "src/first.ts",
        "node contract-check",
      ]) {
        assert.ok(brief.includes(text), text);
      }

      for (const forbidden of [
        "poison-check",
        "### T2",
        "Private second detail",
        "node second-check",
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
        "- [SC1] First works\n",
        "- [SC1] First works\n  - Satisfies: REQ-10, REQ-2\n"
      )
      .replace(
        "- [SC2] Second works\n",
        "- [SC2] Second works\n  - Satisfies: REQ-7\n"
      )
      .replace(
        "- Purpose: Private second detail.",
        "- Purpose: Private second detail of DEC-9."
      );

    const f = await fixture(false, cited);
    const specFile = path.join(f.root, "mission.spec.md");
    const small = fs.readFileSync(specFile, "utf-8");

    try {
      await f.approve();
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
        `${small}${"x".repeat(WHOLE_SPEC_MAX_BYTES)}\n`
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
        "- [SC2] Second works\n<details>",
        "- [SC2] Second works\n- [SC3] Third works\n- [SC4] Fourth works\n<details>"
      )
      .replace(
        "\n</details>\n## Agent Details",
        "- [SC3]\n  - Changes: src/third.ts\n  - Check: `node third-check`\n  - Evidence: check\n- [SC4]\n  - Changes: src/fourth.ts\n  - Check: `node fourth-check`\n  - Evidence: check\n\n</details>\n## Agent Details"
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

test("writer brief keeps the task behaviour and criterion fields of collapsed plan sections", async () => {
  // Collapsed plan sections still contribute task behaviour and criterion fields.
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
      "  - Changes: src/first.ts",
      "  - Tests: src/first.ts",
      "  - Check: `node first-check`",
      "  - Evidence: check",
    ]) {
      assert.ok(collapsedBrief.includes(text), text);
    }

    assert.equal(collapsedBrief.split(behaviour).length - 1, 1);
  } finally {
    g.cleanup();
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

  test("explorer brief renders the limit, split threshold and utility launch values", async () => {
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

      assert.match(brief, /150,000/u);
      assert.match(
        brief,
        /launch: model cheap-a, effort medium, else cheap-b/u
      );
      // The split threshold derives from the 150,000-token limit.
      assert.match(brief, /112,500 tokens/u);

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

      assert.match(splitResearchBrief, /112,500 tokens/u);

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
      assert.match(brief, /150,000/u);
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

// The lead sentence carries the interpolated lint command, map path and session path.
const LEAD_SENTENCE = /`node [^`]+ lint run [^`\s]+ --session [^`]+`/u;

// Text only a non-solo render holds: the split rule, nested explorers, consolidation, partial maps, the lead and the launch rules.
const NESTING_TEXT = [
  /Split threshold/u,
  /nested explorer/iu,
  /Consolidate the partial maps|consolidates the nested replies|consolidated map/u,
  /Launch each subagent as its `launchAs`/u,
  /\blead\b/u,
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
      // NOTE: gate: context.ts warns above the map budget and fails above twice the default.
      assert.match(brief, /warns above it and fails above 32,768/u);
      assert.match(brief, /lint run "[^"]+" --session "[^"]+"/u);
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
          /Token limit for this host: .+ Finish the topic whole/u,
          name
        );
        assert.match(solo.brief, /launch no subagent/u, name);
        assert.ok(solo.brief.length < full.brief.length, name);
      }

      const map = await renderExplorer(f, "explorer-solo-map-lint", mapValues, [
        "--solo",
      ]);

      assert.match(map.brief, LEAD_SENTENCE);
      assert.match(map.brief, /Append `\(uncommitted\)` to each entry/u);
      assert.match(map.brief, /Reply only with its path, lint status/u);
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

    assert.equal(writerLaunch, "launch: model agy-writer, no effort set");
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
        specPath: f.artifact("spec.md", assignmentSpec(1)),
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
        '{"removed": [], "deleted": 0, "merged": 0}',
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

const classify = async (
  f: Fixture,
  values: string[] = [
    "--base",
    RECORDED_BASE,
    "--integration-path",
    fs.realpathSync(path.join(f.session, ".state/worktrees/integration")),
  ]
) => {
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

  test("brief test-cleanup renders the brief for a code diff that also touches a test path", async () => {
    const f = await openedWith(["src/file.ts", "src/file.test.ts"]);

    try {
      const done = await classify(f);
      const value = defined(done.value);

      assert.equal(done.exit, 0, JSON.stringify(done));
      assert.equal(value.skipped, false);
      assert.equal(value.reason, undefined);
      assert.ok(fs.existsSync(defined(value.briefPath)));
      assert.equal(skipNotes(f).length, 0);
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
  briefPath: optional(text),
  warnings: optional(listOf(text)),
  reports: optional(listOf(text)),
  lane: optional(
    nullable(
      withFields({
        id: text,
        kind: text,
        paths: listOf(text),
        attempt: numeric,
        reportPath: text,
      })
    )
  ),
});

const nulSeparated = (paths: string[]) =>
  paths.map((file) => `${file}\0`).join("");

/** The lane the next call launches. */
const nextLane = async (f: Fixture) => {
  const step = await laneStep(f);

  return defined(step.lane);
};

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

const laneStep = async (f: Fixture) => {
  const done = await classify(f);

  assert.equal(done.exit, 0, JSON.stringify(done));

  return {
    ...readJson(defined(done.output.path), isLaneStep),
    summary: done.output.summary,
  };
};

const finishLane = (reportPath: string, removed: string[] = []) => {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });

  fs.writeFileSync(
    reportPath,
    `Status: DONE\n\nCleaned.\n\n\`\`\`json\n${JSON.stringify({ removed, deleted: 1, merged: 0 })}\n\`\`\`\n`
  );
};

describe("brief test-cleanup lanes", () => {
  test("brief test-cleanup keeps one worker for two test files at or below the line threshold", async () => {
    const f = await openedWithNumstat({
      "tests/a.test.ts": 500,
      "tests/b.test.ts": 300,
    });

    try {
      const step = await laneStep(f);

      assert.equal(step.lane, undefined);
      assert.ok(fs.existsSync(defined(step.briefPath)));
      assert.ok(!fs.existsSync(path.join(f.session, ".state/cleanup")));
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup runs file-disjoint lanes in order, relaunches an unfinished lane once with a fresh report path, caps it at 2 attempts and ends with the report list", async () => {
    const f = await openedWithNumstat({
      "tests/a.test.ts": 700,
      "tests/b.test.ts": 500,
    });

    try {
      const first = await nextLane(f);

      assert.deepEqual(
        [first.id, first.kind, first.paths, first.attempt],
        ["L1", "diff", ["tests/a.test.ts"], 1]
      );

      assert.match(
        first.reportPath,
        /\.state[\\/]cleanup[\\/]L1-1\.report\.md$/u
      );

      // L1 has no report, so the next call relaunches it as attempt 2; its brief names the fresh path and only the lane's files.
      const retried = await laneStep(f);
      const laneBrief = fs.readFileSync(defined(retried.briefPath), "utf-8");

      assert.match(laneBrief, /\.state[\\/]cleanup[\\/]L1-2\.report\.md/u);
      assert.match(laneBrief, /tests\/a\.test\.ts/u);
      assert.doesNotMatch(laneBrief, /tests\/b\.test\.ts/u);

      // L1 has no report after attempt 2, so it closes as a concern and the same call launches L2.
      const second = await laneStep(f);

      assert.deepEqual(
        [
          defined(second.lane).id,
          defined(second.lane).paths,
          defined(second.lane).attempt,
        ],
        ["L2", ["tests/b.test.ts"], 3]
      );

      const capped = /^L1: capped after 2 attempts: report .* is unreadable$/mu;

      assert.match(defined(second.warnings).join("\n"), capped);

      finishLane(defined(second.lane).reportPath);

      const sweep = await laneStep(f);
      const swept = defined(sweep.lane);

      assert.deepEqual(
        [swept.id, swept.kind, swept.paths, swept.attempt],
        ["sweep", "sweep", [], 4]
      );

      const sweepBrief = fs.readFileSync(defined(sweep.briefPath), "utf-8");

      assert.match(sweepBrief, /L1-2\.report\.md/u);
      assert.match(sweepBrief, /L2-3\.report\.md/u);

      finishLane(swept.reportPath, ["SC1"]);

      const done = await laneStep(f);

      assert.equal(done.lane, null);
      assert.equal(done.briefPath, undefined);

      assert.deepEqual(done.reports, [
        ".state/cleanup/L1-2.report.md",
        ".state/cleanup/L2-3.report.md",
        ".state/cleanup/sweep-4.report.md",
      ]);
      assert.match(defined(done.warnings).join("\n"), capped);

      assert.match(done.summary, /worktree commit --test-cleanup-json/u);
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup discards a lane state bound to another HEAD and plans again", async () => {
    const f = await openedWithNumstat({
      "tests/a.test.ts": 700,
      "tests/b.test.ts": 500,
    });

    try {
      await laneStep(f);

      const manifest = path.join(f.session, ".state/cleanup/manifest.json");
      const stored = fs.readFileSync(manifest, "utf-8");

      fs.writeFileSync(
        manifest,
        stored.replace(INTEGRATION_HEAD, "c".repeat(40))
      );

      const again = await nextLane(f);

      assert.deepEqual([again.id, again.attempt], ["L1", 1]);
    } finally {
      f.cleanup();
    }
  });

  test("brief test-cleanup leaves no lane state when the config refuses the launch", async () => {
    const f = await openedWithNumstat({
      "tests/a.test.ts": 700,
      "tests/b.test.ts": 500,
    });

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
    const verifierValuesPath = path.join(f.session, "verifier-opencode.json");
    fs.writeFileSync(
      verifierValuesPath,
      JSON.stringify({
        checkoutPath: "integration",
        base: "a".repeat(40),
        specPath: f.artifact("verifier.spec.md", assignmentSpec(1)),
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
          specPath: f.artifact("spec.md", assignmentSpec(1)),
          cycle: "1",
          focus: "Cycle 1. Re-check the proof. No test edits.",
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
      assert.match(out.summary, /; 1 warning/u, label);

      const value = readJson(
        defined(out.path),
        withFields({
          warnings: listOf(text),
          model: optional(nullable(anything)),
        })
      );

      assert.equal(value.warnings.length, 1, label);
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
      assert.doesNotMatch(out.summary, /warning/u, label);
    }
  } finally {
    f.deps.skillRoot = skillRoot;
    f.deps.orchestrator = orchestrator;
    f.cleanup();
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
  } finally {
    g.cleanup();
  }
});

test("verifier brief launch works without a bound plan and refuses blanks; the brief names the focus and artifact directory", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const values = {
      checkoutPath: "checkout",
      base: "base",
      specPath: f.artifact("spec.md", assignmentSpec(1)),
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
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      brief.includes(slash(value.evidenceDir))
    );
    assert.ok(
      brief.includes(slash(path.join(f.session, "verification", "2"))),
      "the cycle directory is named"
    );

    // NOTE: gate: an approval request the verifier cannot grant itself must return as NEEDS_APPROVAL; the focus interpolates verbatim.
    for (const phrase of ["NEEDS_APPROVAL", values.focus]) {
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

test("verifier brief names the claims file and the check-evidence directory and drops the maintainability bullet", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const file = path.join(f.session, "values.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        checkoutPath: "checkout",
        base: "base",
        specPath: f.artifact("spec.md", assignmentSpec(1)),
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

    assert.ok(brief.includes("cite their evidence in `.state/evidence`"));

    assert.ok(
      brief.includes(
        `${slash(path.join(f.session, "verification", "3"))}/claims.json`
      )
    );

    assert.match(brief, /`claimsPath`/u);

    const quality = defined(
      defined(brief.split("## Quality")[1]).split("## Report")[0]
    );

    assert.doesNotMatch(quality, /\*\*maintainability\*\*/u);
    assert.match(quality, /\*\*correctness\*\*/u);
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

const ASSIGNMENT_FILE = "verification/1/assignment.json";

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
  assignmentPath: optional(text),
  scaffolded: optional(flag),
  warnings: optional(listOf(text)),
});

/** Runs `brief verifier` on the given values and flags and returns the exit code and the one output line. */
const runVerifierCommand = async (
  f: Fixture,
  payload: unknown,
  flags: readonly string[] = []
) => {
  // The shipped skill root holds no config in CI, so a render there warns about it; these cases render on a configured copy.
  if (f.deps.skillRoot === path.resolve("skills/dispatch")) {
    f.deps.skillRoot = workerSkill(f, "configured-skill", VALID_WORKER_CONFIG);
  }

  const values = path.join(f.session, "values.json");

  fs.writeFileSync(values, JSON.stringify(payload));
  f.lines.length = 0;

  const exit = await main(
    [
      "brief",
      "verifier",
      values,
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

/** The verifier values a case overrides; `testEdits` stays `unknown` so a case can pass a non-boolean. */
interface VerifierExtra {
  assignmentPath?: string;
  base?: string;
  checkoutPath?: string;
  cycle?: string;
  focus?: string;
  specPath?: string;
  testEdits?: unknown;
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
      // A scaffold or an assignment is checked against a readable spec, so a call gets a one-REQ spec unless it names its own.
      specPath: f.artifact("default.spec.md", assignmentSpec(1)),
      cycle: "1",
      focus: "Cycle 1. Re-check the proof. No test edits.",
      ...extra,
    },
    flags
  );

const assertNothingWritten = (f: Fixture) => {
  assert.equal(fs.existsSync(path.join(f.session, "verification")), false);

  assert.equal(fs.existsSync(path.join(f.session, ".state", "briefs")), false);
};

test("assignment path refuses any path other than the cycle's own file before any write", async () => {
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
          // NOTE: parity: brief-verifier.ts emits this refusal summary and toolkit.md documents it.
          `assignmentPath must be verification/1/assignment.json for cycle 1: ${assignmentPath}`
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

test("assignment path renders its real path and no warnings for a valid assignment, and an omitted path reuses the cycle's file", async () => {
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

    assert.ok(
      fs
        .readFileSync(defined(bare.value).briefPath, "utf-8")
        .includes(`\`${slash(fs.realpathSync(file))}\``)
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

test("assignment path refuses an unreadable spec and a spec without a REQ list before any brief or record", async () => {
  const f = sessionFixture({ memory: true });

  try {
    putAssignment(f, {
      claims: [{ id: "A1", req: "REQ-1", claim: "first works" }],
    });

    const noList = f.artifact("plain.spec.md", "# Plain\nno requirements\n");

    for (const specPath of ["missing.spec.md", noList]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { exit, out } = await runVerifierBrief(f, {
        assignmentPath: ASSIGNMENT_FILE,
        specPath,
      });

      assert.equal(exit, 1, specPath);
      assert.equal(out.reason, "invalid-input", specPath);

      assert.ok(
        out.summary.includes(
          `specPath ${specPath} cannot be read or has blocking defects`
        ),
        out.summary
      );
      assert.equal(
        fs.existsSync(path.join(f.session, ".state", "briefs")),
        false
      );
      assert.equal(briefRecords(f).length, 0);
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

test("verifier brief keeps the assignment read-only and seeds one row per assigned claim", async () => {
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

    // NOTE: gate: the verifier writes evidence and gap-filling tests only, never the read-only assignment.
    assert.ok(scope.includes("read-only assignment"), scope);
    assert.ok(
      brief.includes(`Assignment: \`${slash(fs.realpathSync(file))}\``)
    );

    for (const pattern of [/`A1\.<k>`/u, /"rows":\[\{"id":"A1"/u]) {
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
    assert.ok(brief.includes("`A3.<k>`"));
    assert.ok(brief.includes("`3:V<k>`"));
    assert.ok(brief.includes('"evidence":["verification/3/a.json"]'));

    for (const stale of [
      "/<n>/",
      "## Cycle",
      "<n>:V<k>",
      "focus cycle",
      "Continue issue and concern numbering",
    ]) {
      assert.equal(brief.includes(stale), false, stale);
    }

    for (const kept of ["V<k>", "C<k>", "issues: <n>", "concerns: <n>"]) {
      assert.ok(brief.includes(kept), kept);
    }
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
      specPath: f.artifact("spec.md", assignmentSpec(1)),
      focus: "Cycle 2. Re-check the proof.",
    };

    const missing = await runVerifierValues(f, base);
    assert.equal(missing.exit, 1);
    assert.equal(missing.out.reason, "invalid-input");
    assert.ok(missing.out.summary.includes("Missing value cycle"));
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

      assert.ok(
        out.summary.includes(
          typeof cycle === "string"
            ? "cycle must be a positive decimal integer without a leading zero"
            : "a positive integer or a digit string without leading zeros"
        ),
        out.summary
      );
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

// SECTION: verifier lanes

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

/** Writes the assignment and renders `brief verifier` over it on a skill root holding `config`; the default cycle 3 warns that it is not the next cycle. */
const runLanes = async (
  f: Fixture,
  lanes: unknown,
  extra: VerifierExtra = {},
  config: unknown = LANE_CONFIG
) => {
  laneSkill(f, config);

  const cycle = extra.cycle ?? "3";
  const assignmentPath = `verification/${cycle}/assignment.json`;
  const file = path.join(f.session, assignmentPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });

  fs.writeFileSync(
    file,
    JSON.stringify({
      claims: LANE_CLAIMS,
      ...(lanes !== undefined && { lanes }),
    })
  );

  const run = await runVerifierBrief(f, {
    cycle,
    focus: "Cycle 7, checks passed, test edits permitted.",
    testEdits: true,
    assignmentPath,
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

const EDIT_SCOPE =
  // NOTE: parity: verifier-brief.md states this test write scope, and the brief keeps it only for a slot whose `testEdits` is true.
  "gap-filling tests in dedicated test files that test cleanup may edit";

const NO_EDITS =
  // NOTE: parity: verifier-brief.md states this rule, and the brief keeps it only for a slot without `testEdits`.
  "Edit no tests and add no checks; this overrides any focus text.";

const TESTING_BAR = "Apply the embedded testing bar";

const MISSED_CHECK_RULES = [
  "a static check before a test",
  "durable test when a claim lacks one",
  "report each missed static check",
  "as a concern naming it in `alternative`",
];

const STOP_RULE = (number: number) =>
  `Before a claim binds or changes a mutable resource that entry ${number} does not list in resources, stop that claim, grade it not proved and report a concern.`;

const UNKNOWN_RULE =
  // NOTE: parity: verifier-lanes.ts emits this focus sentence for a lane with unknown resources.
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

test("verifier brief names its cycle's report.txt, the session-relative check evidence and a graded evidence rule", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const spec = f.artifact("one.spec.md", assignmentSpec(1));
    const single = await runLanes(f, undefined, { cycle: "1", specPath: spec });
    assert.equal(single.exit, 0, single.out.summary);
    const root = slash(f.session);

    const one = briefText(defined(single.lanes).briefPath);
    assert.ok(one.includes(`${root}/verification/1/report.txt`));
    assert.equal(one.includes(`${root}/verification/report.txt`), false);
    assert.doesNotMatch(one, /report\.md/u);
    assert.ok(one.includes("cite their evidence in `.state/evidence`"));
    assert.equal(one.includes(`${root}/.state/evidence`), false);
    assert.match(one, /`tested`: .*Requires a written `evidence` artifact/u);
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
        `evidence under \`${laneDir}\``,
        `"evidence":["verification/3/lane-${number}/a.json"]`,
        `\`<k>\` counting from ${number}01 within the cycle`,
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
      assert.ok(
        focus.startsWith("Cycle 7, checks passed, test edits permitted. Lane "),
        focus
      );

      assert.ok(
        focus.includes(
          `Lane ${number} of 3: grade only the claims of entry ${number} of lanes in the assignment. `
        ),
        focus
      );
      assert.ok(focus.endsWith(STOP_RULE(number)), focus);

      // Only lane 2 sets `testEdits`, so only its brief carries the test scope.
      assert.equal(brief.includes(EDIT_SCOPE), number === 2, `${number}`);
      assert.equal(brief.includes(NO_EDITS), number !== 2, `${number}`);
      assert.equal(brief.includes(TESTING_BAR), number === 2, `${number}`);
      assert.equal(brief.includes("**testing**"), number === 2, `${number}`);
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

test("verifier lanes: a lane gets test scope only when the call and the lane both set testEdits", async () => {
  const lanes = [
    { claims: ["A1"], resources: [], testEdits: true },
    { claims: ["A2"], resources: [] },
    { claims: ["A3"], resources: [], testEdits: false },
  ];

  // The call value is a ceiling, and the focus text never grants test scope.
  for (const [call, expected] of [
    [true, [true, false, false]],
    [false, [false, false, false]],
    [undefined, [false, false, false]],
  ] as const) {
    const f = sessionFixture({ memory: true });

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { exit, lanes: value } = await runLanes(f, lanes, {
        testEdits: call,
      });

      assert.equal(exit, 0);

      const scopes = defined(defined(value).lanes).map((entry) => {
        const brief = briefText(entry.briefPath);
        const edits = brief.includes(EDIT_SCOPE);
        assert.equal(brief.includes(NO_EDITS), !edits);
        assert.equal(brief.includes(TESTING_BAR), edits);
        assert.equal(brief.includes("**testing**"), edits);

        return edits;
      });

      assert.deepEqual(scopes, expected, `call testEdits ${String(call)}`);
    } finally {
      f.cleanup();
    }
  }
});

test("verifier lanes: an unknown lane runs alone with its own focus rule", async () => {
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

    assert.ok(
      defined(first).startsWith("Cycle 3, checks passed. Lane 1 of 3"),
      first
    );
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

test("verifier lanes: a missing config splits six plain lanes into waves of five and warns", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit, out, lanes } = await runLanes(f, plainLanes(6), {}, null);

    assert.equal(exit, 0, out.summary);
    assert.deepEqual(defined(lanes).waves, [[1, 2, 3, 4, 5], [6]]);
    assert.ok(
      defined(lanes).warnings?.some((warning) =>
        warning.startsWith("Config file not found: tried ")
      ) === true
    );
  } finally {
    f.cleanup();
  }
});

test("verifier lanes: an invalid config refuses before any lane directory or brief exists", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit, out } = await runLanes(
      f,
      plainLanes(6),
      {},
      '{"unknown":true}'
    );

    assert.equal(exit, 2, out.summary);
    assert.equal(out.reason, "config-invalid");
    assert.deepEqual(
      fs.readdirSync(path.join(f.session, "verification", "3")),
      ["assignment.json"]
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
      // NOTE: parity: brief.ts emits this lane warning and verifier-lanes.md documents it.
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
    "# Mission\n## Requirements\n### REQ-1 — Works\n"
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
      specPath: f.artifact("spec.md", assignmentSpec(1)),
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

test("brief verifier refuses a non-boolean testEdits before any write", async () => {
  const f = sessionFixture({ memory: true });

  try {
    for (const testEdits of ["true", "false", "", 1, 0, null, ["true"]]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { exit, out } = await runVerifierBrief(f, { testEdits });

      assert.equal(exit, 1, JSON.stringify(testEdits));
      assert.equal(out.reason, "invalid-input");
      assert.match(out.summary, /^Malformed value testEdits/u);
      assert.match(out.summary, /boolean/u);
      assertNothingWritten(f);
    }
  } finally {
    f.cleanup();
  }
});

test("brief verifier carries test scope only for testEdits true, whatever the focus text says", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const spec = f.artifact("spec.md", assignmentSpec(1));

    let cycle = 0;

    const render = async (
      extra: VerifierExtra,
      focus: string
    ): Promise<string> => {
      cycle += 1;

      const run = await runVerifierBrief(f, {
        specPath: spec,
        cycle: String(cycle),
        focus,
        ...extra,
      });

      assert.equal(run.exit, 0, run.out.summary);

      return briefText(defined(run.value).briefPath);
    };

    for (const focus of [
      "Re-check the proof. No test edits.",
      "Re-check the proof. Test edits permitted.",
      "Re-check the proof.",
    ]) {
      for (const extra of [{}, { testEdits: false }]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const brief = await render(extra, focus);
        const label = `${focus} ${JSON.stringify(extra)}`;

        assert.ok(brief.includes(NO_EDITS), label);
        assert.equal(brief.includes(EDIT_SCOPE), false, label);
        assert.equal(brief.includes(TESTING_BAR), false, label);

        for (const rule of MISSED_CHECK_RULES) {
          assert.equal(brief.includes(rule), false, `${label}: ${rule}`);
        }

        assert.equal(brief.includes("proposes a missed check"), false);
        assert.equal(brief.includes("**testing**"), false, label);
        assert.ok(brief.includes("**correctness**"), label);
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const allowed = await render({ testEdits: true }, focus);
      assert.ok(allowed.includes(EDIT_SCOPE), focus);
      assert.ok(allowed.includes(TESTING_BAR), focus);

      for (const rule of MISSED_CHECK_RULES) {
        assert.ok(allowed.includes(rule), `${focus}: ${rule}`);
      }

      assert.ok(allowed.includes("proposes a missed check"), focus);
      assert.ok(allowed.includes("**testing**"), focus);
      assert.equal(allowed.includes(NO_EDITS), false, focus);
    }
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
    const spec = f.artifact("spec.md", assignmentSpec(1));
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
    const spec = f.artifact("spec.md", assignmentSpec(1));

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
      // NOTE: parity: brief-verifier.ts emits this refusal summary and toolkit.md documents it.
      /^assignmentPath must be verification\/1\/assignment\.json for cycle 1: \.\.\/outside\.json/u
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: verifier values from records and assignment scaffold

const BOUND_SPEC = "bound.spec.md";
const INTEGRATION_PATH = ".state/worktrees/integration";
const INTEGRATION_BASE = "c".repeat(40);

/** Binds `BOUND_SPEC` (three REQs unless given) and opens an integration, so each omitted verifier value has a record. */
const openVerifyIntegration = async (f: Fixture, spec = assignmentSpec(3)) => {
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
) =>
  await runVerifierValues(
    f,
    { focus: "Re-check the proof. No test edits.", ...values },
    flags
  );

/** Runs `brief verifier` with only the values given; a cycle without an assignment scaffolds it, and absent warnings read as none. */
const runScaffold = async (f: Fixture, values: JsonObject = {}) => {
  const run = await runDefaultedVerifier(f, values);

  return {
    ...run,
    value: run.value && { ...run.value, warnings: run.value.warnings ?? [] },
  };
};

const assignmentFileOf = (f: Fixture, cycle: number) =>
  path.join(f.session, "verification", String(cycle), "assignment.json");

const scaffolded = (f: Fixture, cycle: number): unknown =>
  parseJson(fs.readFileSync(assignmentFileOf(f, cycle), "utf-8"), anything);

const assertNothingWrittenOrRecorded = (f: Fixture, records = 0) => {
  assertNothingWritten(f);
  assert.equal(foldLedger(f.session).records.length, records);
};

/** Appends a verification record whose claims file holds `rows`, graded as the verifier would report them. */
const recordRows = async (
  f: Fixture,
  cycle: number,
  rows: readonly JsonObject[],
  data: JsonObject
) => {
  const claims = `verification/${cycle}/claims.json`;
  fs.mkdirSync(path.join(f.session, "verification", String(cycle)), {
    recursive: true,
  });

  fs.writeFileSync(path.join(f.session, claims), JSON.stringify({ rows }));

  fs.writeFileSync(
    path.join(f.session, "verification", String(cycle), "report.txt"),
    "# Report\n"
  );

  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "orchestrator",
      key: `rows:${cycle}`,
      data: {
        phase: "verification",
        cycle,
        outcome: "partial",
        head: "a".repeat(40),
        reason: "verified",
        report: `verification/${cycle}/report.txt`,
        claims: [claims],
        ...data,
      },
    },
    f.deps
  );
};

const failedRow = (id: string, req: string, issue: string) => ({
  id,
  req,
  claim: `${req} fails on a bad file`,
  grade: "failed",
  issue,
});

test("verifier values: an omitted value comes from the open integration and the bind record, and a given value wins", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f);

    const checkout = slash(
      fs.realpathSync(path.join(f.session, INTEGRATION_PATH))
    );

    const defaulted = await runDefaultedVerifier(f);
    assert.equal(defaulted.exit, 0, defaulted.out.summary);
    assert.equal("warnings" in defined(defaulted.value), false);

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

test("verifier values: the default cycle follows the latest recorded cycle and an open re-check keeps it", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f);

    const cycleOf = async () => {
      const run = await runDefaultedVerifier(f);
      assert.equal(run.exit, 0, run.out.summary);
      assert.equal("warnings" in defined(run.value), false);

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
    f.artifact(BOUND_SPEC, assignmentSpec(3));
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

test("verifier values: an assignment path other than the cycle's own file refuses and writes nothing", async () => {
  const f = sessionFixture({ memory: true });

  try {
    putAssignment(f, {
      claims: [{ id: "A1", req: "REQ-1", claim: "first works" }],
    });

    const { exit, out } = await runVerifierBrief(f, {
      assignmentPath: ASSIGNMENT_FILE,
      cycle: "2",
    });

    assert.equal(exit, 1);
    assert.equal(out.reason, "invalid-input");
    assert.ok(
      out.summary.includes(
        "assignmentPath must be verification/2/assignment.json"
      ),
      out.summary
    );
    assert.deepEqual(fs.readdirSync(path.join(f.session, "verification")), [
      "1",
    ]);
    assert.equal(
      fs.existsSync(path.join(f.session, ".state", "briefs")),
      false
    );
    assert.equal(foldLedger(f.session).records.length, 0);
  } finally {
    f.cleanup();
  }
});

test("assignment scaffold: one call writes one claim per bound REQ in order and renders the brief on it, and a second call reuses the file", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f);

    const opened = foldLedger(f.session).records.length;
    const run = await runScaffold(f, {});
    assert.equal(run.exit, 0, run.out.summary);

    const expected = {
      claims: ["REQ-1", "REQ-2", "REQ-3"].map((req, index) => ({
        id: `A${index + 1}`,
        req,
        claim: `${req} holds as the bound spec states`,
      })),
    };

    assert.deepEqual(scaffolded(f, 1), expected);
    assert.equal(loadAssignment(assignmentFileOf(f, 1)).problem, undefined);

    assert.equal(
      defined(run.value).assignmentPath,
      "verification/1/assignment.json"
    );
    assert.equal(defined(run.value).scaffolded, true);
    assert.deepEqual(defined(run.value).warnings, []);

    const assignmentLine = `Assignment: \`${slash(fs.realpathSync(assignmentFileOf(f, 1)))}\``;

    assert.ok(
      fs
        .readFileSync(defined(run.value).briefPath, "utf-8")
        .includes(assignmentLine)
    );
    assert.equal(foldLedger(f.session).records.length, opened + 1);

    // A second call of the same cycle reuses the file, with or without its path, and adds one brief record each.
    const before = fs.readFileSync(assignmentFileOf(f, 1), "utf-8");

    for (const [index, assignmentPath] of [
      undefined,
      "verification/1/assignment.json",
    ].entries()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each call observes the unchanged file
      const again = await runScaffold(f, { cycle: "1", assignmentPath });

      assert.equal(again.exit, 0, again.out.summary);
      assert.equal(defined(again.value).scaffolded, false);
      assert.equal(fs.readFileSync(assignmentFileOf(f, 1), "utf-8"), before);
      assert.ok(
        fs
          .readFileSync(defined(again.value).briefPath, "utf-8")
          .includes(assignmentLine)
      );
      assert.equal(foldLedger(f.session).records.length, opened + 2 + index);
    }
  } finally {
    f.cleanup();
  }
});

test("assignment scaffold: a spec that cannot be read or has no REQ list refuses before any write", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const plain = f.artifact("plain.spec.md", "# Plain\nno requirements\n");
    const base = { checkoutPath: "checkout", base: "base", cycle: "1" };

    for (const specPath of ["missing.spec.md", plain]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const run = await runScaffold(f, { ...base, specPath });

      assert.equal(run.exit, 1, specPath);
      assert.equal(run.out.reason, "invalid-input", specPath);
      assert.ok(
        run.out.summary.includes(
          `specPath ${specPath} cannot be read or has blocking defects`
        ),
        run.out.summary
      );
      assertNothingWrittenOrRecorded(f);
    }

    // Without a spec value or a bind record there is nothing to scaffold from.
    const none = await runScaffold(f, base);
    assert.equal(none.exit, 1);
    assert.match(none.out.summary, /^Missing value specPath/u);
    assertNothingWrittenOrRecorded(f);
  } finally {
    f.cleanup();
  }
});

test("assignment scaffold: with no integration open, every stored row of a prior other-target verification keeps its id, fresh claims number above them and a dropped REQ goes to uncovered", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const spec = f.artifact(BOUND_SPEC, assignmentSpec(3));

    await recordRows(
      f,
      1,
      [
        failedRow("A1", "REQ-2", "1:V1"),
        failedRow("A2", "REQ-9", "1:V2"),
        {
          id: "A3",
          req: "REQ-3",
          claim: "REQ-3 is documented",
          grade: "inspected",
          source: ["docs/a.md:1"],
        },
      ],
      { target: "other", spec: BOUND_SPEC, open: ["1:V1", "1:V2"] }
    );

    const run = await runScaffold(f, {
      checkoutPath: "checkout",
      base: "base",
      specPath: BOUND_SPEC,
      cycle: "2",
    });

    assert.equal(run.exit, 0, run.out.summary);
    assert.ok(spec.endsWith(BOUND_SPEC));

    assert.deepEqual(scaffolded(f, 2), {
      claims: [
        { id: "A1", req: "REQ-2", claim: "REQ-2 fails on a bad file" },
        { id: "A3", req: "REQ-3", claim: "REQ-3 is documented" },
        {
          id: "A4",
          req: "REQ-1",
          claim: "REQ-1 holds as the bound spec states",
        },
      ],
      uncovered: [
        {
          req: "REQ-9",
          reason:
            "carried row A2 (1:V2) names a REQ the bound spec no longer holds",
        },
      ],
    });
  } finally {
    f.cleanup();
  }
});

test("assignment scaffold: scaffold, verify, scaffold carries the open row for its REQ with unique ids", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f);

    const first = await runScaffold(f, {});
    assert.equal(first.exit, 0, first.out.summary);

    await recordRows(
      f,
      1,
      [
        {
          id: "A1",
          req: "REQ-1",
          claim: "REQ-1 holds as the bound spec states",
          grade: "inspected",
          source: ["docs/a.md:1"],
        },
        {
          ...failedRow("A2", "REQ-2", "1:V1"),
          claim: "REQ-2 holds as the bound spec states",
        },
        {
          id: "A3",
          req: "REQ-3",
          claim: "REQ-3 holds as the bound spec states",
          grade: "inspected",
          source: ["docs/a.md:2"],
        },
      ],
      { spec: BOUND_SPEC, open: ["1:V1"] }
    );

    const second = await runScaffold(f, {});
    assert.equal(second.exit, 0, second.out.summary);

    const carried = scaffolded(f, 2);

    assert.deepEqual(carried, {
      claims: [
        {
          id: "A1",
          req: "REQ-1",
          claim: "REQ-1 holds as the bound spec states",
        },
        {
          id: "A2",
          req: "REQ-2",
          claim: "REQ-2 holds as the bound spec states",
        },
        {
          id: "A3",
          req: "REQ-3",
          claim: "REQ-3 holds as the bound spec states",
        },
      ],
    });

    assert.equal(loadAssignment(assignmentFileOf(f, 2)).problem, undefined);
  } finally {
    f.cleanup();
  }
});

const passedRow = (
  id: string,
  req: string,
  claim = `${req} is documented`
) => ({
  id,
  req,
  claim,
  grade: "inspected",
  source: ["docs/a.md:1"],
});

test("assignment scaffold: the highest stored row, passed and not open, keeps its id and fresh claims number above it", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f, assignmentSpec(4));

    await recordRows(
      f,
      1,
      [
        passedRow("A1", "REQ-1"),
        failedRow("A2", "REQ-2", "1:V1"),
        passedRow("A7", "REQ-3"),
      ],
      { spec: BOUND_SPEC, open: ["1:V1"] }
    );

    const run = await runScaffold(f, {});
    assert.equal(run.exit, 0, run.out.summary);

    assert.deepEqual(scaffolded(f, 2), {
      claims: [
        { id: "A1", req: "REQ-1", claim: "REQ-1 is documented" },
        { id: "A2", req: "REQ-2", claim: "REQ-2 fails on a bad file" },
        { id: "A7", req: "REQ-3", claim: "REQ-3 is documented" },
        {
          id: "A8",
          req: "REQ-4",
          claim: "REQ-4 holds as the bound spec states",
        },
      ],
    });
    assert.deepEqual(defined(run.value).warnings, []);
  } finally {
    f.cleanup();
  }
});

test("retired claims: the scaffold skips a retired id and numbers above it, and a render with or without an assignment lists it", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f);

    const briefOf = (run: Awaited<ReturnType<typeof runDefaultedVerifier>>) => {
      assert.equal(run.exit, 0, run.out.summary);

      return fs.readFileSync(defined(run.value).briefPath, "utf-8");
    };

    const retiredSentence = "Retired claims `A3` stay closed";

    // no retired claim: the sentence is absent
    assert.equal(
      briefOf(await runDefaultedVerifier(f, { cycle: "9" })).includes(
        "Retired"
      ),
      false
    );

    await recordRows(
      f,
      1,
      [
        passedRow("A1", "REQ-1", "REQ-1 holds as the bound spec states"),
        passedRow("A2", "REQ-2"),
        passedRow("A3", "REQ-3"),
      ],
      { spec: BOUND_SPEC, open: [] }
    );

    fs.writeFileSync(
      path.join(f.session, "verification", "corrections.json"),
      JSON.stringify({ retire: ["A3"] })
    );

    await recordRows(f, 2, [], {
      spec: BOUND_SPEC,
      open: [],
      claims: [],
      corrections: "verification/corrections.json",
    });

    // the first render of the cycle scaffolds without the retired claim, gives the REQ a fresh id above it, and lists the retired claim
    const scaffold = await runScaffold(f, {});
    assert.equal(defined(scaffold.value).scaffolded, true);
    assert.ok(briefOf(scaffold).includes(retiredSentence));

    // a render that names the scaffold lists it too
    assert.ok(
      briefOf(
        await runDefaultedVerifier(f, {
          assignmentPath: defined(scaffold.value).assignmentPath,
        })
      ).includes(retiredSentence)
    );

    assert.deepEqual(scaffolded(f, 3), {
      claims: [
        {
          id: "A1",
          req: "REQ-1",
          claim: "REQ-1 holds as the bound spec states",
        },
        { id: "A2", req: "REQ-2", claim: "REQ-2 is documented" },
        {
          id: "A4",
          req: "REQ-3",
          claim: "REQ-3 holds as the bound spec states",
        },
      ],
    });
  } finally {
    f.cleanup();
  }
});

test("assignment scaffold: a passed row of a dropped REQ is uncovered under its id, with its issue only when it has one", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f);

    await recordRows(
      f,
      1,
      [passedRow("A1", "REQ-1"), passedRow("A2", "REQ-9")],
      { spec: BOUND_SPEC, open: [] }
    );

    const run = await runScaffold(f, {});
    assert.equal(run.exit, 0, run.out.summary);

    assert.deepEqual(scaffolded(f, 2), {
      claims: [
        { id: "A1", req: "REQ-1", claim: "REQ-1 is documented" },
        {
          id: "A3",
          req: "REQ-2",
          claim: "REQ-2 holds as the bound spec states",
        },
        {
          id: "A4",
          req: "REQ-3",
          claim: "REQ-3 holds as the bound spec states",
        },
      ],
      uncovered: [
        {
          req: "REQ-9",
          reason: "carried row A2 names a REQ the bound spec no longer holds",
        },
      ],
    });
  } finally {
    f.cleanup();
  }
});

/** Turns the fixture session into the session of increment `I01`, which the bound design scopes to REQ-1 and REQ-2 of a four-REQ spec. */
const bindIncrementScope = async (f: Fixture) => {
  const design = incrementDesignSource([
    ["I01", "none", "I02", "none"],
    ["I02", "I01", "I01", "none"],
  ]).replace(
    "REQ-1 strategy\nWhat.",
    "- REQ-1, REQ-2 → Load rows in `I01`.\n- REQ-3, REQ-4 → Persist rows in `I02`."
  );

  fs.writeFileSync(path.join(f.root, "increments.design.md"), design);

  const manifest = { ...readManifest(f.session), increment: "I01" };

  writeDb(f.session, (tx) => {
    writeManifestBody(tx, manifest);
  });

  await appendRecords(
    f.session,
    {
      kind: "bind",
      by: "orchestrator",
      key: "bind-increment",
      data: {
        spec: BOUND_SPEC,
        plan: "work.plan.md",
        design: "increments.design.md",
      },
    },
    f.deps
  );
};

test("assignment scaffold: an increment mints fresh claims for its REQs only and carries a stored row of another in-spec REQ under its id", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f, assignmentSpec(4));

    await recordRows(
      f,
      1,
      [passedRow("A1", "REQ-1"), passedRow("A5", "REQ-3")],
      { spec: BOUND_SPEC, open: [] }
    );

    await bindIncrementScope(f);

    const run = await runScaffold(f, {});
    assert.equal(run.exit, 0, run.out.summary);

    assert.deepEqual(scaffolded(f, 2), {
      claims: [
        { id: "A1", req: "REQ-1", claim: "REQ-1 is documented" },
        { id: "A5", req: "REQ-3", claim: "REQ-3 is documented" },
        {
          id: "A6",
          req: "REQ-2",
          claim: "REQ-2 holds as the bound spec states",
        },
      ],
    });
    assert.deepEqual(defined(run.value).warnings, []);

    // REQ-4 lies outside the increment and no stored row names it, so the assignment owes it nothing.
    const rerun = await runDefaultedVerifier(f, {
      assignmentPath: "verification/2/assignment.json",
    });

    assert.equal(rerun.exit, 0, rerun.out.summary);
    assert.equal("warnings" in defined(rerun.value), false);
  } finally {
    f.cleanup();
  }
});

test("assignment scaffold: an increment whose bound design cannot be read scaffolds every spec REQ and warns", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f, assignmentSpec(2));
    await bindIncrementScope(f);
    fs.rmSync(path.join(f.root, "increments.design.md"));

    const run = await runScaffold(f, {});
    assert.equal(run.exit, 0, run.out.summary);

    assert.deepEqual(
      narrow(
        scaffolded(f, 1),
        withFields({ claims: listOf(withFields({ req: text })) })
      ).claims.map(({ req }) => req),
      ["REQ-1", "REQ-2"]
    );
    assert.deepEqual(defined(run.value).warnings, [
      "increment I01 REQ scope not applied: bound design increments.design.md is missing or unreadable",
    ]);
  } finally {
    f.cleanup();
  }
});

test("assignment path: REQs that stored rows name, passing or open, raise no omission warning, and an unnamed REQ still does", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await openVerifyIntegration(f, assignmentSpec(4));

    await recordRows(
      f,
      1,
      [
        passedRow("A1", "REQ-1"),
        failedRow("A2", "REQ-2", "1:V1"),
        passedRow("A3", "REQ-3"),
      ],
      { spec: BOUND_SPEC, open: ["1:V1"] }
    );

    const file = path.join(f.session, "verification", "2", "assignment.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });

    fs.writeFileSync(
      file,
      JSON.stringify({
        claims: [{ id: "A2", req: "REQ-2", claim: "REQ-2 is fixed" }],
      })
    );

    const run = await runDefaultedVerifier(f, {
      assignmentPath: "verification/2/assignment.json",
    });

    assert.equal(run.exit, 0, run.out.summary);
    assert.deepEqual(defined(run.value).warnings, ["assignment omits REQ-4"]);
  } finally {
    f.cleanup();
  }
});
