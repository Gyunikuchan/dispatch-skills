import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode, stripBom } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { statePath, stateRel } from "../lib/session-paths.ts";
import type { RunFacts } from "./domain/diagnostics-facts.ts";
import { joinWarnings } from "./domain/format.ts";
import {
  groundingPhaseOf,
  RETRO_FIELDS,
  RETRO_FORMS,
  RETRO_REJECTIONS,
  retroObservations,
  ruleOfForm,
  shippedRule,
} from "./domain/retro-notes.ts";
import { resultFilePattern } from "./output.ts";
import { entriesOrEmpty, readStored } from "./stored-file.ts";

interface RetroRead {
  retroState: NonNullable<RunFacts["retroState"]>;
  observations?: unknown;
}

/** The note without its `rule` when its form is wrong or the shipped file lacks its heading; without a skill root only `none` stays. */
const checkedNote = (note: unknown, skillRoot: string | undefined) => {
  if (!isRecord(note) || !("rule" in note)) {
    return note;
  }

  const rule = ruleOfForm(note["rule"]);

  const readShipped = (component: string) => {
    if (skillRoot === undefined) {
      return null;
    }

    try {
      return fs.readFileSync(path.join(skillRoot, component), "utf-8");
    } catch {
      return null;
    }
  };

  if (rule !== undefined && shippedRule(rule, readShipped) !== undefined) {
    return note;
  }

  const { rule: _dropped, ...rest } = note;

  return rest;
};

export const readRetro = (file: string, skillRoot?: string): RetroRead => {
  try {
    let observations: unknown = JSON.parse(
      stripBom(fs.readFileSync(file, "utf-8"))
    );

    let retroState: RetroRead["retroState"] = "invalid";

    if (Array.isArray(observations)) {
      retroState = observations.length ? "collected" : "empty";
      observations = observations.map((note: unknown) =>
        checkedNote(note, skillRoot)
      );
    }

    return { retroState, observations };
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return { retroState: "missing" };
    }

    return {
      retroState: error instanceof SyntaxError ? "malformed" : "unreadable",
    };
  }
};

const EXPLORER_RESULT = resultFilePattern("brief", "explorer");

const RETRO_NAMED_MAX = 8;

const namedNotes = (notes: readonly string[]) => {
  const left = notes.length - RETRO_NAMED_MAX;

  return [
    ...notes.slice(0, RETRO_NAMED_MAX),
    ...(left > 0 ? [`+${left} more`] : []),
  ].join(", ");
};

// NOTE: Only a gated id is repeated, because a refused field can hold private text.
const refusedNotes = (
  rejections: ReturnType<typeof retroObservations>["rejections"]
) => {
  const named = namedNotes(
    rejections.map(
      ({ position, id, reason }) => `${id ?? `note ${position}`} (${reason})`
    )
  );

  const forms = RETRO_REJECTIONS.filter((reason) =>
    rejections.some((rejection) => rejection.reason === reason)
  ).map((reason) => `${reason}: ${RETRO_FORMS[reason]}`);

  return `Retro notes refused: ${named}. Accepted forms: ${forms.join("; ")}. Fix ${stateRel("retro.json")}, then run diagnostics render.`;
};

const missingGrounding = (
  session: string,
  values: ReturnType<typeof retroObservations>["values"]
) => {
  if (values.some((item) => groundingPhaseOf(item) !== undefined)) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the ungrounded and warning branches.
    return undefined;
  }

  const results = statePath(session, "results");
  let entries: fs.Dirent[];

  try {
    entries = entriesOrEmpty(results);
  } catch {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the unreadable and warning branches.
    return undefined;
  }

  for (const entry of entries) {
    if (!entry.isFile() || !EXPLORER_RESULT.test(entry.name)) {
      continue;
    }

    const result = readStored(path.join(results, entry.name));

    if (
      result.state === "ok" &&
      isRecord(result.value) &&
      result.value["kind"] === "map"
    ) {
      return `Map explorer brief recorded. Add a valid grounding-<phase> item to ${stateRel("retro.json")}, then run diagnostics render.`;
    }
  }

  // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the warning and ungrounded branches.
  return undefined;
};

/** The friction notes that name no rule; a grounding note needs none. */
const unruledNotes = (
  values: ReturnType<typeof retroObservations>["values"]
) => {
  const ids = values.flatMap((note) =>
    note.rule === undefined && groundingPhaseOf(note) === undefined
      ? [note.id]
      : []
  );

  return ids.length
    ? `Retro notes without a valid rule: ${namedNotes(ids)}. Accepted forms: none, or <file>.md#<heading> for a heading of a shipped Dispatch file, such as references/review-rules.md#adjudicate. Fix ${stateRel("retro.json")}, then run diagnostics render.`
    : undefined;
};

export const retroWarning = (session: string, skillRoot: string) => {
  const file = statePath(session, "retro.json");
  const { retroState, observations } = readRetro(file, skillRoot);

  if (retroState === "missing") {
    return `Host retro missing: merge retro notes into ${file} (write [] when none), then run diagnostics render.`;
  }

  if (!Array.isArray(observations)) {
    return `Host retro uncollected. Write a JSON array [{${RETRO_FIELDS.join(",")}}] to ${stateRel("retro.json")}, then run diagnostics render.`;
  }

  const { values, rejections } = retroObservations(observations);

  return joinWarnings(
    rejections.length ? refusedNotes(rejections) : undefined,
    unruledNotes(values),
    missingGrounding(session, values)
  );
};
