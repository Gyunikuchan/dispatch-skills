import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { PATH_NAMES, stepReadTarget } from "../../scripts/path-bytes.ts";
import { PLATFORMS } from "../../skills/dispatch/scripts/lib/platform-registry.ts";
import { stripGeneratedMarkers } from "../../skills/dispatch/scripts/toolkit/contracts.ts";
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

  // NOTE: a raise needs a reason in the handoff; git history records each raise and reset. The figure equals the measured line count: the prompt slicer reads comment anchors, so its per-rule lookups are gone, and dead guards, repeated branches and one unused export left the toolkit to pay for the design resume rows; one lookup of a failure report by attempt, one reader of repository notes, one commit step, one shared optional-file read and one roster helper pair pay for the review-prompt and lite-note rules; the stored lane attempt states with waves up to `write-concurrency`, the confirmed `--lane-failed` close, the refusal and recovery of an unreadable lane manifest, the open lanes on resume, the direct verifier flags, the no-credit warning, the claims carried from a lost lead (a row with a missing evidence file is dropped, a reused row ID warns), every report of a cycle kept and the corrections lint then raise it, and one transcript row reader pays part of that, as does the removed brace scan, against late spec edits that reach a seeded increment, dirty check runs and inspection rulings that refuse early, malformed review subjects and corrupt-record causes that the refusals name, open review steps that the plan route reports and an ignored folder that cleanup lists as one path. The optional verifier constraints, the utility context-limit slot, the wider verifier quality slice and the stage helper that attributes every verifier-lead turn to verification then add 22 net lines. The per-task `Tier:` parse with its `task-tier` defect and the utility writer launch with its early refusal then add 66 lines. The failed launch that names its session and the voice handoff that resumes it on the next model in the array then add 18 net lines, and the `launch-error` class that lets a thrown handoff pass the session on adds 14. The diagnostics accuracy work then adds 943 net lines: usage counted once across design and increment runs, agent, role and tier attribution with advisor groups, every cost driver ranked by agent, reviewer yield per model and effort over run-unique issues with attempts and alternate tags merged across runs and generations, one critical-slot computation, and five reconciliation checks. The fix that leaves a rendering conversation's host row out when it owns no capture and the fix that refuses an unreadable verification spec path then add 6 net lines. Keeping OpenCode session usage beside an unrecorded step, with a named coverage reason and lower-bound turn and tool counts, then adds 94 net lines. Filling the scratch-folder path into the writer and test-cleanup briefs then adds 4 lines. Creating that folder with each session then adds 2 lines. The early wrap-up of a slow review voice, the screened diff packet in review prompts and the session resume of confirmation-only rounds then add 988 net lines. The session read of a launch whose output was cut, named by the adapter, resumed or preset session id, then adds 12 net lines. Counting each reviewer reply for the Raised and Rounds yield cells and giving the Role, Tier and Stage tables one column set with a Coverage cell and one measured-count wording then adds 105 net lines. Clearing lite-review debt only by the commits that a note names, asking a lite brief about every owed fix on both routes and blocking on owed code fixes before the proof gates then add 213 net lines. Letting resume and delivery follow the overlapped order, with the late-fix window starting at the tested head and a verifier-out predicate, then adds 36 net lines. Moving a native-only slot on after a JSON blocked reply then adds 13 net lines. The `--tier coding` escalation that a launch record stores, the superseding record of a rerun and the abandon snapshot of committed work then add 55 net lines. The writer brief blocks that quote the cited spec sections and the scope map entries, with the one map-entry reader that the lint shares, then add 154 net lines. The shared lint gate that `bind`, briefed creates and review rounds use with their returned warnings, the carry of an inspection by every path its criterion names and the `untouched` writer flag then add 187 net lines. Passing a sourced `inspected` row that names no REQ, so a host verification proved by reading can pass, then adds 3 lines. The cache-rebuild tally and its priced parts, the seeded orchestrator launch record, one `Cost drivers` row per agent and the ranked findings that merge their causes and state what is at stake, with the H13 rebuild finding, then add 980 net lines. The doctor utility reading budget then adds 7 lines. The refused-note warning, with one accepted form per refusal reason and one refusal entry per note, then adds 58 net lines. The friction request of the writer, explorer and verifier lead reply lists, with its one helper, then adds 12 net lines.
  const driverLocBudget = 83_189;
  assert.ok(
    lines <= driverLocBudget,
    `driver TS LOC ${lines} exceeds ${driverLocBudget} budget. Cut or consolidate first without squashing or stripping comments; a genuine new behaviour or rule may raise the budget with the reason reported in the handoff; duplicates never justify a raise.`
  );
  assert.ok(
    KINDS.length <= 15,
    `ledger kinds ${KINDS.length} exceeds 15 budget. Cut or consolidate first without squashing or stripping comments; a genuine new behaviour or rule may raise the budget with the reason reported in the handoff; duplicates never justify a raise.`
  );
  // NOTE: a raise needs a reason in the handoff. `SKILL.md` holds one routing table that names each role's tier and no HTML comment; the figure equals its measured size after the table merge and the fallback moved to `hostRules`. The routing table's Work cells state each tier's test before its examples, which adds 84 bytes.
  const bytes = fs.statSync(path.join(root, "skills/dispatch/SKILL.md")).size;
  assert.ok(
    bytes <= 6649,
    `SKILL.md bytes ${bytes} exceeds 6649 budget. Move branch-specific detail to references first; a genuine rule that every branch needs may raise the budget with the reason reported in the handoff, per AGENTS.md Documentation Standards; duplicates never justify a raise.`
  );
  const hostRulesBytes = dispatchRulesBytes("host");
  // NOTE: `hostRules` (printed by `session init` and `session reactivate`, copied to host.md) is the host-role dispatch-rules render, so every run reads it at cold start. The budget measures its largest render (every host on win32, diagnostics off, links stripped of the skill root); diagnostics-on text loads only when enabled. The figure holds the verifier lead bullet in the write-boundary list, which every host must know to bound the lead, the two writer tiers, one shared subagent-brief rule and the cannot-launch fallback, which moved here from `SKILL.md` so every host reads it, and the utility worker's allowance to run an `inspect` scenario's toolkit commands on a disposable session copy, which every host must know to bound that worker. The rule that names the session scratch folder for temporary files then adds its bytes, because every host creates such files and assigns the folder.
  assert.ok(
    hostRulesBytes <= 5179,
    `hostRules ${hostRulesBytes} bytes exceed the 5179 budget. Move rules that only some hosts or branches need to the host files or references first; duplicates never justify a raise.`
  );
});

// NOTE: the figure equals the largest measured step read: `SKILL.md`, the guide and the section or help text one Step reads cell loads; the implement guide holds the plan-constraint worktree setup and the approval-as-commit-instruction sentence. The writer reply-as-completion rule, the bounded delta read and the utility-worker production of `inspect` artifacts then raise it, as do the overlapped verification and review order and the named-commit lite rule. The utility escalation rule in step 4 then raises it. The bind lint in step 1, the same-turn creates in step 3, the untouched-writer recovery and the carry rule by named path in the `worktree deliver` help then raise it. The routing table's Work cells then raise it by 84 bytes. The leaner `help` sections then lower it, and the help-rule replacements in `SKILL.md` lower it by 10 bytes; the withdrawn-write clause in the `worktree deliver` help adds 50.
const STEP_BUDGET = 31_040;

// NOTE: the figure equals the largest measured plan authoring step read; the utility-task rule, the aggregate-check rule and the batch locus-read note raise it. The routing table's Work cells then raise it by 26 bytes, and the help-rule replacements lower it by 10 bytes to the measured 24,777.
const PLAN_AUTHORING_BUDGET = 24_777;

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

// NOTE: the prose rule alone let the file double, so one ceiling holds every section that `help` serves; a `##` group prints all its sections and is exempt.
const HELP_SECTION_CEILING = 8192;

test("every help section stays within the section ceiling", () => {
  const lines = stripGeneratedMarkers(readToolkit()).split(/\r?\n/u);

  const over = lines
    .filter((line) => line.startsWith("### "))
    .flatMap((line) => {
      const heading = line.slice("### ".length);

      const bytes = Buffer.byteLength(
        defined(helpSection(lines, heading)).text
      );

      return bytes > HELP_SECTION_CEILING ? [`### ${heading}: ${bytes} B`] : [];
    });

  assert.deepEqual(
    over,
    [],
    `help sections exceed ${HELP_SECTION_CEILING} B: ${over.join(", ")}; keep only what a caller needs to choose the call, supply a value, read a result or act on a refusal, and ask the user for a ceiling decision when the kept details still do not fit`
  );
});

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
          subject: "review:plan-work.plan:R1-F001",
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
          command: "npm test",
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
          deleted: 1,
          merged: 0,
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
          file !== "references/templates/quality-bar.md" &&
          file !== "references/quality-bar.md"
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
