import { defined } from "./defined.ts";
import {
  isDetailOpen,
  isDetailWrapper,
  sectionRanges,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import type { DraftTask } from "./plan-draft.ts";
import {
  ACTION_HEADING,
  EXCLUDED_CHANGE_PATH,
  TASK_HEADING,
  excluded,
  headingPaths,
  normalizePlanPath,
  planPathKey,
  taskStructuralView,
} from "./plan-lint.ts";
import { CHANGE_NOTE, lint, PLAN_HEADINGS } from "./plan-schema.ts";
import type { ChangeAction, LintDefect, PlanChange } from "./types.ts";

const CHANGE_ACTIONS: readonly ChangeAction[] = [
  "NEW",
  "MODIFY",
  "DELETE",
  "GENERATED",
];

const TASK_FIELD =
  /^[-*+]\s+(?<cap1>Outcome|Prerequisites|Criteria):\s*(?<cap2>.*?)\s*$/iu;

const CONSTRAINT_FIELD = /^[-*+]\s+Constraints:\s*(?<cap1>.*?)\s*$/iu;
const OVERLAP_FIELD = /^[-*+]\s+Overlap:\s*(?<cap1>.*?)\s*$/iu;
const TIER_FIELD = /^[-*+]\s+Tier:\s*(?<cap1>.*?)\s*$/iu;
const MARKER_HEADING = /^####\s+\[(?<cap1>[A-Z][A-Z-]*)\]\s+\S/u;

// SECTION: Proposed changes and authored tasks

const lintNonActionEntry = (
  entry: StructuralLine,
  current: DraftTask | null,
  inHeader: boolean,
  beforeDetails: boolean,
  out: LintDefect[]
) => {
  if (/^\s*[-*+]\s+####\s+\[/u.test(entry.text)) {
    out.push(
      lint(
        "change-heading",
        entry.line,
        'Nested file entries require "- #### [ACTION] path" at task level.'
      )
    );
  }

  const marker = MARKER_HEADING.exec(entry.text)?.[1];

  if (marker !== undefined) {
    out.push(
      lint(
        "unknown-change-marker",
        entry.line,
        `Unknown change marker [${marker}]; use [NEW], [MODIFY], [DELETE], or [GENERATED].`
      )
    );
  }

  if (inHeader && current !== null) {
    readTaskHeader(current, entry, out, beforeDetails);
  }
};

const resolvedPaths = (
  entries: readonly ReturnType<typeof normalizePlanPath>[],
  current: DraftTask | null,
  malformed: boolean,
  seen: Map<DraftTask | null, Map<string, string>>,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  const paths: string[] = [];

  for (const normalized of entries) {
    if (normalized.path === null) {
      out.push(
        lint(
          "invalid-change-path",
          entry.line,
          `Invalid change path: ${normalized.reason ?? "empty"}.`
        )
      );
      continue;
    }

    // NOTE: case-insensitive filesystems make case variants one file, so they count as duplicate ownership.
    const folded = planPathKey(normalized.path);
    const owned = seen.get(current) ?? new Map<string, string>();

    seen.set(current, owned);

    const prior = owned.get(folded);

    if (prior !== undefined) {
      out.push(
        lint(
          "duplicate-change-path",
          entry.line,
          prior === normalized.path
            ? `Change path "${normalized.path}" appears more than once.`
            : `Change path "${normalized.path}" aliases "${prior}" on case-insensitive filesystems.`
        )
      );
    }

    owned.set(folded, normalized.path);

    if (EXCLUDED_CHANGE_PATH.test(normalized.path)) {
      out.push(excluded(entry.line, normalized.path));
    }

    if (current === null && !malformed) {
      out.push(
        lint(
          "task-ownership",
          entry.line,
          `Change "${normalized.path}" has no owning task; group every change under "### T<n> — <outcome title>" (reauthor component-form plans).`
        )
      );
    }

    paths.push(normalized.path);
  }

  return paths;
};

const bulletOf = (block: readonly string[], name: string) =>
  block.find((text) => /^[-*+]\s+(?<cap1>\w+):/u.exec(text)?.[1] === name);

const changeBlock = (body: readonly StructuralLine[], offset: number) => {
  const block: string[] = [];

  for (const next of body.slice(offset + 1)) {
    if (/^#{2,4}\s+/u.test(next.text)) {
      break;
    }

    if (!isDetailWrapper(next.text)) {
      block.push(next.text);
    }
  }

  return block;
};

const changeCommand = (action: ChangeAction, block: readonly string[]) => {
  if (action !== "GENERATED") {
    return null;
  }

  return (
    /^[-*+]\s+Command:\s*`(?<cap1>[^`]+)`\s*$/u
      .exec(bulletOf(block, "Command") ?? "")?.[1]
      ?.trim() ?? null
  );
};

const recordChange = (
  current: DraftTask | null,
  action: ChangeAction,
  paths: readonly string[],
  command: string | null,
  block: readonly string[],
  entry: StructuralLine,
  out: LintDefect[],
  changes: PlanChange[]
) => {
  // Only [DELETE] and [MODIFY] list several paths, so GENERATED inputs stay single-path.
  if (current !== null) {
    current.paths = [...current.paths, ...paths];

    if (action === "GENERATED") {
      current.generated = [
        ...current.generated,
        ...paths.map((path) => ({
          path,
          inputs: generatedInputs(bulletOf(block, "Inputs"), entry.line, out),
        })),
      ];
    }
  }

  const note = changeNote(block);

  for (const path of paths) {
    changes.push({ action, path, note, command, line: entry.line });
  }
};

const taskFromHeading = (
  entry: StructuralLine,
  out: LintDefect[]
): DraftTask | null => {
  const heading = TASK_HEADING.exec(entry.text);

  if (heading?.[1] === undefined || heading[2] === undefined) {
    out.push(
      lint(
        "task-heading",
        entry.line,
        'Task heading must be "### T<n> — <outcome title>".'
      )
    );

    return null;
  }

  return {
    id: heading[1],
    title: heading[2],
    summary: "",
    behaviour: [],
    constraints: [],
    line: entry.line,
    prerequisites: [],
    criteria: [],
    paths: [],
    generated: [],
    overlaps: [],
    draft: {
      prerequisitesLine: null,
      criteriaLine: null,
      summaryLine: entry.line,
      overlapLines: [],
    },
  };
};

const needsActionHeading = (
  changes: readonly PlanChange[],
  out: readonly LintDefect[]
) =>
  !changes.length &&
  !out.some(
    (item) =>
      item.code === "invalid-change-path" ||
      item.code === "unknown-change-marker" ||
      item.code === "change-heading"
  );

export const parseChanges = (
  lines: readonly StructuralLine[],
  out: LintDefect[]
) => {
  const ranges = sectionRanges(lines, PLAN_HEADINGS.changes);
  const [range] = ranges;

  if (ranges.length !== 1 || !range) {
    out.push(
      lint(
        "proposed-changes",
        null,
        "Expected exactly one ## Proposed Changes section."
      )
    );

    return { changes: [], tasks: [] };
  }

  const changes: PlanChange[] = [];
  const tasks: DraftTask[] = [];
  // Same-owner repeats are malformed; lintOverlaps classifies cross-task repeats once the task graph is known.
  const seen = new Map<DraftTask | null, Map<string, string>>();
  const body = taskStructuralView(lines).slice(range.start + 1, range.end);
  // `task` is null before the first H3 or under a malformed one; `inHeader` spans a task H3 up to its first H4.
  let task: DraftTask | null = null;
  let malformed = false;
  let inHeader = false;
  let beforeDetails = true;
  const folded = new Set<DraftTask>();

  for (const [offset, entry] of body.entries()) {
    if (task && isDetailOpen(entry.text)) {
      folded.add(task);
      beforeDetails = false;
    }

    if (isDetailWrapper(entry.text)) {
      continue;
    }

    if (/^###\s/u.test(entry.text)) {
      inHeader = true;
      beforeDetails = true;

      const nextTask = taskFromHeading(entry, out);

      if (nextTask === null) {
        task = null;
        malformed = true;

        continue;
      }

      malformed = false;
      task = nextTask;
      tasks.push(task);

      continue;
    }

    const current = task;
    const match = ACTION_HEADING.exec(entry.text);

    if (!match) {
      lintNonActionEntry(entry, current, inHeader, beforeDetails, out);

      continue;
    }

    inHeader = false;

    const action = defined(
      CHANGE_ACTIONS.find((candidate) => candidate === match[1])
    );

    const listed = headingPaths(action, match[2] ?? "");

    if ("error" in listed) {
      out.push(lint("change-heading", entry.line, listed.error));

      continue;
    }

    const paths = resolvedPaths(
      listed.paths,
      current,
      malformed,
      seen,
      entry,
      out
    );

    if (!paths.length) {
      continue;
    }

    const block = changeBlock(body, offset);
    const command = changeCommand(action, block);

    if (action === "GENERATED" && (command === null || command === "")) {
      out.push(
        lint(
          "generated-command",
          entry.line,
          'A [GENERATED] path requires a "- Command: `<generator>`" bullet.'
        )
      );
    }

    recordChange(current, action, paths, command, block, entry, out, changes);
  }

  for (const unfolded of tasks.filter((item) => !folded.has(item))) {
    out.push(
      lint(
        "unfolded-section",
        unfolded.line,
        `Task ${unfolded.id} omits its <details> Worker spec & file changes fold.`
      )
    );
  }

  if (needsActionHeading(changes, out)) {
    out.push(
      lint(
        "change-heading",
        lines[range.start]?.line ?? null,
        "Proposed Changes requires an H4 action heading."
      )
    );
  }

  return { changes, tasks };
};

const readOverlap = (
  task: DraftTask,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  const overlap = OVERLAP_FIELD.exec(entry.text);

  if (!overlap) {
    return false;
  }

  const parts = /^(?<cap1>.+?)\s+[—–-]\s+(?<cap2>\S.*)$/u.exec(
    overlap[1] ?? ""
  );

  const normalized = normalizePlanPath(parts?.[1] ?? "");

  if (parts?.[2] === undefined || normalized.path === null) {
    out.push(
      lint(
        "task-overlap",
        entry.line,
        `Task ${task.id} Overlap requires "- Overlap: <path> — <reason>".`
      )
    );

    return true;
  }

  task.overlaps = [
    ...task.overlaps,
    { path: normalized.path, reason: parts[2].trim() },
  ];
  task.draft.overlapLines.push(entry.line);

  return true;
};

const readConstraint = (
  task: DraftTask,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  const constraint = CONSTRAINT_FIELD.exec(entry.text);

  if (!constraint) {
    return false;
  }

  const value = constraint[1]?.trim() ?? "";

  if (value) {
    task.constraints.push(value);
  } else {
    out.push(
      lint(
        "task-map",
        entry.line,
        `Task ${task.id} Constraints must contain a task-specific instruction.`
      )
    );
  }

  return true;
};

const readTier = (
  task: DraftTask,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  const tier = TIER_FIELD.exec(entry.text);

  if (!tier) {
    return false;
  }

  const value = (tier[1] ?? "").trim().toLowerCase();

  if (value !== "coding" && value !== "utility") {
    out.push(
      lint(
        "task-tier",
        entry.line,
        `Task ${task.id} Tier must be "utility" or "coding", not "${tier[1]?.trim() ?? ""}".`
      )
    );
  } else if (task.tier === undefined) {
    task.tier = value;
  } else {
    out.push(
      lint(
        "task-tier",
        entry.line,
        `Task ${task.id} declares Tier more than once.`
      )
    );
  }

  return true;
};

/** Task headers accept owned constraint/overlap/tier fields folded or not; visible behaviour, tables and summaries stay before `<details>`, and Task Map fields stay outside the header. */
const readTaskHeader = (
  task: DraftTask,
  entry: StructuralLine,
  out: LintDefect[],
  beforeDetails: boolean
) => {
  if (entry.fenced || isDetailWrapper(entry.text)) {
    return;
  }

  if (
    readOverlap(task, entry, out) ||
    readConstraint(task, entry, out) ||
    readTier(task, entry, out)
  ) {
    return;
  }

  if (!beforeDetails) {
    return;
  }

  const field = TASK_FIELD.exec(entry.text);

  if (field?.[1] !== undefined) {
    out.push(
      lint(
        "task-map",
        entry.line,
        `Task ${task.id} ${field[1]} belongs in Task Map; remove this task-section field.`
      )
    );

    return;
  }

  const behaviour = /^[-*+]\s+(?<cap1>.+?)\s*$/u.exec(entry.text);

  if (behaviour?.[1] !== undefined) {
    task.behaviour.push(behaviour[1].trim());

    return;
  }

  const trimmed = entry.text.trim();

  if (trimmed.startsWith("|") || /^Text summary:\s*\S/iu.test(trimmed)) {
    return;
  }

  if (trimmed) {
    out.push(
      lint(
        "task-map",
        entry.line,
        `Task ${task.id} outcome belongs in Task Map; keep task-specific detail under Constraints or Overlap.`
      )
    );
  }
};

const generatedInputs = (
  raw: string | undefined,
  line: number,
  out: LintDefect[]
) => {
  const value = raw?.replace(/^[-*+]\s+Inputs:\s*/u, "").trim();

  if (value === undefined || value === "") {
    out.push(
      lint(
        "generated-inputs",
        line,
        'A [GENERATED] path requires a "- Inputs: <path>[, <path>...]" bullet.'
      )
    );

    return [];
  }

  return value.split(",").flatMap((item) => {
    const normalized = normalizePlanPath(item.replaceAll("`", ""));

    if (normalized.path !== null && normalized.path !== "") {
      return [normalized.path];
    }

    out.push(
      lint(
        "generated-inputs",
        line,
        `Invalid generated input "${item.trim()}": ${normalized.reason ?? "empty"}.`
      )
    );

    return [];
  });
};

/** Keep primary change detail and explicitly labelled file invariants in the owned brief. */
const changeNote = (block: readonly string[]) => {
  const labelled = block.findIndex((text) => CHANGE_NOTE.test(text));

  const continuations = (index: number) => {
    const result: string[] = [];

    for (const text of block.slice(index + 1)) {
      if (/^[-*+]\s/u.test(text) || /^\S/u.test(text)) {
        break;
      }

      if (text.trim()) {
        result.push(text);
      }
    }

    return result;
  };

  const detail =
    labelled === -1
      ? ""
      : (CHANGE_NOTE.exec(block[labelled] ?? "")?.[1] ?? "")
          .trim()
          .replace(/;$/u, "");

  const fallback = block.find(
    (text) => /^[-*+]\s+\S/u.test(text) && !/^[-*+]\s+\w+:/u.test(text)
  );

  const primary =
    labelled === -1
      ? (fallback ?? "")
          .replace(/^[-*+]\s+/u, "")
          .trim()
          .replace(/;$/u, "")
      : [detail, ...continuations(labelled)].filter(Boolean).join("\n");

  const invariants = block.flatMap((text, index) =>
    /^[-*+]\s+Invariants:/u.test(text)
      ? [text.replace(/^[-*+]\s+/u, ""), ...continuations(index)]
      : []
  );

  return [primary, ...invariants].filter(Boolean).join("\n");
};
