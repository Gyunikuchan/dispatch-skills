import type { LintDefect } from "./document-lint.ts";
import {
  isDetailOpen,
  isDetailWrapper,
  sectionRanges,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import { normalizePlanPath, planPathKey } from "./plan-paths.ts";
import { lint, PLAN_HEADINGS, TASK_HEADING } from "./plan-schema.ts";
import { CHANGE_ACTIONS } from "./types.ts";
import type {
  ChangeAction,
  PlanChange,
  TaskSection,
  TaskTier,
} from "./types.ts";

const ACTION_HEADING = new RegExp(
  String.raw`^####\s+\[(?<cap1>${CHANGE_ACTIONS.join("|")})\]\s+(?<cap2>.+?)\s*$`,
  "u"
);

const MARKER_HEADING = /^####\s+\[(?<cap1>[A-Z][A-Z-]*)\]\s+\S/u;

const EXCLUDED_CHANGE_PATH = /^(?:\.git|\.scratch)(?:\/|$)/u;

/** A `Changes:` or `Purpose:` note bullet of a change entry. */
const CHANGE_NOTE = /^[-*+]\s+(?:Changes|Purpose):[ \t]*(?<cap1>.*)$/u;

/** The fields that a task header owns. */
const HEADER_FIELD =
  /^[-*+]\s+(?<cap1>Constraints|Overlap|Tier):\s*(?<cap2>.*?)\s*$/iu;

/** The fields that the Task Map owns. */
const MAP_FIELD = /^[-*+]\s+(?<cap1>Outcome|Prerequisites|Criteria):/iu;

const LISTED_PATH = /^(?<cap1>`[^`]+`|[^\s,`]+)\s*,\s*/u;

// SECTION: Change entries

/** Paths named by a change heading; only [DELETE] and [MODIFY] may group comma-separated paths, each bare or backticked. */
const headingPaths = (action: ChangeAction, text: string) => {
  const parts: string[] = [];
  let rest = text.trim();

  // A comma ends a path only directly after it, so a trailing note after the last path may hold commas.
  for (
    let match = LISTED_PATH.exec(rest);
    match;
    match = LISTED_PATH.exec(rest)
  ) {
    parts.push(match[1] ?? "");
    rest = rest.slice(match[0].length);
  }

  parts.push(rest);

  if (parts.length > 1 && action !== "DELETE" && action !== "MODIFY") {
    return {
      error: `List one path per [${action}] heading; only [DELETE] and [MODIFY] may group comma-separated paths. Split "${text.trim()}".`,
    };
  }

  return { paths: parts.map((part) => normalizePlanPath(part)) };
};

const lintMarkers = (entry: StructuralLine, out: LintDefect[]) => {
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
        `Unknown change marker [${marker}]; use ${CHANGE_ACTIONS.slice(0, -1)
          .map((action) => `[${action}]`)
          .join(", ")}, or [${CHANGE_ACTIONS.at(-1)}].`
      )
    );
  }
};

/** The valid paths of one heading; `owned` holds the task's earlier paths by key, because case-insensitive filesystems make case variants one file. */
const entryPaths = (
  listed: readonly ReturnType<typeof normalizePlanPath>[],
  owned: Map<string, string>,
  line: number,
  out: LintDefect[]
) =>
  listed.flatMap(({ path, reason }) => {
    if (path === null) {
      out.push(
        lint("invalid-change-path", line, `Invalid change path: ${reason}.`)
      );

      return [];
    }

    const key = planPathKey(path);
    const prior = owned.get(key);

    if (prior !== undefined) {
      out.push(
        lint(
          "duplicate-change-path",
          line,
          prior === path
            ? `Change path "${path}" appears more than once.`
            : `Change path "${path}" aliases "${prior}" on case-insensitive filesystems.`
        )
      );
    }

    owned.set(key, path);

    if (EXCLUDED_CHANGE_PATH.test(path)) {
      out.push(
        lint(
          "change-path-excluded",
          line,
          `Change path "${path}" is under .git/ or .scratch/; implementation never writes there.`
        )
      );
    }

    return [path];
  });

const generatedInputs = (
  raw: string | undefined,
  line: number,
  out: LintDefect[]
) => {
  const value = raw?.replace(/^[-*+]\s+Inputs:\s*/u, "").trim() ?? "";

  if (value === "") {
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
    const { path, reason } = normalizePlanPath(item.replaceAll("`", ""));

    if (path !== null) {
      return [path];
    }

    out.push(
      lint(
        "generated-inputs",
        line,
        `Invalid generated input "${item.trim()}": ${reason}.`
      )
    );

    return [];
  });
};

/** The generator and inputs of a [GENERATED] entry. */
const generator = (
  block: readonly StructuralLine[],
  line: number,
  out: LintDefect[]
) => {
  const bullet = (name: string) =>
    block.find(({ text }) => /^[-*+]\s+(?<cap1>\w+):/u.exec(text)?.[1] === name)
      ?.text;

  const command = /^[-*+]\s+Command:\s*`(?<cap1>[^`]+)`\s*$/u
    .exec(bullet("Command") ?? "")?.[1]
    ?.trim();

  if (command === undefined || command === "") {
    out.push(
      lint(
        "generated-command",
        line,
        'A [GENERATED] path requires a "- Command: `<generator>`" bullet.'
      )
    );
  }

  return {
    command: command ?? null,
    inputs: generatedInputs(bullet("Inputs"), line, out),
  };
};

/** The primary detail of a change and its labelled invariants, with their code fences: a changed one makes the task's launch stale. */
const changeNote = (block: readonly StructuralLine[]) => {
  const labelled = block.findIndex(({ text }) => CHANGE_NOTE.test(text));

  const continuations = (index: number) => {
    const result: string[] = [];

    for (const { fenced, original, text } of block.slice(index + 1)) {
      if (/^\S/u.test(text)) {
        break;
      }

      const kept = fenced ? original : text;

      if (kept.trim()) {
        result.push(kept);
      }
    }

    return result;
  };

  const detail =
    labelled === -1
      ? ""
      : (CHANGE_NOTE.exec(block[labelled]?.text ?? "")?.[1] ?? "")
          .trim()
          .replace(/;$/u, "");

  const fallback = block.find(
    ({ text }) => /^[-*+]\s+\S/u.test(text) && !/^[-*+]\s+\w+:/u.test(text)
  );

  const primary =
    labelled === -1
      ? (fallback?.text ?? "")
          .replace(/^[-*+]\s+/u, "")
          .trim()
          .replace(/;$/u, "")
      : [detail, ...continuations(labelled)].filter(Boolean).join("\n");

  const invariants = block.flatMap(({ text }, index) =>
    /^[-*+]\s+Invariants:/u.test(text)
      ? [text.replace(/^[-*+]\s+/u, ""), ...continuations(index)]
      : []
  );

  return [primary, ...invariants].filter(Boolean).join("\n");
};

const parseEntries = (
  body: readonly StructuralLine[],
  task: string,
  out: LintDefect[]
) => {
  const entries = body.filter(({ text }) => !isDetailWrapper(text));
  const changes: PlanChange[] = [];
  const owned = new Map<string, string>();

  for (const [index, entry] of entries.entries()) {
    const { text, line } = entry;
    const heading = ACTION_HEADING.exec(text);

    const action = CHANGE_ACTIONS.find(
      (candidate) => candidate === heading?.[1]
    );

    if (action === undefined) {
      lintMarkers(entry, out);
      continue;
    }

    const listed = headingPaths(action, heading?.[2] ?? "");

    if ("error" in listed) {
      out.push(lint("change-heading", line, listed.error));
      continue;
    }

    const paths = entryPaths(listed.paths, owned, line, out);

    if (!paths.length) {
      continue;
    }

    const end = entries.findIndex(
      (later, at) => at > index && /^####\s/u.test(later.text)
    );

    const block = entries.slice(index + 1, end === -1 ? undefined : end);

    const generated =
      action === "GENERATED"
        ? generator(block, line, out)
        : { command: null, inputs: [] };

    const note = changeNote(block);

    changes.push(
      ...paths.map((path) => ({ action, path, task, note, ...generated, line }))
    );
  }

  return changes;
};

// SECTION: Task sections

const readOverlap = (
  id: string,
  value: string,
  line: number,
  out: LintDefect[]
) => {
  const parts = /^(?<cap1>.+?)\s+[—–-]\s+(?<cap2>\S.*)$/u.exec(value);
  const { path } = normalizePlanPath(parts?.[1] ?? "");
  const reason = parts?.[2]?.trim();

  if (reason === undefined || path === null) {
    out.push(
      lint(
        "task-overlap",
        line,
        `Task ${id} Overlap requires "- Overlap: <path> — <reason>".`
      )
    );

    return [];
  }

  return [{ path, reason, line }];
};

const readTier = (
  id: string,
  text: string,
  declared: TaskTier | undefined,
  line: number,
  out: LintDefect[]
) => {
  const value = text.toLowerCase();
  const tier = value === "coding" || value === "utility" ? value : undefined;

  if (tier === undefined) {
    out.push(
      lint(
        "task-tier",
        line,
        `Task ${id} Tier must be "utility" or "coding", not "${text}".`
      )
    );
  } else if (declared !== undefined) {
    out.push(
      lint("task-tier", line, `Task ${id} declares Tier more than once.`)
    );
  }

  return declared ?? tier;
};

/** A task header accepts its own fields folded or not; behaviour bullets, tables and text summaries stay before `<details>`, and the Task Map owns the rest. */
const parseHeader = (
  id: string,
  entries: readonly StructuralLine[],
  out: LintDefect[]
) => {
  const behaviour: string[] = [];
  const constraints: string[] = [];
  const overlaps: TaskSection["overlaps"][number][] = [];
  let tier: TaskTier | undefined;
  let folded = false;

  for (const entry of entries) {
    const { text, line } = entry;

    if (isDetailWrapper(text)) {
      folded ||= isDetailOpen(text);
      continue;
    }

    lintMarkers(entry, out);

    const field = HEADER_FIELD.exec(text);
    const value = field?.[2] ?? "";

    switch ((field?.[1] ?? "").toLowerCase()) {
      case "overlap": {
        overlaps.push(...readOverlap(id, value, line, out));
        break;
      }

      case "tier": {
        tier = readTier(id, value, tier, line, out);
        break;
      }

      case "constraints": {
        if (value) {
          constraints.push(value);
        } else {
          out.push(
            lint(
              "task-map",
              line,
              `Task ${id} Constraints must contain a task-specific instruction.`
            )
          );
        }

        break;
      }

      default: {
        if (!folded) {
          behaviour.push(...readBehaviour(id, entry, out));
        }
      }
    }
  }

  return {
    behaviour,
    constraints,
    overlaps,
    ...(tier !== undefined && { tier }),
  };
};

const readBehaviour = (
  id: string,
  { text, line }: StructuralLine,
  out: LintDefect[]
) => {
  const misplaced = MAP_FIELD.exec(text)?.[1];

  if (misplaced !== undefined) {
    out.push(
      lint(
        "task-map",
        line,
        `Task ${id} ${misplaced} belongs in Task Map; remove this task-section field.`
      )
    );

    return [];
  }

  const bullet = /^[-*+]\s+(?<cap1>.+?)\s*$/u.exec(text)?.[1];

  if (bullet !== undefined) {
    return [bullet];
  }

  const trimmed = text.trim();

  if (
    trimmed &&
    !trimmed.startsWith("|") &&
    !/^Text summary:\s*\S/iu.test(trimmed)
  ) {
    out.push(
      lint(
        "task-map",
        line,
        `Task ${id} outcome belongs in Task Map; keep task-specific detail under Constraints or Overlap.`
      )
    );
  }

  return [];
};

/** Lifts the change entries that a task lists as bullets, with their details, to the top level. */
const unnested = (entries: readonly StructuralLine[]) => {
  let nested = false;

  return entries.map((entry) => {
    const { text } = entry;

    if (/^- ####\s+\[/u.test(text)) {
      nested = true;

      return { ...entry, text: text.slice(2) };
    }

    nested &&= !/^####\s/u.test(text);

    return nested && (/^ {2}[-*+]\s/u.test(text) || /^ {4,}\S/u.test(text))
      ? { ...entry, text: text.slice(2) }
      : entry;
  });
};

const parseSection = (
  heading: StructuralLine,
  body: readonly StructuralLine[],
  out: LintDefect[]
) => {
  const match = TASK_HEADING.exec(heading.text);
  const id = match?.[1];
  const title = match?.[2];

  if (id === undefined || title === undefined) {
    out.push(
      lint(
        "task-heading",
        heading.line,
        'Task heading must be "### T<n> — <outcome title>".'
      )
    );

    return null;
  }

  const entries = unnested(body);
  const first = entries.findIndex(({ text }) => ACTION_HEADING.test(text));
  const start = first === -1 ? entries.length : first;
  const header = parseHeader(id, entries.slice(0, start), out);

  const changes = parseEntries(entries.slice(start), id, out);

  if (!body.some(({ text }) => isDetailOpen(text))) {
    out.push(
      lint(
        "unfolded-section",
        heading.line,
        `Task ${id} omits its <details> Worker spec & file changes fold.`
      )
    );
  }

  const section: TaskSection = {
    id,
    title,
    line: heading.line,
    ...header,
    paths: changes.map(({ path }) => path),
    source: [heading, ...body]
      .map(({ original }) => original)
      .join("\n")
      .trim(),
  };

  return { section, changes };
};

/** The task sections of `## Proposed Changes` in authored order, and the changes they list. */
export const parseChanges = (
  lines: readonly StructuralLine[],
  out: LintDefect[]
) => {
  const sections: TaskSection[] = [];
  const changes: PlanChange[] = [];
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

    return { sections, changes };
  }

  const found = out.length;
  const loose: StructuralLine[] = [];

  const blocks: { heading: StructuralLine; body: StructuralLine[] }[] = [];

  for (const entry of lines.slice(range.start + 1, range.end)) {
    if (/^###\s/u.test(entry.text)) {
      blocks.push({ heading: entry, body: [] });
    } else {
      (blocks.at(-1)?.body ?? loose).push(entry);
    }
  }

  const unowned = parseEntries(loose, "", out);

  for (const { path, line } of unowned) {
    out.push(
      lint(
        "task-ownership",
        line,
        `Change "${path}" has no owning task; group every change under "### T<n> — <outcome title>".`
      )
    );
  }

  for (const { heading, body } of blocks) {
    const parsed = parseSection(heading, body, out);

    if (parsed === null) {
      unowned.push(...parseEntries(body, "", out));
    } else {
      sections.push(parsed.section);
      changes.push(...parsed.changes);
    }
  }

  if (
    !changes.length &&
    !unowned.length &&
    !out
      .slice(found)
      .some(({ code }) =>
        [
          "invalid-change-path",
          "unknown-change-marker",
          "change-heading",
        ].includes(code)
      )
  ) {
    out.push(
      lint(
        "change-heading",
        lines[range.start]?.line ?? null,
        "Proposed Changes requires an H4 action heading."
      )
    );
  }

  return { sections, changes };
};
