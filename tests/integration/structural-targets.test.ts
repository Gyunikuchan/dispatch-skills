import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { PATH_NAMES, stepReadTarget } from "../../scripts/path-bytes.ts";
import { PLATFORMS } from "../../skills/dispatch/scripts/lib/platform-registry.ts";
import { renderDispatchRules } from "../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import type { DispatchRulesRole } from "../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import {
  headingSlug,
  helpSection,
  sectionOf,
} from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import {
  KINDS,
  validateRecord,
} from "../../skills/dispatch/scripts/toolkit/records.ts";
import { defined } from "../helpers/guards.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

const skillRoot = path.join(root, "skills/dispatch");

// The largest render of the role's dispatch-rules section over every host, with diagnostics off; the skill-root prefix of its links is stripped so the figure ignores the checkout path.
const dispatchRulesBytes = (role: DispatchRulesRole) =>
  Math.max(
    ...PLATFORMS.map((platform) =>
      Buffer.byteLength(
        renderDispatchRules({
          skillRoot,
          role,
          platform,
          hostOs: "win32",
          diagnostics: false,
          utility: { launchAs: "launch: model m, effort e" },
        }).replaceAll(skillRoot, "")
      )
    )
  );

test("toolkit stays within the structural size budgets", () => {
  const files = fs
    .readdirSync(path.join(root, "skills/dispatch/scripts"), {
      recursive: true,
    })
    .map(String)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));

  const lines = files.reduce(
    (total, file) =>
      total +
      fs
        .readFileSync(path.join(root, "skills/dispatch/scripts", file), "utf-8")
        .split("\n").length -
      1,
    0
  );

  // NOTE: a raise needs a reason in the handoff; git history records each raise. The retained I01 and I02 raise, net 589 lines (77,041 to 77,630), covers the final-integration completion gate, design diagnostics aggregation, seeding with an orchestrator brief, per-criterion affected checks with the evidence index, verifier evidence and claims lint, the final-batch lite skip, the review round caches and the code review fixes; the I03 raise, net 93 lines (77,630 to 77,723), covers the `toPosixPath` helper with its imports, the writer brief spec scope with its whole-spec size limit, and the level-change coding hint; the triage-diagnostics raise, net 185 lines (77,723 to 77,908), covers the cleanup lane cap with the late-cleanup record, the verifier re-check test-file listing, the ledger and review reply refusals and salvage, the stdin flag reads and the `carryAndMerge` helper split from `prepareVerification`; the gate-cost I02 raise, net 284 lines (77,934 to 78,218), covers the test-touched predicate and the cleanup checkpoint guard, the lite note grammar parser, the skip allowlist comparator, the `--skip` entry, the hash-bound clearance and the external skipped-note refusal; the CLI-mechanics I03 raise, net 254 lines (78,218 to 78,472), covers the plan-scoped verifier assignment seeds, the inline claims checks on verification records, the stored bind hashes with every kind optional, the direct edit flags, the ledger-first spec confirm with its refusals, pre-append hash check, recorded-text gate and unbound first confirm, the `spec-status-pending` status warning and the stdout key fields; the context-pack I04 raise, net 26 lines (78,472 to 78,498), covers the `--solo` flag with its explorer blocks, the native deadline selection through `reviewPrompt` and `delegatePrompt`, the verifier mode blocks and the `lint run --confirm` hint row; the canonical-document-UX raise, net 590 lines (78,498 to 79,088), covers the shared `<details>` and subsection helpers, the unified per-round review findings renderer, the folded plan criteria and agent details parse with its fail-closed fold checks, the executive walkthrough with merge risk and verification context, and the diagnostics findings table with the end-of-tier glossary fold, after the legacy layout parsers were deleted; the native-only-wave raise, net 21 lines (79,088 to 79,109), covers the mixed-round wave trigger, the fresh attempt that carries a failed native-only slot's blocked evidence and the second-pass guard that keeps a reported native-only failure final for its call, after the no-op prompt touch was cut. No dead code remained to cut.
  const driverLocBudget = 79_109;
  assert.ok(
    lines <= driverLocBudget,
    `driver TS LOC ${lines} exceeds ${driverLocBudget} budget. Cut or consolidate first without squashing or stripping comments; a genuine new behaviour or rule may raise the budget with the reason reported in the handoff; duplicates never justify a raise.`
  );
  assert.ok(
    KINDS.length <= 15,
    `ledger kinds ${KINDS.length} exceeds 15 budget. Cut or consolidate first without squashing or stripping comments; a genuine new behaviour or rule may raise the budget with the reason reported in the handoff; duplicates never justify a raise.`
  );
  const bytes = fs.statSync(path.join(root, "skills/dispatch/SKILL.md")).size;
  assert.ok(
    bytes <= 6688,
    `SKILL.md bytes ${bytes} exceeds 6688 budget. Move branch-specific detail to references first; a genuine rule that every branch needs may raise the budget with the reason reported in the handoff, per AGENTS.md Documentation Standards; duplicates never justify a raise.`
  );
  const hostRulesBytes = dispatchRulesBytes("host");
  // NOTE: `hostRules` (printed by `session init` and `session reactivate`, copied to host.md) is the host-role dispatch-rules render, so every run reads it at cold start. The budget measures its largest render (every host on win32, diagnostics off, links stripped of the skill root); diagnostics-on text loads only when enabled.
  assert.ok(
    hostRulesBytes <= 4756,
    `hostRules ${hostRulesBytes} bytes exceed the 4756 budget. Move rules that only some hosts or branches need to the host files or references first; duplicates never justify a raise.`
  );
});

// NOTE: the raise of 485 bytes (30,320 to 30,805) covers the plan-constraint worktree setup in implement steps 2 and 3 and the approval-as-commit-instruction sentence in step 11, net of the step 7 cut; `SKILL.md` ends at its old size.
const STEP_BUDGET = 30_805;

const PLAN_AUTHORING_BUDGET = 24_364;

// Byte size of a whole reference file, or of the section under an anchor heading.
const sectionBytes = (file: string, anchor: string | null) => {
  const text = fs.readFileSync(
    path.join(root, "skills/dispatch", file),
    "utf-8"
  );

  if (anchor === null || anchor === "") {
    return Buffer.byteLength(text);
  }

  const section = sectionOf(text, anchor);
  assert.ok(section !== null, `${file}#${anchor} resolves to a heading`);

  return Buffer.byteLength(section);
};

// Bytes one Step reads cell loads: its linked file or section, or the toolkit section a help pointer prints.
const stepReadBytes = (cell: string, toolkitText: string) => {
  const step = stepReadTarget(cell);

  if (step.kind === "help") {
    const heading = helpSection(
      toolkitText.split(/\r?\n/u),
      step.heading
    )?.heading;

    assert.ok(
      heading !== undefined,
      `toolkit.md has a heading "${step.heading}"`
    );

    return sectionBytes("references/toolkit.md", headingSlug(heading));
  }

  const [ref, anchor] = step.target.split("#");

  const file = path.posix.normalize(
    path.posix.join("references/verbs", defined(ref))
  );

  return sectionBytes(file, anchor ?? null);
};

const readToolkit = () =>
  fs.readFileSync(
    path.join(root, "skills/dispatch/references/toolkit.md"),
    "utf-8"
  );

test("a help pointer counts its toolkit section", () => {
  const toolkitText = readToolkit();

  assert.equal(
    stepReadBytes("`help ledger append`", toolkitText),
    stepReadBytes("[x](../toolkit.md#ledger-append)", toolkitText)
  );
  assert.throws(() => stepReadBytes("`help no such heading`", toolkitText));
});

test("verb steps stay within the per-step byte budgets, counting help pointers by their toolkit section", () => {
  const toolkitText = readToolkit();

  const skillBytes = fs.statSync(
    path.join(root, "skills/dispatch/SKILL.md")
  ).size;

  for (const guide of PATH_NAMES) {
    const rel = `references/verbs/${guide}.md`;

    const text = fs.readFileSync(
      path.join(root, "skills/dispatch", rel),
      "utf-8"
    );

    const stepTable = text.split(/^## Step reads\s*$/mu)[1]?.split(/^## /mu)[0];
    assert.ok(
      stepTable !== undefined && stepTable !== null && stepTable !== "",
      `${rel} states its step table`
    );

    const rows = stepTable
      .split("\n")
      .filter(
        (line) =>
          line.startsWith("| ") &&
          !line.startsWith("| Step") &&
          !line.startsWith("| ---")
      );

    assert.ok(rows.length > 0, `${rel} has step rows`);

    const guideBytes = fs.statSync(
      path.join(root, "skills/dispatch", rel)
    ).size;

    for (const row of rows) {
      const cells = row
        .split("|")
        .map((cell) => cell.trim())
        .filter(Boolean);

      const step = stepReadTarget(defined(cells[1]));

      // `help <heading>` prints a toolkit section; a row never sends the reader into toolkit.md.
      assert.ok(
        step.kind === "help" ||
          !/(?:^|\/)toolkit\.md(?:#|$)/u.test(step.target),
        `${guide} step read targets toolkit.md: ${row.trim()}`
      );

      const total =
        stepReadBytes(defined(cells[1]), toolkitText) + skillBytes + guideBytes;

      assert.ok(
        total <= STEP_BUDGET,
        `${guide} step reads ${total} bytes exceed ${STEP_BUDGET}: ${row.trim()}`
      );

      if (guide === "plan") {
        assert.ok(
          total <= PLAN_AUTHORING_BUDGET,
          `plan authoring step reads ${total} bytes exceed ${PLAN_AUTHORING_BUDGET}: ${row.trim()}`
        );
      }
    }
  }
});

type FieldValue =
  | string
  | number
  | boolean
  | FieldValue[]
  | { [field: string]: FieldValue };

interface Fields {
  [field: string]: FieldValue;
}

test("ledger authority is limited to approval, exceptions and user-selected levels", () => {
  const hash = `sha256:${"a".repeat(64)}`;
  const commit = "b".repeat(40);

  const dest = { branch: "main", path: "/repo" };

  const data = new Map<string, Fields[]>(
    Object.entries({
      bind: [{ spec: "spec.md", plan: "plan.md", design: "design.md" }],
      approval: [{ spec: hash, plan: hash, design: hash }],
      confirm: [{ spec: hash }],
      level: ["low", "medium", "high", "xhigh", "max"].map((level) => ({
        level,
      })),
      waiver: [{ criterion: "SC1", reason: "User accepted the limit" }],
      "manual-complete": [
        { criterion: "SC1", evidence: "User observed the result" },
      ],
      escalation: [
        { id: "decision", state: "open", summary: "Need an intent decision" },
      ],
      ruling: [
        {
          subject: "review:finding",
          ruling: "accepted",
          fix: "proposed",
          rationale: "Verified defect",
        },
      ],
      note: [{ text: "Resume from status" }],
      edit: [
        {
          artifact: "plan",
          before: hash,
          after: hash,
          class: "non-intent",
          affects: [],
          rationale: "Clarify command",
          diffRef: "diff.md",
        },
      ],
      evidence: [
        {
          criterion: "SC1",
          commandDigest: hash,
          tree: commit,
          clean: true,
          before: commit,
          after: commit,
          exit: 0,
          path: "result.json",
        },
      ],
      writer: [
        {
          phase: "launched",
          task: "task",
          path: "/writer",
          base: { commit, taskSection: hash, seq: 0 },
        },
        { phase: "finished", task: "task", launch: 1, candidate: commit },
        { phase: "abandoned", task: "task", launch: 1, reason: "Retry" },
      ],
      integrate: [
        {
          phase: "opened",
          path: "/integration",
          branch: "session",
          base: commit,
          dest,
        },
        {
          phase: "verification",
          cycle: 1,
          outcome: "no-op",
          head: commit,
          reason: "Nothing runnable",
          open: [],
        },
        {
          phase: "final-integration",
          head: commit,
          checks: ["npm test"],
          outcome: "passed",
        },
        { phase: "started", task: "task", candidate: commit },
        { phase: "conflict", task: "task", paths: ["source.ts"] },
        { phase: "done", task: "task", commit },
        {
          phase: "abandoned",
          task: "task",
          candidate: commit,
          reason: "Retry",
        },
        { phase: "fix", commit, reason: "Review repair" },
        {
          phase: "test-cleanup",
          from: commit,
          fromTree: commit,
          to: commit,
          removed: ["SC1"],
          deleted: 1,
          merged: 0,
          trees: { SC1: commit },
        },
        {
          phase: "deliver-started",
          dest,
          from: commit,
          source: commit,
        },
        {
          phase: "delivered",
          dest,
          from: commit,
          source: commit,
        },
        { phase: "closed", reason: "Session complete" },
      ],
      focus: [
        {
          bullets: [
            { text: "Review the completion gate", evidence: "src/report.ts" },
          ],
        },
      ],
      increment: [
        { phase: "seeded", increment: "I01", sessionDir: "session" },
        { phase: "launched", increment: "I01", sessionDir: "session" },
        {
          phase: "completed",
          increment: "I01",
          sessionDir: "session",
          commit,
          walkthrough: "walkthrough.md",
        },
        {
          phase: "blocked",
          increment: "I01",
          sessionDir: "session",
          reason: "Needs a decision",
        },
      ],
    })
  );

  assert.deepEqual([...data.keys()].toSorted(), [...KINDS].toSorted());

  for (const kind of KINDS) {
    for (const value of defined(data.get(kind))) {
      // eslint-disable-next-line typescript/no-base-to-string -- fixture value is a validated string at runtime.
      const tag = String(value["phase"] ?? value["level"] ?? "record");

      const record = {
        kind,
        key: kind === "increment" ? `increment:I01:${tag}:1` : `${kind}:${tag}`,
        data: value,
      };

      const userOnly =
        ["approval", "confirm", "waiver", "manual-complete"].includes(kind) ||
        // eslint-disable-next-line typescript/no-base-to-string -- fixture value is a validated string at runtime.
        (kind === "level" && ["xhigh", "max"].includes(String(value["level"])));

      const label = record.key;
      assert.doesNotThrow(
        () =>
          validateRecord({
            ...record,
            by: "user",
            quote: "I approve this action.",
          }),
        label
      );

      if (userOnly) {
        for (const by of ["orchestrator", "tool"]) {
          assert.throws(
            () =>
              validateRecord({
                ...record,
                by,
                quote: "I approve this action.",
              }),
            { reason: "user-only" },
            `${label} rejects ${by}`
          );
        }

        for (const quote of [undefined, "", "   "]) {
          assert.throws(
            () =>
              validateRecord({
                ...record,
                by: "user",
                ...(!(quote === undefined) && { quote }),
              }),
            { reason: "user-only" },
            `${label} requires a user quote`
          );
        }
      } else {
        assert.doesNotThrow(
          () => validateRecord({ ...record, by: "orchestrator" }),
          label
        );
      }
    }
  }
});

// Split dense prose first; raise this cap only with the reason beside it.
test("reference prose lines stay within the line byte cap", () => {
  const skill = path.join(root, "skills/dispatch");

  const files = [
    "SKILL.md",
    ...fs
      .readdirSync(path.join(skill, "references"), { recursive: true })
      .map(String)
      .map((file) => `references/${file.replaceAll("\\", "/")}`)
      .filter(
        (file) =>
          file.endsWith(".md") &&
          !file.startsWith("references/readme/") &&
          file !== "references/templates/quality-bar.md"
      ),
  ];

  for (const file of files) {
    let fence: string | null = null;

    for (const [index, line] of fs
      .readFileSync(path.join(skill, file), "utf-8")
      .split(/\r?\n/u)
      .entries()) {
      const marker = /^\s*(?<g1>`{3,}|~{3,})/u.exec(line)?.[1];

      if (marker !== undefined && marker !== null && marker !== "") {
        if (fence === undefined || fence === null || fence === "") {
          fence = defined(marker[0]);
        } else if (marker.startsWith(fence)) {
          fence = null;
        }

        continue;
      }

      if (
        (fence !== undefined && fence !== null && fence !== "") ||
        /^\s*\|/u.test(line)
      ) {
        continue;
      }

      const bytes = Buffer.byteLength(line);
      assert.ok(
        bytes <= 1200,
        `${file}:${index + 1} is ${bytes} bytes; split first, else raise the cap with the reason beside it`
      );
    }
  }
});
