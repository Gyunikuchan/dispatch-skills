// The host's story file and every rule it must pass before the walkthrough shows it.
import { escapeRegExp } from "../../lib/escape-regexp.ts";
import { errorMessage } from "../../lib/fs-ext.ts";
import { isNonBlank, isRecord } from "../../lib/json.ts";
import type { JsonObject } from "../../lib/json.ts";
import type { ClaimRow } from "../claim-table.ts";
import type { DeliveredFile } from "../delivered-diff.ts";
import type { CriterionStatus } from "../evidence.ts";
import {
  CRITERION_ID_SOURCE,
  DEC_ID_SOURCE,
  DESIGN_DECISION_ID_SOURCE,
  FINDING_ID_SOURCE,
  REQ_ID_SOURCE,
  wholeWords,
} from "./ids.ts";
import { numberedRows } from "./patch.ts";
import { plural } from "./sanitize.ts";

export const STORY_WORD_LIMIT = 500;
export const UPDATE_WORD_LIMIT = 40;
export const EXCERPT_LINE_LIMIT = 25;

/** The first ideas show in full; each further one shows its title only. */
export const MAIN_IDEAS = 3;

interface Detail {
  label: string;
  text: string;
}

interface Citation {
  path: string;
  lines?: string;
  side?: "old" | "new";
  note?: string;
}

interface Idea {
  title: string;
  before: string;
  after: string;
  code: Citation[];
  proof: { refs: string[]; text: string }[];
  detail?: Detail;
}

export interface Story {
  title: string;
  outcome: string;
  why: { text: string; detail?: Detail };
  flow?: { before: string[]; after: string[] };
  ideas: Idea[];
  risks: { text: string; effect: string; detail?: Detail }[];
  undo: { text: string; detail?: Detail };
  gaps?: { ref: string; text: string }[];
  checks: {
    title: string;
    why: string;
    run?: string;
    path?: string;
    detail?: Detail;
  }[];
  /** What each follow-up changed, oldest first. */
  updates?: string[];
}

export interface StoryProblem {
  /** The part to fix, such as `ideas[1].proof`. */
  part: string;
  message: string;
}

export interface StoryFacts {
  /** The delivered diff; null when no checkout can show it, so only the story's form is judged. */
  files: readonly DeliveredFile[] | null;
  claims: readonly Pick<ClaimRow, "id">[];
  criteria: readonly Pick<CriterionStatus, "criterion" | "state">[];
  /** The exact task and claim IDs of this run, which no story text may name. */
  ids: readonly string[];
  /** The follow-ups of the work, the open one included; each needs its line. */
  followUps: number;
}

const wordCount = (text: string) => text.trim().split(/\s+/u).length;

/** The rows of the cited lines, from the one hunk that holds both ends; undefined outside the diff. */
export const excerptRows = (
  files: readonly DeliveredFile[],
  { path, lines = "", side = "new" }: Citation
) => {
  const [from, to = from] = lines.split("-").map(Number);
  const hunks = files.find((file) => file.path === path)?.hunks ?? [];

  return hunks
    .flatMap((hunk) => {
      const rows = numberedRows(hunk);
      const start = rows.findIndex((row) => row[side] === from);
      const end = rows.findIndex((row) => row[side] === to);

      return start !== -1 && end >= start ? [rows.slice(start, end + 1)] : [];
    })
    .at(0);
};

const ID_FORMS = wholeWords(
  [
    REQ_ID_SOURCE,
    DEC_ID_SOURCE,
    DESIGN_DECISION_ID_SOURCE,
    CRITERION_ID_SOURCE,
    FINDING_ID_SOURCE,
  ].join("|")
);

/** Collects every problem in one pass, with the count of the words that show before the reader expands anything. */
const storyReader = (facts: StoryFacts) => {
  const problems: StoryProblem[] = [];
  let words = 0;

  const runIds =
    facts.ids.length > 0
      ? wholeWords(facts.ids.map(escapeRegExp).join("|"))
      : undefined;

  const report = (part: string, message: string) => {
    problems.push({ part, message });
  };

  const refuseIds = (text: string, part: string) => {
    const found = [...new Set([...ID_FORMS(text), ...(runIds?.(text) ?? [])])];

    if (found.length > 0) {
      report(
        part,
        `names the internal ID ${found.join(", ")}; use plain words`
      );
    }
  };

  const object = (
    value: unknown,
    part: string,
    required: readonly string[],
    optional: readonly string[] = []
  ): JsonObject | undefined => {
    if (!isRecord(value)) {
      report(part, "must be an object");

      return undefined;
    }

    for (const key of Object.keys(value)) {
      if (!required.includes(key) && !optional.includes(key)) {
        report(part, `has the unknown key ${JSON.stringify(key)}`);
      }
    }

    for (const key of required) {
      if (value[key] === undefined) {
        report(part, `lacks ${key}`);
      }
    }

    return value;
  };

  /** An absent value is reported by `object`, so it passes here. */
  const string = (value: unknown, part: string) => {
    if (value !== undefined && !isNonBlank(value)) {
      report(part, "must be a non-blank string");
    }

    return isNonBlank(value) ? value : undefined;
  };

  /** A story text: it names no internal ID, and its words count when it shows. */
  const prose = (value: unknown, part: string, shown = true) => {
    const text = string(value, part);

    if (text !== undefined) {
      refuseIds(text, part);
      words += shown ? wordCount(text) : 0;
    }
  };

  const list = (
    value: unknown,
    part: string,
    each: (item: unknown, part: string, index: number) => void,
    { min = 1, max = Number.POSITIVE_INFINITY } = {}
  ) => {
    if (value === undefined) {
      return;
    }

    if (!Array.isArray(value) || value.length < min || value.length > max) {
      const bounds =
        max === Number.POSITIVE_INFINITY
          ? `${min} or more`
          : `${min} to ${max}`;

      report(part, `must be a list of ${bounds} entries`);

      return;
    }

    for (const [index, item] of value.entries()) {
      each(item, `${part}[${index}]`, index);
    }
  };

  const detail = (value: unknown, part: string, shown = true) => {
    if (value === undefined) {
      return;
    }

    const read = object(value, part, ["label", "text"]);
    prose(read?.["label"], `${part}.label`, shown);
    prose(read?.["text"], `${part}.text`, false);
  };

  /** A path of the delivered diff is a fact, even when it looks like an ID. */
  const locator = (value: unknown, part: string) => {
    const text = string(value, part);

    if (
      text !== undefined &&
      facts.files?.every((file) => file.path !== text) === true
    ) {
      refuseIds(text, part);
    }

    return text;
  };

  return {
    problems,
    report,
    object,
    string,
    prose,
    list,
    detail,
    locator,
    words: () => words,
  };
};

type Reader = ReturnType<typeof storyReader>;

const checkLines = (
  reader: Reader,
  citation: Citation,
  file: DeliveredFile,
  part: string
) => {
  const { lines, side = "new" } = citation;

  if (file.kind !== "text") {
    if (lines !== undefined) {
      reader.report(
        `${part}.lines`,
        `must be left out: the page shows no diff of this ${file.kind} file`
      );
    }

    return;
  }

  const range = /^(?<from>[1-9]\d*)(?:-(?<to>[1-9]\d*))?$/u.exec(
    lines ?? ""
  )?.groups;

  const from = Number(range?.["from"]);
  const to = Number(range?.["to"] ?? from);

  if (range === undefined || to < from) {
    reader.report(`${part}.lines`, 'must be "n" or "n-m"');
  } else {
    const rows = excerptRows([file], citation);

    if (rows === undefined) {
      reader.report(
        `${part}.lines`,
        `is outside the diff: no hunk holds lines ${lines} on the ${side} side`
      );
    } else if (rows.length > EXCERPT_LINE_LIMIT) {
      reader.report(
        `${part}.lines`,
        `shows ${rows.length} diff lines, removed ones included; the limit is ${EXCERPT_LINE_LIMIT}`
      );
    } else if (rows.every((row) => row.mark === " ")) {
      reader.report(`${part}.lines`, "holds no changed line");
    }
  }
};

const checkCitation = (
  reader: Reader,
  value: unknown,
  files: StoryFacts["files"],
  part: string,
  shown: boolean
) => {
  const read = reader.object(value, part, ["path"], ["lines", "side", "note"]);

  if (!read) {
    return;
  }

  const name = reader.locator(read["path"], `${part}.path`);
  const lines = reader.string(read["lines"], `${part}.lines`);
  const { side } = read;
  reader.prose(read["note"], `${part}.note`, shown);

  if (side !== undefined && side !== "old" && side !== "new") {
    reader.report(`${part}.side`, 'must be "old" or "new"');

    return;
  }

  if (files === null || name === undefined) {
    return;
  }

  const file = files.find((entry) => entry.path === name);

  if (!file) {
    reader.report(`${part}.path`, "is not a file of the delivered diff");

    return;
  }

  checkLines(
    reader,
    {
      path: name,
      ...(lines !== undefined && { lines }),
      ...(side !== undefined && { side }),
    },
    file,
    part
  );
};

/** A claim ID wins over a criterion ID; a missing criterion proves nothing. */
const checkRef = (
  reader: Reader,
  value: unknown,
  facts: StoryFacts,
  part: string,
  proves: boolean
) => {
  const ref = reader.string(value, part);

  if (
    ref === undefined ||
    facts.files === null ||
    facts.claims.some((claim) => claim.id === ref)
  ) {
    return;
  }

  const criterion = facts.criteria.find((row) => row.criterion === ref);

  if (!criterion) {
    reader.report(part, `${JSON.stringify(ref)} is no recorded proof`);
  } else if (proves && criterion.state === "missing") {
    reader.report(part, `${ref} has no recorded proof yet`);
  }
};

const checkIdea = (
  reader: Reader,
  value: unknown,
  facts: StoryFacts,
  part: string,
  main: boolean
) => {
  const idea = reader.object(
    value,
    part,
    ["title", "before", "after", "code", "proof"],
    ["detail"]
  );

  if (!idea) {
    return;
  }

  reader.prose(idea["title"], `${part}.title`);
  reader.prose(idea["before"], `${part}.before`, main);
  reader.prose(idea["after"], `${part}.after`, main);
  reader.detail(idea["detail"], `${part}.detail`, main);

  reader.list(
    idea["code"],
    `${part}.code`,
    (item, at) => {
      checkCitation(reader, item, facts.files, at, main);
    },
    { min: facts.files !== null && facts.files.length > 0 ? 1 : 0 }
  );

  reader.list(idea["proof"], `${part}.proof`, (item, at) => {
    const proof = reader.object(item, at, ["refs", "text"]);

    reader.list(proof?.["refs"], `${at}.refs`, (ref, refAt) => {
      checkRef(reader, ref, facts, refAt, true);
    });

    reader.prose(proof?.["text"], `${at}.text`, main);
  });
};

/** The lines stay out of the word limit of the story, because their number grows with the follow-ups. */
const checkUpdates = (reader: Reader, value: unknown, followUps: number) => {
  const lines: unknown[] = Array.isArray(value) ? value : [];

  if (
    lines.length !== followUps ||
    (value !== undefined && !Array.isArray(value))
  ) {
    reader.report(
      "updates",
      `must be a list of ${plural(followUps, "line")}, one for each update since the first version, oldest first`
    );
  }

  for (const [index, line] of lines.entries()) {
    const part = `updates[${index}]`;
    reader.prose(line, part, false);

    if (isNonBlank(line) && wordCount(line) > UPDATE_WORD_LIMIT) {
      reader.report(
        part,
        `has ${wordCount(line)} words; the limit is ${UPDATE_WORD_LIMIT}`
      );
    }
  }
};

const checkParts = (reader: Reader, value: unknown, facts: StoryFacts) => {
  const story = reader.object(
    value,
    "story",
    ["title", "outcome", "why", "ideas", "risks", "undo", "checks"],
    ["flow", "gaps", "updates"]
  );

  if (!story) {
    return;
  }

  reader.prose(story["title"], "title");
  reader.prose(story["outcome"], "outcome");

  if (story["why"] !== undefined) {
    const why = reader.object(story["why"], "why", ["text"], ["detail"]);
    reader.prose(why?.["text"], "why.text");
    reader.detail(why?.["detail"], "why.detail");
  }

  if (story["flow"] !== undefined) {
    const flow = reader.object(story["flow"], "flow", ["before", "after"]);

    for (const side of ["before", "after"]) {
      reader.list(flow?.[side], `flow.${side}`, (step, at) => {
        reader.prose(step, at);
      });
    }
  }

  reader.list(story["ideas"], "ideas", (idea, at, index) => {
    checkIdea(reader, idea, facts, at, index < MAIN_IDEAS);
  });

  reader.list(story["risks"], "risks", (item, at) => {
    const risk = reader.object(item, at, ["text", "effect"], ["detail"]);
    reader.prose(risk?.["text"], `${at}.text`);
    reader.prose(risk?.["effect"], `${at}.effect`);
    reader.detail(risk?.["detail"], `${at}.detail`);
  });

  if (story["undo"] !== undefined) {
    const undo = reader.object(story["undo"], "undo", ["text"], ["detail"]);
    reader.prose(undo?.["text"], "undo.text");
    reader.detail(undo?.["detail"], "undo.detail");
  }

  reader.list(
    story["gaps"],
    "gaps",
    (item, at) => {
      const gap = reader.object(item, at, ["ref", "text"]);
      checkRef(reader, gap?.["ref"], facts, `${at}.ref`, false);
      reader.prose(gap?.["text"], `${at}.text`);
    },
    { min: 0 }
  );

  reader.list(
    story["checks"],
    "checks",
    (item, at) => {
      const check = reader.object(
        item,
        at,
        ["title", "why"],
        ["run", "path", "detail"]
      );

      reader.prose(check?.["title"], `${at}.title`);
      reader.prose(check?.["why"], `${at}.why`);
      reader.prose(check?.["run"], `${at}.run`);
      reader.locator(check?.["path"], `${at}.path`);
      reader.detail(check?.["detail"], `${at}.detail`);

      if (check?.["run"] !== undefined && check["path"] !== undefined) {
        reader.report(at, "takes run or path, not both");
      }
    },
    { max: 3 }
  );

  checkUpdates(reader, story["updates"], facts.followUps);
};

export const checkStory = (
  source: string,
  facts: StoryFacts
): { story: Story } | { problems: StoryProblem[] } => {
  let value: unknown;

  try {
    value = JSON.parse(source);
  } catch (error) {
    return { problems: [{ part: "story", message: errorMessage(error) }] };
  }

  const reader = storyReader(facts);
  checkParts(reader, value, facts);
  const words = reader.words();

  if (words > STORY_WORD_LIMIT) {
    reader.report(
      "story",
      `shows ${words} words; the limit is ${STORY_WORD_LIMIT}, so shorten it or move text into a detail`
    );
  }

  if (reader.problems.length > 0) {
    return { problems: reader.problems };
  }

  // SAFETY: no problem means that every part above has its stated shape.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return { story: value as Story };
};
