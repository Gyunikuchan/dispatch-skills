import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { incrementDesignSource } from "../../../scripts/fixtures/brief-golden-inputs.ts";
import type { IncrementRow } from "../../../scripts/fixtures/brief-golden-inputs.ts";
import type { JsonObject as StoredObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import {
  createSessionDb,
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import type { SeedRow } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { WHOLE_SPEC_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/brief.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  binding,
  rowsOf,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  cleanSpec,
  minimalSpec,
  planHeader,
  taskMap,
  successCriteria,
} from "../../helpers/artifacts.ts";
import {
  anything,
  defined,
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
import {
  openedIntegration,
  recordOpened,
  recordBound,
  recordLevel,
  integrationDir,
  launchedWriter,
} from "../../helpers/ledger-setup.ts";
import { treeSnapshot } from "../../helpers/review-fixture.ts";
import { callTool, expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { copySkill } from "../../helpers/skill-copy.ts";
import { skipLowApproval } from "./helpers/session.ts";

const PLAN = `# Scoped work

${planHeader().join("\n")}
## At a Glance
Shared gated context 日本語.
## Background
Private background detail.
${taskMap([
  { id: "T1", title: "First", outcome: "First works", criteria: ["SC1"] },
  {
    id: "T2",
    title: "Second",
    outcome: "Second works",
    prerequisites: "T1",
    criteria: ["SC2"],
  },
]).join("\n")}## Key Interfaces & Data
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
${successCriteria([
  { id: "SC1", title: "First works", evidence: "check" },
  { id: "SC2", title: "Second works", evidence: "check" },
]).join("\n")}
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
const shippedSkillRoot = sharedFixture.deps.skillRoot;
const bindings = new Map<boolean, SeedRow[]>();
const cachedHashes = new Map<boolean, ReturnType<typeof currentHashes>>();
const designPath = path.join(sharedFixture.root, "strategy.design.md");

sharedFixture.artifact("mission.spec.md", cleanSpec());

const fixture = async (design = false, source = PLAN) => {
  const f = sharedFixture;

  const cachedRows = bindings.get(design);

  writeDb(f.session, (tx) => {
    tx.exec("DELETE FROM ledger; DELETE FROM leases");
    insertLedgerRows(tx, cachedRows ?? []);
  });

  if (design) {
    if (!fs.existsSync(designPath)) {
      f.artifact("strategy.design.md", "# Strategy\n");
    }
  } else if (fs.existsSync(designPath)) {
    fs.unlinkSync(designPath);
  }

  delete f.deps.hook;
  f.deps.skillRoot = shippedSkillRoot;

  const planPath = f.artifact("work.plan.md", source);
  let key = cachedRows === undefined ? 0 : 2;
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

  if (cachedRows === undefined) {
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
    hashes = currentHashes(f.root, binding(foldLedger(f.session)));

    if (source === PLAN) {
      cachedHashes.set(design, hashes);
    }
  }

  const approve = async () =>
    await add("approval", hashes, { by: "user", quote: "Approved" });

  const launch = async (task = "T1") =>
    await add("writer", launchedWriter(task));

  let processes = 0;
  f.deps.run = async () => {
    await Promise.resolve();
    processes += 1;

    throw new Error("Brief must not run Git");
  };

  const openIntegration = async () => {
    fs.mkdirSync(integrationDir(f.session), {
      recursive: true,
    });

    await add("integrate", openedIntegration(f.root, "a".repeat(40)), {
      by: "tool",
    });

    f.deps.run = async (argv) => {
      await Promise.resolve();

      if (argv.includes("rev-parse")) {
        return { exit: 0, stdout: `${"b".repeat(40)}\n`, stderr: "" };
      }

      return { exit: 0, stdout: "", stderr: "" };
    };
  };

  const call = async (task = "T1") => {
    const host = f.caller.host ?? "codex";

    const reply = await callTool(f, ["brief", "render", task, "--host", host]);

    assert.equal(processes, 0);

    return reply;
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

const writtenBrief = withFields({ briefPath: text, bytes: numeric });

const briefOf = (value: unknown) =>
  fs.readFileSync(narrow(value, writtenBrief).briefPath, "utf-8");

describe("writer brief", () => {
  test("approval chain and open launch govern rendering without Git", async () => {
    const f = await fixture();

    const missing = await f.call();
    assert.equal(missing.exit, 4);
    assert.equal(missing.output.reason, "missing-approval");
    await f.approve();
    await recordLevel(f, "medium");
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
  });

  test("each task and each launch gets its own scratch folder", async () => {
    const f = await fixture();

    await f.approve();
    await recordLevel(f, "medium");

    const scratchOf = async (task: string, launch: number) => {
      await f.add("writer", launchedWriter(task, { launch }));

      const reply = await f.call(task);

      assert.equal(reply.exit, 0, JSON.stringify(reply));

      const folder = path.join(
        f.session,
        ".state",
        "scratch",
        `${task}-${launch}`
      );

      assert.ok(slash(briefOf(reply.value)).includes(slash(folder)));
      assert.ok(fs.statSync(folder).isDirectory());

      return folder;
    };

    const folders = [
      await scratchOf("T1", 1),
      await scratchOf("T2", 1),
      await scratchOf("T1", 2),
    ];

    assert.equal(new Set(folders).size, 3);
  });

  test("zero plan-review targets at low need no approval and design is included only when bound", async () => {
    for (const design of [false, true]) {
      const f = await fixture(design);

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
        bound[kind] = slash(path.relative(f.root, path.join(directory, name)));
      }

      await f.add("bind", bound);
      await recordLevel(f, "low");
      await f.launch();
      const worktree = path.join(f.session, ".state/worktrees/T1-1");
      fs.mkdirSync(worktree, { recursive: true });
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result.output));
      const brief = briefOf(result.value);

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
        assert.ok(
          brief.includes(
            `${defined(address)}\` (governed hash ${defined(f.hashes[kind])})`
          ),
          kind
        );
      }

      if (!design) {
        assert.doesNotMatch(brief, /Governing design:/u);
      }
    }
  });

  test("the brief quotes the gated plan bytes, scoped to its task, and names no plan text outside that scope", async () => {
    const f = await fixture(false);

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
    const { briefPath, bytes } = narrow(result.value, writtenBrief);
    assert.equal(
      briefPath,
      path.join(f.session, ".state", "briefs", "T1-1.md")
    );
    const brief = briefOf(result.value);

    for (const text of [
      path.resolve(f.session, ".state/worktrees/T1-1"),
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

    const reportPath = path.join(
      f.session,
      ".state",
      "briefs",
      "T1-1.report.md"
    );

    assert.ok(brief.includes(reportPath));
    assert.equal(bytes, Buffer.byteLength(brief));
  });

  test("a check marked integration-only is listed as the host's, also when the writer owns none", async () => {
    const commands = [
      "node first-check",
      "node second-check",
      "node contract-check",
    ];

    const quoted = commands.map((command) => `\`${command}\``);
    const host = "Run by the host after integration:";

    for (const [marked, expected] of [
      [[], quoted.map((command) => `- ${command}`).join("\n")],
      [
        ["node second-check"],
        `- ${quoted[0]}\n- ${quoted[2]}\n\n${host} ${quoted[1]}.`,
      ],
      [commands, `You own no plan check.\n\n${host} ${quoted.join(", ")}.`],
    ] as const) {
      let source = PLAN;

      for (const command of marked) {
        source = source.replace(
          `- \`${command}\``,
          `- \`${command}\` (integration-only)`
        );
      }

      const f = await fixture(false, source);
      await f.approve();
      await f.launch();

      const reply = await f.call();
      const [, after = ""] = briefOf(reply.value).split("## Plan checks\n\n");

      assert.equal(after.split("\n\n## ")[0], expected);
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

    await f.approve();
    await f.launch("T2");
    const result = await f.call("T2");
    assert.equal(result.exit, 0, JSON.stringify(result.output));

    const brief = briefOf(result.value);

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
  });
});

// Every REQ and DEC is sequential and clean, as a governing spec must be; REQ-11 sits only inside a fence.
const CITED_SPEC = cleanSpec(10)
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

const scenario = async (plan: string, spec: string, design = false) => {
  const f = await fixture(design, plan);
  const specFile = path.join(f.root, "mission.spec.md");
  const mapFile = path.join(f.root, "work.plan.context.md");
  const original = fs.readFileSync(specFile, "utf-8");

  const respec = async (source: string) => {
    fs.writeFileSync(specFile, source);

    const hashes = currentHashes(f.root, binding(foldLedger(f.session)));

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

    return briefOf(result.value);
  };

  const restore = () => {
    fs.writeFileSync(specFile, original);
    fs.rmSync(mapFile, { force: true });
  };

  return { ...f, render, respec, restore, mapFile };
};

const block = (brief: string, title: string) =>
  brief.split(`\n## ${title}\n\n`)[1]?.split(/\n\n## /u)[0] ?? null;

const padded = (bytes: number) =>
  `${CITED_SPEC}${"x".repeat(bytes - Buffer.byteLength(CITED_SPEC) - 1)}\n`;

describe("writer brief added context", () => {
  test("a spec of at most the whole-read size is read whole; a larger one names and quotes the section of each cited ID", async () => {
    const f = await scenario(CITING, padded(WHOLE_SPEC_MAX_BYTES));

    try {
      const small = await f.render();
      assert.equal(block(small, "Spec excerpts"), null);
      assert.ok(small.includes("; read it whole. These"));

      await f.respec(padded(WHOLE_SPEC_MAX_BYTES + 1));
      const large = await f.render();
      assert.match(
        large,
        /; read its [^\n]* sections of DEC-3, REQ-1, REQ-11, REQ-99;/u
      );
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
        Map: [
          "- first, case variant — `SRC/First.ts:3`",
          "- bare name — `First.ts`",
          "- several ranges — `src/first.ts:3,7-9`",
          "- lines after the path — `src/first.ts:1` then `:12-20`",
          "- symbol and route — `src/first.ts:1`, `process.env`, `/api/users`",
        ],
        Flows: ["- flow: `other.ts:1` → `src/first.ts:2-9`"],
        Coverage: ["- surface: `src/first.ts`, `src/consumer.ts`"],
        Precedent: ["- overlap only: {{task}} [x](y) — `src/shared.ts`"],
        Surprises: ["- under directory — `Src/dir/deep/file.ts:1`"],
      };

      // A bare file name is screened only when it exists below the root.
      fs.writeFileSync(path.join(f.root, ".env"), "KEY=value\n");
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
          "- sensitive, no line — `src/first.ts:1`, `.env`",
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
      assert.match(scope, /left out [^\n]*: 4\./u);
      assert.ok(!scope.includes("`.env"));

      for (const title of ["Shared plan context", "Plan checks", "Quality"]) {
        assert.equal(block(brief, title), block(without, title), title);
      }
    } finally {
      f.restore();
    }
  });
});

test("writer brief keeps the task behaviour and criterion line of collapsed plan sections", async () => {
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

  await g.approve();
  await g.launch();
  const collapsedRendered = await g.call();
  assert.equal(
    collapsedRendered.exit,
    0,
    JSON.stringify(collapsedRendered.output)
  );

  const collapsedBrief = briefOf(collapsedRendered.value);

  for (const text of [
    "#### [NEW] src/first.ts",
    "- Purpose: First implementation detail.",
    "- [SC1] First works (REQ-1 · check)",
  ]) {
    assert.ok(collapsedBrief.includes(text), text);
  }

  assert.equal(collapsedBrief.split(behaviour).length - 1, 1);
});

test("diagnostics add only the friction request to each subagent reply list", async () => {
  const f = await fixture();
  const { skillRoot } = f.deps;

  try {
    await f.approve();
    await f.launch();

    f.deps.skillRoot = limitSkill(path.join(f.root, "friction-skill"));

    const map = {
      objective: "Map.",
      questions: "- Q?",
      outputPath: ".scratch/session/work.plan.context.md",
    };

    const research = { objective: "Research.", questions: "- Q?" };

    const explorer = (values: ExplorerValues) => async () => {
      const rendered = await renderExplorer(f, "friction-explorer", values);

      return rendered.brief;
    };

    const verifier = async () => {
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

      const { value } = await expectCall(f, 0, [
        "brief",
        "verifier",
        valuesPath,
        "--host",
        "codex",
      ]);

      const { briefPath } = narrow(value, withFields({ briefPath: text }));

      return fs.readFileSync(briefPath, "utf-8");
    };

    const writer = async () => {
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result.output));

      return briefOf(result.value);
    };

    // Each entry holds the count of its reply lists; the verifier renders last, since its Git reads would trip the writer fixture's no-Git guard.
    const renders = [
      ["explorer map", explorer(map), 1],
      ["explorer research", explorer(research), 1],
      ["writer", writer, 2],
      ["verifier", verifier, 1],
    ] as const;

    const config = path.join(f.deps.skillRoot, "config.jsonc");
    const base = readJson(config, jsonObject);

    const setDiagnostics = (diagnostics: boolean) => {
      fs.writeFileSync(config, JSON.stringify({ ...base, diagnostics }));
    };

    for (const [label, render, replyLists] of renders) {
      setDiagnostics(false);
      const off = await render();
      setDiagnostics(true);
      const on = await render();

      const request =
        /(?:; and |\n- )only when a Dispatch instruction [^\n]*?absolute path/gu;

      assert.equal([...on.matchAll(request)].length, replyLists, label);
      assert.equal(on.replaceAll(request, ""), off, label);
      assert.doesNotMatch(off, /Dispatch friction/u, label);
    }
  } finally {
    f.deps.skillRoot = skillRoot;
  }
});

const limitSkill = (skill: string) =>
  copySkill(skill, {
    reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
    utility: {
      "claude-code": {
        model: ["cheap-a", "cheap-b"],
        effort: "medium",
        "context-limit": 150_000,
      },
      "openai-codex": { model: "codex-mid", "context-limit": 300_000 },
    },
  });

const explorerReply = withFields({
  kind: text,
  contextLimit: nullable(numeric),
});

describe("explorer brief", () => {
  test("a double-brace token in a question stays verbatim", async () => {
    const f = await fixture();

    const values = {
      objective: "Find the {{slot}} syntax users.",
      questions: "- Where does `{{objective}}` appear in templates?",
    };

    const { brief } = await renderExplorer(f, "explorer-braces", values);

    assert.ok(brief.includes(values.objective));
    assert.ok(brief.includes(values.questions));
  });

  test("a map brief is named explorer-map-<n>.md and a research brief explorer-<n>.md", async () => {
    const f = await fixture();

    const map = await renderExplorer(f, "explorer-name-map", {
      ...RESEARCH,
      outputPath: ".scratch/session/work.plan.context.md",
    });

    const research = await renderExplorer(
      f,
      "explorer-name-research",
      RESEARCH
    );

    assert.match(
      path.basename(
        narrow(map.value, withFields({ briefPath: text })).briefPath
      ),
      /^explorer-map-\d+\.md$/u
    );
    assert.match(
      path.basename(
        narrow(research.value, withFields({ briefPath: text })).briefPath
      ),
      /^explorer-\d+\.md$/u
    );
  });

  test("the reading budget and the launch line come from the host's utility entry, and a host without one gets the blocker", async () => {
    const f = await fixture();
    const { skillRoot } = f.deps;
    const { host } = f.caller;

    f.deps.skillRoot = limitSkill(path.join(f.root, "explorer-skill"));

    const cases = [
      ["claude", 150_000, /150 KB of/u, /model cheap-a, .* else cheap-b/u],
      ["codex", 300_000, /300 KB of/u, /model codex-mid, no effort set/u],
      [
        "copilot",
        null,
        /utility entry not configured/u,
        /utility.*not configured; the orchestrator reports a blocker/iu,
      ],
    ] as const;

    try {
      for (const [platform, limit, budget, launch] of cases) {
        const { brief, value } = await renderExplorer(
          f,
          "explorer-budget",
          RESEARCH,
          [],
          platform
        );

        assert.equal(value?.contextLimit, limit, platform);
        assert.match(brief, budget, platform);
        assert.match(brief, launch, platform);
      }
    } finally {
      f.deps.skillRoot = skillRoot;
      f.caller.host = host;
    }
  });

  test("values without an output path give a research brief, and array questions join as lines", async () => {
    const f = await fixture();

    const { brief, value } = await renderExplorer(f, "research-values", {
      ...RESEARCH,
      questions: ["- First question?", "- Second question?"],
    });

    assert.equal(value?.kind, "research");
    assert.match(brief, /Reply inline/u);
    assert.doesNotMatch(brief, /lint run|<!--/u);
    assert.match(brief, /- First question\?\n- Second question\?/u);
  });

  test("a missing, blank or unknown value and malformed JSON refuse without a brief", async () => {
    const f = await fixture();
    const briefs = path.join(f.session, ".state", "briefs");
    const listed = () => (fs.existsSync(briefs) ? fs.readdirSync(briefs) : []);
    const before = listed();
    const valuesPath = path.join(f.session, "explorer-bad.json");

    for (const source of [
      '{"questions":"- Q?"}',
      '{"objective":"   ","questions":"- Q?"}',
      '{"objective":"Map.","questions":"- Q?","extra":"x"}',
      "{",
    ]) {
      fs.writeFileSync(valuesPath, source);

      const { exit, output } = await runExplorer(f, [valuesPath]);

      assert.equal(exit, 1, source);
      assert.equal(output.reason, "invalid-input", source);
    }

    assert.deepEqual(listed(), before);
  });
});

interface ExplorerValues {
  objective: string;
  questions: string | readonly string[];
  outputPath?: string;
}

const RESEARCH = { objective: "Research.", questions: "- Q?" };

const runExplorer = async (
  f: Awaited<ReturnType<typeof fixture>>,
  input: string[],
  host: PlatformId = "codex"
) => {
  const { exit, output, value } = await callTool(f, [
    "brief",
    "explorer",
    ...input,
    "--host",
    host,
  ]);

  return exit === 0
    ? {
        exit,
        output,
        brief: briefOf(value),
        value: narrow(value, explorerReply),
      }
    : { exit, output, brief: "" };
};

const renderExplorer = async (
  f: Awaited<ReturnType<typeof fixture>>,
  name: string,
  values: ExplorerValues,
  flags: string[] = [],
  host?: PlatformId
) => {
  const valuesPath = path.join(f.session, `${name}.json`);
  fs.writeFileSync(valuesPath, JSON.stringify(values));

  return await runExplorer(f, [valuesPath, ...flags], host);
};

// The lint command quotes its paths and names the CLI with forward slashes, so it runs in every shell.
const MAP_LINT =
  /`node "[^"\\]+\/scripts\/dispatch\.ts" lint run "[^"]+" --session "[^"]+"`/u;

// Text that only a non-solo render holds.
const NESTING_TEXT = [
  /only decides whether to split/u,
  /startup cost/u,
  /Consolidate the partial maps|Consolidate their replies/u,
  /Launch each subagent as its `launchAs`/u,
  /tokens of each explorer/u,
];

// The template selects both by its `scope` phase; the golden shows the fullest variant only.
const SCOPE_ROUND = [/For a scope round,/u, /no material delta/u];

describe("explorer map brief selection", () => {
  test("only a map after the spec holds the scope-round paragraph and its reply field", async () => {
    const f = await fixture();

    for (const [phase, scoped] of [
      ["spec", false],
      ["plan", true],
      ["design", true],
    ] as const) {
      const { brief, value } = await renderExplorer(f, "explorer-scope", {
        ...RESEARCH,
        outputPath: `.scratch/session/work.${phase}.context.md`,
      });

      assert.equal(value?.kind, "map", phase);

      for (const pattern of SCOPE_ROUND) {
        assert.equal(pattern.test(brief), scoped, `${phase}: ${pattern}`);
      }

      assert.doesNotMatch(brief, /<!--|\{\{\w+\}\}/u, phase);
      assert.match(brief, MAP_LINT, phase);
    }
  });

  test("--solo drops the nesting, consolidation and launch rules from a map and a research brief", async () => {
    const f = await fixture();

    for (const values of [
      { ...RESEARCH, outputPath: ".scratch/session/work.plan.context.md" },
      RESEARCH,
    ]) {
      const full = await renderExplorer(f, "explorer-full", values);
      const solo = await renderExplorer(f, "explorer-solo", values, ["--solo"]);
      const { kind } = defined(full.value);

      for (const nesting of NESTING_TEXT) {
        assert.match(full.brief, nesting, kind);
        assert.doesNotMatch(solo.brief, nesting, kind);
      }

      assert.doesNotMatch(full.brief, /launch no subagent/u, kind);
      assert.match(solo.brief, /launch no subagent/u, kind);
      assert.doesNotMatch(solo.brief, /<!--/u, kind);
      assert.equal(MAP_LINT.test(solo.brief), kind === "map", kind);
    }
  });

  test("direct flags render the same solo brief as a values file", async () => {
    const f = await fixture();

    const direct = await runExplorer(f, [
      "--objective",
      "Map.",
      "--questions",
      "Which callers cover it?",
      "--output-path",
      "out.md",
      "--solo",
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

    assert.equal(direct.exit, 0, JSON.stringify(direct.output));
    assert.equal(fromFile.brief, direct.brief);
  });
});

const launchFields = withFields({
  model: nullable(listOf(text)),
  effort: nullable(text),
  launchAs: nullable(text),
});

test("a writer brief names the model and effort of its host's coding entry at the run level", async () => {
  const f = await fixture();
  const { skillRoot } = f.deps;
  const { host } = f.caller;

  await f.approve();
  await f.launch();

  f.deps.skillRoot = copySkill(path.join(f.root, "launch-skill"), {
    reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
    coding: {
      codex: {
        low: { model: "codex-low", effort: "low-eff" },
        high: { model: ["codex-high-a", "codex-high-b"], effort: "high-eff" },
      },
      opencode: { low: { model: "prov/plain" } },
    },
  });

  const cases = [
    [
      "codex",
      "high",
      ["codex-high-a", "codex-high-b"],
      "high-eff",
      "launch: model codex-high-a, effort high-eff, else codex-high-b",
    ],
    // An undefined level resolves to the nearest one defined below it.
    [
      "codex",
      "medium",
      ["codex-low"],
      "low-eff",
      "launch: model codex-low, effort low-eff",
    ],
    [
      "opencode",
      "low",
      ["prov/plain"],
      null,
      "launch: model prov/plain, no effort set",
    ],
    ["copilot", "low", null, null, null],
  ] as const;

  try {
    for (const [platform, level, model, effort, launchAs] of cases) {
      const label = `${platform} ${level}`;
      await f.add("level", { level });

      const { value } = await expectCall(f, 0, [
        "brief",
        "render",
        "T1",
        "--host",
        platform,
      ]);

      const launch = narrow(value, launchFields);

      assert.deepEqual(launch.model, model, label);
      assert.equal(launch.effort, effort, label);
      assert.equal(launch.launchAs, launchAs, label);
    }
  } finally {
    f.deps.skillRoot = skillRoot;
    f.caller.host = host;
  }
});

// SECTION: worker renders and the config

/** A null `config` leaves the copy without a config file. */
const workerSkill = (f: Fixture, name: string, config: string | null) =>
  copySkill(path.join(f.root, name), config ?? undefined);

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
      manifest: {
        ...manifest,
        folderName: path.basename(session),
        host: "codex",
      },
    });

    const design = await seedDesignSession(f, session, SAFE_INCREMENTS);
    await design.mark("I01", "seeded");
  }

  return session;
};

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
    [
      "verifier",
      [
        "brief",
        "verifier",
        values("verifier", {
          checkoutPath: "checkout",
          base: "base",
          specPath: f.artifact("spec.md", cleanSpec(1)),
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
    value: unknown;
  }[] = [];

  for (const [label, args, session = f.session] of calls) {
    const {
      exit,
      output: out,
      value,
    } = await callTool(f, [...args, "--session", session, "--host", "codex"]);

    results.push({ label, exit, out, value });
  }

  return results;
};

test("worker renders refuse an existing invalid config before any brief, directory or launch", async () => {
  const f = await fixture(false, PLAN);
  await f.openIntegration();
  const { skillRoot } = f.deps;
  const { host } = f.caller;
  const launched: string[] = [];

  try {
    await f.approve();
    await f.launch();
    f.caller.host = "codex";

    f.caller.observer = {
      launch: (role, file) => {
        launched.push(`${role} ${file}`);
      },
    };

    const design = await workerDesign(f);

    for (const config of ["{", '{"unknown":true}']) {
      f.deps.skillRoot = workerSkill(f, "invalid-skill", config);

      const before = stored(f.session);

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
  } finally {
    f.deps.skillRoot = skillRoot;
    f.caller.host = host;
    delete f.caller.observer;
  }
});

test("worker renders warn about a missing config, render null launch values and still launch", async () => {
  const f = await fixture(false, PLAN);
  await f.openIntegration();
  const { skillRoot } = f.deps;
  const { host } = f.caller;
  const launched: string[] = [];

  try {
    await f.approve();
    await f.launch();
    f.caller.host = "codex";
    f.deps.skillRoot = workerSkill(f, "bare-skill", null);

    f.caller.observer = {
      launch: (role, file) => {
        launched.push(`${role} ${file}`);
      },
    };

    const results = await renderWorkers(f);

    assert.equal(launched.length, results.length);

    for (const { label, exit, out, value: raw } of results) {
      assert.equal(exit, 0, `${label}: ${out.summary}`);

      const value = narrow(
        raw,
        withFields({
          warnings: listOf(text),
          model: optional(nullable(anything)),
        })
      );

      assert.match(
        defined(value.warnings[0]),
        /^Config file not found/u,
        label
      );

      if ("model" in value) {
        assert.equal(value.model, null, label);
      }
    }
  } finally {
    f.deps.skillRoot = skillRoot;
    f.caller.host = host;
    delete f.caller.observer;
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

const tierFixture = async (source: string, config: string) => {
  const f = await fixture(false, source);
  const { skillRoot } = f.deps;
  const { host } = f.caller;

  await f.approve();
  await f.launch();
  await recordLevel(f, "high");
  f.caller.host = "codex";
  f.deps.skillRoot = workerSkill(f, "tier-skill", config);

  return {
    f,
    done: () => {
      f.deps.skillRoot = skillRoot;
      f.caller.host = host;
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
    const { f, done } = await tierFixture(source, TIER_CONFIG);

    try {
      const rendered = await f.call();

      assert.equal(rendered.exit, 0, tier);

      const value = narrow(
        rendered.value,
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

    const { output } = await expectCall(f, 2, [
      "worktree",
      "create",
      "T1",
      "--brief",
      "--host",
      "codex",
    ]);

    assert.equal(output.reason, "config-invalid");
    assert.deepEqual(stored(f.session), before);
  } finally {
    done();
  }
});

test("a writer brief preserves fenced heading blocks and file entries", async () => {
  const fencedHeadingPlan = PLAN.replace(
    "- Constraints: Preserve the first invariant.",
    "- Constraints: Preserve the first invariant.\n```markdown\n## Fenced Heading Two\n### Fenced Heading Three\n```"
  );

  const f = await fixture(false, fencedHeadingPlan);

  await f.approve();
  await f.launch();
  const result = await f.call();
  assert.equal(result.exit, 0);
  const brief = briefOf(result.value);
  assert.match(brief, /## Fenced Heading Two/u);
  assert.match(brief, /### Fenced Heading Three/u);
  assert.match(brief, /#### \[NEW\] src\/first\.ts/u);
  assert.match(brief, /- Purpose: First implementation detail\./u);
});

// SECTION: verifier brief render paths

type Fixture = ReturnType<typeof sessionFixture>;

const verifierValueCheck = withFields({
  briefPath: text,
  warnings: optional(listOf(text)),
});

const gitReady = new WeakSet<Fixture>();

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

/** An undefined payload passes no values file. */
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

  const { exit, output, value } = await callTool(f, [
    "brief",
    "verifier",
    ...(payload === undefined ? [] : [values]),
    "--host",
    "codex",
    ...flags,
  ]);

  return { exit, out: output, value };
};

const runVerifierValues = async (
  f: Fixture,
  payload: unknown,
  flags: readonly string[] = []
) => {
  const { exit, out, value } = await runVerifierCommand(f, payload, flags);

  return {
    exit,
    out,
    value: exit === 0 ? narrow(value, verifierValueCheck) : undefined,
  };
};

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
      specPath: f.artifact("default.spec.md", cleanSpec(1)),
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
  rowsOf(foldLedger(f.session), "integrate", "verification-brief");

test("brief record: a missing or malformed cycle refuses before any file or record is written", async () => {
  const f = sessionFixture({ memory: true });

  const base = {
    checkoutPath: "checkout",
    base: "base",
    specPath: f.artifact("spec.md", cleanSpec(1)),
    constraints: "Cycle 2. Re-check the proof.",
  };

  const missing = await runVerifierValues(f, base);
  assert.equal(missing.exit, 1);
  assert.equal(missing.out.reason, "invalid-input");
  assertNothingWritten(f);

  for (const cycle of [0, 1.5, "03", "1/2", "..", "9007199254740993"]) {
    const { exit, out } = await runVerifierValues(f, { ...base, cycle });
    assert.equal(exit, 1, String(cycle));
    assert.equal(out.reason, "invalid-input", String(cycle));
    assertNothingWritten(f);
    assert.equal(foldLedger(f.session).records.length, 0);
  }
});

test("brief record: a valid call appends one tool record whose brief path resolves, and a second call adds a distinct key", async () => {
  const f = sessionFixture({ memory: true });

  const first = await runVerifierBrief(f, { cycle: "2" });
  assert.equal(first.exit, 0, first.out.summary);

  const [record, ...rest] = briefRecords(f);
  assert.equal(rest.length, 0);
  assert.equal(defined(record).by, "tool");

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
    ["verification-brief:2:verifier-1.md", "verification-brief:2:verifier-2.md"]
  );
});

test("brief record: a ledger write failure after the brief write keeps the brief, leaves the ledger and lets a retry write a new key", async () => {
  const f = sessionFixture({ memory: true });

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
    briefRecords(f).map((row) => [row.key, row.data.briefs]),
    [["verification-brief:2:verifier-2.md", [".state/briefs/verifier-2.md"]]]
  );
});

test("brief record: a cycle other than the next warns once and still writes the brief and the record", async () => {
  const f = sessionFixture({ memory: true });

  const first = await runVerifierBrief(f, { cycle: "1" });
  assert.equal(first.exit, 0);
  assert.equal("warnings" in defined(first.value), false);

  await seedVerification(f, 2, { target: "other" });

  const next = await runVerifierBrief(f, { cycle: "3" });
  assert.equal("warnings" in defined(next.value), false);

  for (const cycle of ["2", "5"]) {
    const { exit, value } = await runVerifierBrief(f, { cycle });
    assert.equal(exit, 0, cycle);

    assert.deepEqual(defined(value).warnings, [
      `cycle ${cycle} is not the next cycle 3`,
    ]);
    assert.ok(fs.existsSync(defined(value).briefPath));
  }

  assert.equal(briefRecords(f).length, 4);
});

// SECTION: verifier lead limits

const LEAD_CONFIG = {
  reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
};

const briefText = (file: string) => fs.readFileSync(file, "utf-8");

test("write-concurrency caps the verifiers that the lead runs at once, and an omitted one gives 5", async () => {
  for (const [config, limit] of [
    [{ ...LEAD_CONFIG, "write-concurrency": 2 }, "2"],
    [LEAD_CONFIG, "5"],
  ] as const) {
    const f = sessionFixture({ memory: true });

    f.deps.skillRoot = copySkill(path.join(f.root, "lead-skill"), config);

    const { value } = await runVerifierBrief(f);

    assert.equal(
      /at most (?<n>\d+) at once/u.exec(briefText(defined(value).briefPath))
        ?.groups?.["n"],
      limit
    );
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

const priorPlanFile = (id: string) => `docs/${id.toLowerCase()}.plan.md`;

type IncrementPhase = "seeded" | "launched" | "completed" | "blocked";

interface DesignSessionOptions {
  /** Appends the design approval; `allIncrements` adds the opt-in flag to it. */
  approval?: { allIncrements?: boolean } | null;
  level?: string;
  /** The design text to bind, in place of `incrementDesignSource(rows)`. */
  source?: string;
}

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

  const hashes = () => currentHashes(f.root, binding(foldLedger(session)));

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
      fs.writeFileSync(path.join(f.root, priorPlanFile(id)), `${id} plan\n`);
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
          plan: priorPlanFile(id),
        }),
        ...(phase === "blocked" && { reason: "needs a user decision" }),
      },
    });
  };

  return { append, approve, mark };
};

const designFixture = async (
  rows: readonly IncrementRow[],
  marks: readonly (readonly [string, IncrementPhase])[],
  options: DesignSessionOptions = {}
) => {
  const f = sessionFixture({ memory: true });
  f.artifact("mission.spec.md", minimalSpec());
  const design = await seedDesignSession(f, f.session, rows, options);

  for (const [id, phase] of marks) {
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

const orchestratorSkillRoot = (f: Fixture, name: string, config?: string) =>
  copySkill(path.join(f.root, name), config);

const runOrchestratorBrief = async (
  f: Fixture,
  args: readonly string[],
  skillRoot = f.deps.skillRoot,
  hostOs?: NodeJS.Platform,
  host = "codex"
) => {
  const {
    exit,
    output: out,
    value,
  } = await callTool(
    f,
    ["brief", "orchestrator", ...args, "--host", host],
    hostOs === undefined ? { skillRoot } : { skillRoot, hostOs }
  );

  return {
    exit,
    out,
    value: exit === 0 ? narrow(value, orchestratorBriefCheck) : undefined,
  };
};

const orchestratorBriefCheck = withFields({
  briefPath: text,
  bytes: numeric,
});

const orchestratorBriefs = (f: Fixture) =>
  path.join(f.session, ".state", "briefs");

const renderedOrchestrator = async (
  f: Fixture,
  id: string,
  skillRoot = f.deps.skillRoot
) => {
  const run = await runOrchestratorBrief(f, orchestratorFlags(id), skillRoot);

  assert.equal(run.exit, 0, run.out.summary);

  return fs.readFileSync(defined(run.value).briefPath, "utf-8");
};

test("brief orchestrator gives an increment its own facts and notes and only the completed increments as prior", async () => {
  const { f, append, mark } = await designFixture(SAFE_INCREMENTS, [
    ["I01", "seeded"],
    ["I01", "launched"],
    ["I01", "completed"],
    ["I02", "seeded"],
  ]);

  for (const [id, note] of [
    ["I02", "Keep the parser pure"],
    ["I03", "Only the third increment"],
  ] as const) {
    await append({
      kind: "note",
      key: `increment:${id}:decision`,
      by: "orchestrator",
      data: { text: note },
    });
  }

  await mark("I03", "seeded");

  const brief = await renderedOrchestrator(f, "I02");
  const { repositoryRoot } = readManifest(f.session);

  for (const line of [
    `- Prior increments: \`${path.join(repositoryRoot, priorPlanFile("I01"))}\` at ${GIT_COMMIT.slice(0, 12)} (I01)`,
    "- Inherited level: high",
    "- Behaviour: I02 behaviour is implemented.",
    "- Note: Keep the parser pure",
  ]) {
    assert.ok(brief.includes(`${line}\n`), line);
  }

  assert.doesNotMatch(
    brief,
    /I03 behaviour|Only the third increment|I01 behaviour|\{\{\w+\}\}/u
  );
});

/** `incrementDesignSource` with approach bullets that map REQs to increments, which its default design lacks. */
const requirementDesign = () =>
  incrementDesignSource(SAFE_INCREMENTS).replace(
    "REQ-1 strategy\nWhat.",
    "- REQ-3 → finish in `I02`\n- REQ-1 → stage in `I01`, `I02`"
  );

const designRevision = (f: Fixture) =>
  defined(currentHashes(f.root, binding(foldLedger(f.session))).design);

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

  const revision = designRevision(f);
  const map = (name: string) => path.join(f.session, name);

  const brief1 = await renderedOrchestrator(f, "I02");
  assert.ok(
    brief1.includes(
      `  - Paths: src/i02.ts\n  - Design revision: ${revision}\n  - Inherited requirements: REQ-1, REQ-3\n  - Design context maps: none\n`
    )
  );

  fs.writeFileSync(map("increments.design.context.md"), "design map");
  const brief2 = await renderedOrchestrator(f, "I02");
  assert.ok(
    brief2.includes(
      `  - Design context maps: \`${map("increments.design.context.md")}\`\n`
    )
  );

  fs.writeFileSync(map("mission.spec.context.md"), "spec map");
  fs.writeFileSync(map("other.plan.context.md"), "unrelated map");
  const brief3 = await renderedOrchestrator(f, "I01");
  assert.ok(
    brief3.includes(
      `  - Inherited requirements: REQ-1\n  - Design context maps: \`${map("mission.spec.context.md")}\`, \`${map("increments.design.context.md")}\`\n`
    )
  );
});

test("brief orchestrator takes the parent model and effort from the host that inherits it and refuses the flag's absence elsewhere", async () => {
  const { f } = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]]);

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
  assert.ok(inherited.brief.includes("- Parent model and effort: inherited\n"));

  const given = await read(orchestratorFlags("I01"), "claude");
  assert.ok(
    given.brief.includes("- Parent model and effort: claude-sonnet, high\n")
  );

  for (const host of ["agy", "codex", "copilot", "opencode"]) {
    const { run } = await read(["--increment", "I01"], host);

    assert.equal(run.exit, 1, host);
    assert.equal(run.out.reason, "invalid-input", host);
    assert.ok(run.out.summary.includes("--parent-model-effort"), host);
  }
});

test("brief orchestrator states no prior increments when no increment is completed", async () => {
  const { f } = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]]);

  assert.match(
    await renderedOrchestrator(f, "I01"),
    /- Prior increments: none\n/u
  );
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
});

test("brief orchestrator follows the plan-review config: zero targets at the level need no approval, and any other level keeps the approval pause", async () => {
  for (const [level, approval, expected] of [
    [
      "low",
      null,
      /^- Launch authority: Level low: plan approval is not required, so after a clean plan checkpoint .* continue without waiting\.$/u,
    ],
    [
      "medium",
      undefined,
      /^- Launch authority: Level medium: your plan returns to the user for approval\.$/u,
    ],
  ] as const) {
    const { f } = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]], {
      ...(approval === null && { approval }),
      level,
    });

    skipLowApproval(f);

    assert.match(await authority(f), expected, level);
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

  const lostPlan = await designFixture(SAFE_INCREMENTS, [
    ["I01", "seeded"],
    ["I01", "completed"],
    ["I02", "seeded"],
  ]);

  // An approval of an earlier design hash is no current approval.
  const designFile = path.join(editedDesign.f.root, "increments.design.md");

  fs.writeFileSync(
    designFile,
    fs
      .readFileSync(designFile, "utf-8")
      .replace("Run everything.", "Run all twice.")
  );
  fs.rmSync(path.join(lostPlan.f.root, priorPlanFile("I01")));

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
      "an unreadable prior plan",
      lostPlan.f,
      orchestratorFlags("I02"),
      "invalid-input",
      path.normalize(priorPlanFile("I01")),
    ],
    [
      "a values file",
      unseeded.f,
      ["values.json", ...orchestratorFlags("I01")],
      "usage",
      "",
    ],
    [
      "a missing increment flag",
      unseeded.f,
      ["--parent-model-effort", "high"],
      "usage",
      "increment",
    ],
  ];

  for (const [label, f, args, reason, mention] of cases) {
    const run = await runOrchestratorBrief(f, args);

    assert.equal(run.exit, 1, label);
    assert.equal(run.out.reason, reason, label);
    assert.ok(
      run.out.summary.includes(mention),
      `${label}: ${run.out.summary}`
    );
    assert.equal(fs.existsSync(orchestratorBriefs(f)), false, label);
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

  const settled = await designFixture(UNSAFE_INCREMENTS, [
    ["I05", "launched"],
    ["I04", "seeded"],
    ["I04", "completed"],
    ["I02", "launched"],
    ["I02", "completed"],
    ["I03", "seeded"],
  ]);

  const refused = await runOrchestratorBrief(clash.f, orchestratorFlags("I03"));

  assert.equal(refused.exit, 1, refused.out.summary);
  assert.equal(refused.out.reason, "increment-unsafe");
  // The target leads the message; I05 is active and unnamed, so it stays out.
  assert.deepEqual(refused.out.summary.match(/I\d{2,}/gu), [
    "I03",
    "I02",
    "I04",
  ]);
  assert.equal(fs.existsSync(orchestratorBriefs(clash.f)), false);

  const rendered = await runOrchestratorBrief(
    settled.f,
    orchestratorFlags("I03")
  );

  assert.equal(rendered.exit, 0, rendered.out.summary);
  assert.ok(fs.existsSync(defined(rendered.value).briefPath));
});

test("brief orchestrator refuses a retried blocked increment beside an incompatible launched one", async () => {
  const blocked: readonly (readonly [string, IncrementPhase])[] = [
    ["I03", "seeded"],
    ["I03", "launched"],
    ["I03", "blocked"],
    ["I02", "launched"],
  ];

  const { f, mark } = await designFixture(UNSAFE_INCREMENTS, blocked);

  const refused = await runOrchestratorBrief(f, orchestratorFlags("I03"));

  assert.equal(refused.out.reason, "increment-unsafe", refused.out.summary);
  assert.equal(fs.existsSync(orchestratorBriefs(f)), false);

  // The blocked increment keeps its seeded record, so it retries once the clash completes.
  await mark("I02", "completed");
  assert.match(
    await renderedOrchestrator(f, "I03"),
    /- Increment facts:\n {2}- Summary:/u
  );
});

test("brief orchestrator renders beside a blocked incompatible increment", async () => {
  // I02 names I03 unsafe but waits blocked on a user decision, so it holds nothing back.
  const { f } = await designFixture(UNSAFE_INCREMENTS, [
    ["I02", "seeded"],
    ["I02", "launched"],
    ["I02", "blocked"],
    ["I03", "seeded"],
  ]);

  assert.match(
    await renderedOrchestrator(f, "I03"),
    /- Increment facts:\n {2}- Summary:/u
  );
});

test("brief orchestrator embeds the diagnostics and Windows sections by config and injected OS", async () => {
  const { f } = await designFixture(SAFE_INCREMENTS, [["I01", "seeded"]]);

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
      fs.existsSync(path.join(f.deps.skillRoot, path.relative(enabled, file))),
      `${file} exists`
    );
  }
});

test("a malformed verifier value, a JSON null and a blank flag refuse before any write, and the refusal names the accepted form", async () => {
  const f = sessionFixture({ memory: true });

  const constraints = await runVerifierValues(f, {
    checkoutPath: "checkout",
    base: "base",
    specPath: f.artifact("spec.md", cleanSpec(1)),
    cycle: "1",
    constraints: ["one", "two"],
  });

  assert.equal(constraints.exit, 1);
  assert.match(constraints.out.summary, /constraints is one string/u);

  for (const [reason, run] of [
    ["invalid-input", await runVerifierValues(f, null)],
    ["usage", await runVerifierValues(f, undefined, ["--constraints", " "])],
  ] as const) {
    assert.equal(run.exit, 1);
    assert.equal(run.out.reason, reason);
  }

  assertNothingWritten(f);
});

// SECTION: verifier values from records and assignment scaffold

const BOUND_SPEC = "bound.spec.md";
const INTEGRATION_BASE = "c".repeat(40);

/** Gives each omitted verifier value a record. */
const openVerifyIntegration = async (f: Fixture, spec = cleanSpec(3)) => {
  f.artifact(BOUND_SPEC, spec);
  f.artifact("work.plan.md", PLAN);
  fs.mkdirSync(integrationDir(f.session), { recursive: true });

  await recordBound(f, { spec: BOUND_SPEC, plan: "work.plan.md" });

  await recordOpened(f, INTEGRATION_BASE);
};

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

  await openVerifyIntegration(f);

  const checkout = slash(fs.realpathSync(integrationDir(f.session)));

  const defaulted = await runDefaultedVerifier(f);
  assert.equal(defaulted.exit, 0, defaulted.out.summary);
  assert.deepEqual(defined(defaulted.value).warnings, [NO_CREDIT]);

  const brief = fs.readFileSync(defined(defaulted.value).briefPath, "utf-8");
  assert.ok(brief.includes(checkout), brief);
  assert.ok(brief.includes(INTEGRATION_BASE), brief);
  assert.ok(brief.includes(BOUND_SPEC), brief);
  assert.ok(brief.includes(slash(path.join(f.session, "verification", "1"))));
  assert.equal(briefRecords(f).at(-1)?.data.cycle, 1);

  const given = await runDefaultedVerifier(f, {
    base: "d".repeat(40),
    cycle: "4",
  });

  const givenBrief = fs.readFileSync(defined(given.value).briefPath, "utf-8");
  assert.ok(givenBrief.includes("d".repeat(40)));
  assert.equal(givenBrief.includes(INTEGRATION_BASE), false);
  assert.equal(briefRecords(f).at(-1)?.data.cycle, 4);
});

test("verifier values: a call with no input renders on the session defaults and states no constraints", async () => {
  const f = sessionFixture({ memory: true });

  await openVerifyIntegration(f);

  const bare = await runVerifierValues(f, undefined);
  assert.equal(bare.exit, 0, bare.out.summary);

  const brief = fs.readFileSync(defined(bare.value).briefPath, "utf-8");
  assert.ok(brief.includes(BOUND_SPEC), brief);
  assert.doesNotMatch(brief, /Constraints:/u);
  assert.equal(briefRecords(f).at(-1)?.data.cycle, 1);
});

test("verifier values: the default cycle follows the latest recorded cycle and an open re-check keeps it", async () => {
  const f = sessionFixture({ memory: true });

  await openVerifyIntegration(f);

  const cycleOf = async () => {
    const run = await runDefaultedVerifier(f);
    assert.equal(run.exit, 0, run.out.summary);
    assert.deepEqual(defined(run.value).warnings, [NO_CREDIT]);

    return briefRecords(f).at(-1)?.data.cycle;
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
});

test("verifier flags render the same brief as the JSON values", async () => {
  const f = sessionFixture({ memory: true });

  await openVerifyIntegration(f);

  const viaJson = await runVerifierValues(f, {
    constraints: "Re-check the proof.",
    cycle: "4",
    base: "d".repeat(40),
    checkoutPath: "other-checkout",
    specPath: "other.spec.md",
  });

  const viaFlags = await runVerifierValues(f, undefined, [
    "--constraints",
    "Re-check the proof.",
    "--cycle",
    "4",
    "--base",
    "d".repeat(40),
    "--checkout-path",
    "other-checkout",
    "--spec-path",
    "other.spec.md",
  ]);

  assert.equal(viaFlags.exit, 0, viaFlags.out.summary);

  const brief = briefText(defined(viaFlags.value).briefPath);

  assert.equal(brief, briefText(defined(viaJson.value).briefPath));
  assert.ok(brief.includes("other-checkout"));
});

test("verifier values: a value with neither a given value nor a record refuses before any write", async () => {
  const f = sessionFixture({ memory: true });

  const base = { checkoutPath: "checkout", base: "base", cycle: "1" };

  // No bind record: only the spec lacks a default.
  const noSpec = await runDefaultedVerifier(f, base);
  assert.equal(noSpec.exit, 1);
  assert.equal(noSpec.out.reason, "invalid-input");
  assert.match(noSpec.out.summary, /^Missing value specPath/u);
  assertNothingWrittenOrRecorded(f);

  f.artifact(BOUND_SPEC, cleanSpec(3));
  f.artifact("work.plan.md", "# Plan");

  await recordBound(f, { spec: BOUND_SPEC, plan: "work.plan.md" });

  for (const missing of ["checkoutPath", "base", "cycle"]) {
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
});
