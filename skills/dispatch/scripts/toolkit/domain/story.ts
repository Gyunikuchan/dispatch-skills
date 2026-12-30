// The host's story file and every rule it must pass before the walkthrough shows it.
import { escapeRegExp } from "../../lib/escape-regexp.ts";
import { errorMessage } from "../../lib/fs-ext.ts";
import { isNonBlank, isRecord } from "../../lib/json.ts";
import type { JsonObject } from "../../lib/json.ts";
import { joinWarnings } from "./format.ts";
import {
  CONTRACT_CRITERION,
  CRITERION_ID_SOURCE,
  CYCLE_ENTRY_SOURCE,
  DEC_ID_SOURCE,
  DESIGN_DECISION_ID_SOURCE,
  FINDING_ID_SOURCE,
  REQ_ID_SOURCE,
} from "./ids.ts";
import { numberedRows } from "./patch.ts";
import type { DeliveredFile } from "./patch.ts";
import { atOrBelow } from "./plan-paths.ts";
import { plural } from "./sanitize.ts";
import type { ClaimRow, CriterionStatus } from "./types.ts";

export const STORY_WORD_LIMIT = 500;
export const UPDATE_WORD_LIMIT = 40;
const EXCERPT_LINE_LIMIT = 25;
const UNCOVERED_SHOWN = 3;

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
  /** Without `text` the page prints each cited record itself. */
  proof: { refs: string[]; text?: string }[];
  diagram?: DiagramRow[];
  detail?: Detail;
}

export interface DiagramRow {
  name?: string;
  /** A list holds parts that stand side by side in one step. */
  steps: (string | string[])[];
}

interface Gap {
  ref: string;
  text: string;
}

export interface Story {
  title: string;
  outcome: string;
  why: { text: string; detail?: Detail };
  diagram?: DiagramRow[];
  ideas: Idea[];
  risks: { text: string; effect: string; detail?: Detail }[];
  undo: { text: string; detail?: Detail };
  gaps?: Gap[];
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

/** The records that a story reference can name. */
interface ProofRecords {
  claims: readonly Pick<ClaimRow, "id" | "claim" | "action" | "observed">[];
  criteria: readonly (Pick<CriterionStatus, "criterion" | "state"> & {
    title?: string;
  })[];
}

export interface StoryFacts extends ProofRecords {
  /** The delivered diff; null when no checkout can show it, so only the story's form is judged. */
  files: readonly DeliveredFile[] | null;
  /** The exact task, claim, issue and concern IDs of this run, which no story text may name. */
  ids: readonly string[];
  /** The follow-ups of the work, the open one included; each needs its line. */
  followUps: number;
  /** The delivered test files of the work, deleted ones left out. */
  testFiles: readonly string[];
  /** Those among `testFiles` that a follow-up changed. */
  followUpTests: readonly string[];
}

const wordCount = (text: string) => text.trim().split(/\s+/u).length;

export type PartMark = "new" | "gone";

/** A diagram part without its mark; a sign with no space after it, as in `--flag`, is text. */
export const markedPart = (part: string): { text: string; mark?: PartMark } => {
  const sign = /^[+-] /u.exec(part)?.[0];

  return sign === undefined
    ? { text: part }
    : { text: part.slice(2).trim(), mark: sign === "+ " ? "new" : "gone" };
};

/** The rows of the cited lines and their place in the one hunk that holds both ends; undefined outside the diff. */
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

      return start !== -1 && end >= start
        ? [{ hunk, start, rows: rows.slice(start, end + 1) }]
        : [];
    })
    .at(0);
};

export const criterionName = (row: ProofRecords["criteria"][number]) =>
  row.criterion === CONTRACT_CRITERION
    ? "The project checks"
    : (row.title ?? row.criterion);

type CitedRecord<Claim, Criterion> =
  | { claim: Claim }
  | { criterion: Criterion }
  | undefined;

/** The record that a reference names; a claim ID wins over a criterion ID. */
export const citedRecord = <
  Claim extends ProofRecords["claims"][number],
  Criterion extends ProofRecords["criteria"][number],
>(
  records: { claims: readonly Claim[]; criteria: readonly Criterion[] },
  ref: string
): CitedRecord<Claim, Criterion> => {
  const claim = records.claims.find((row) => row.id === ref);

  if (claim) {
    return { claim };
  }

  const criterion = records.criteria.find((row) => row.criterion === ref);

  return criterion && { criterion };
};

/** The words of a cited record as the page prints them: the result first, then how it was obtained. */
export const recordedWords = (
  record: CitedRecord<
    ProofRecords["claims"][number],
    ProofRecords["criteria"][number]
  >
): { lead?: string; words: string }[] => {
  if (!record) {
    return [];
  }

  if ("claim" in record) {
    const { claim, action, observed } = record.claim;

    return action !== undefined && observed !== undefined
      ? [{ words: observed }, { lead: "How:", words: action }]
      : [{ words: claim }];
  }

  return [{ words: criterionName(record.criterion) }];
};

/** A file name or path, which is a fact and keeps its letters. */
export const PATH_SOURCE = String.raw`(?<![\w.-])(?:[\w.@()\[\]$-]+[/\\])*[\w.@()\[\]$-]*\.[A-Za-z]\w*`;

/** Matches an internal ID, or else the path around one as the group `path`. */
export const internalIdPattern = (runIds: readonly string[]) => {
  const forms = [
    REQ_ID_SOURCE,
    DEC_ID_SOURCE,
    DESIGN_DECISION_ID_SOURCE,
    CRITERION_ID_SOURCE,
    FINDING_ID_SOURCE,
    CYCLE_ENTRY_SOURCE,
    // The longer of two IDs with one start must be tried first.
    ...runIds.toSorted((a, b) => b.length - a.length).map(escapeRegExp),
  ].join("|");

  return new RegExp(
    String.raw`(?<path>${PATH_SOURCE})|(?<![\w-])(?:${forms})\b`,
    "gu"
  );
};

/** The keys of a story part, each true when the part must hold it; the type makes the list follow the shape. */
type PartKeys<Part> = {
  readonly [Key in keyof Part]-?: undefined extends Part[Key] ? false : true;
};

/** Collects every problem in one pass, with the count of the words that show before the reader expands anything. */
const storyReader = (facts: StoryFacts) => {
  const problems: StoryProblem[] = [];
  let words = 0;

  const idPattern = internalIdPattern(facts.ids);

  const report = (part: string, message: string) => {
    problems.push({ part, message });
  };

  const namedIds = (text: string): string[] => [
    ...new Set(
      [...text.matchAll(idPattern)].flatMap((match) =>
        match.groups?.["path"] === undefined ? [match[0]] : []
      )
    ),
  ];

  const refuseIds = (text: string, part: string) => {
    const found = namedIds(text);

    if (found.length > 0) {
      report(
        part,
        `names the internal ID ${found.join(", ")}; use plain words`
      );
    }
  };

  const object = <Part>(
    value: unknown,
    part: string,
    keys: PartKeys<Part>
  ): JsonObject | undefined => {
    if (!isRecord(value)) {
      report(part, "must be an object");

      return undefined;
    }

    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(keys, key)) {
        report(part, `has the unknown key ${JSON.stringify(key)}`);
      }
    }

    for (const [key, required] of Object.entries(keys)) {
      if (required === true && value[key] === undefined) {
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

    const read = object<Detail>(value, part, { label: true, text: true });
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
    namedIds,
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
    const rows = excerptRows([file], citation)?.rows;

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
  const read = reader.object<Citation>(value, part, {
    path: true,
    lines: false,
    side: false,
    note: false,
  });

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

const checkRef = (
  reader: Reader,
  value: unknown,
  facts: StoryFacts,
  part: string,
  proves: boolean
) => {
  const ref = reader.string(value, part);

  if (ref === undefined || facts.files === null) {
    return;
  }

  const record = citedRecord(facts, ref);

  if (!record) {
    reader.report(part, `${JSON.stringify(ref)} is no recorded proof`);
  } else if (
    proves &&
    "criterion" in record &&
    record.criterion.state === "missing"
  ) {
    reader.report(part, `${ref} has no recorded proof yet`);
  }
};

const checkDiagram = (
  reader: Reader,
  value: unknown,
  part: string,
  shown: boolean
) => {
  const label = (item: unknown, at: string) => {
    const text = typeof item === "string" ? markedPart(item).text : item;
    reader.prose(text, at, shown);
  };

  reader.list(
    value,
    part,
    (item, at) => {
      const row = reader.object<DiagramRow>(item, at, {
        name: false,
        steps: true,
      });

      reader.prose(row?.["name"], `${at}.name`, shown);
      reader.list(
        row?.["steps"],
        `${at}.steps`,
        (step, stepAt) => {
          if (Array.isArray(step)) {
            reader.list(step, stepAt, label, { max: 3 });
          } else {
            label(step, stepAt);
          }
        },
        { max: 5 }
      );
    },
    { max: 4 }
  );
};

const checkIdea = (
  reader: Reader,
  value: unknown,
  facts: StoryFacts,
  part: string,
  main: boolean
) => {
  const idea = reader.object<Idea>(value, part, {
    title: true,
    before: true,
    after: true,
    code: true,
    proof: true,
    diagram: false,
    detail: false,
  });

  if (!idea) {
    return;
  }

  reader.prose(idea["title"], `${part}.title`);
  reader.prose(idea["before"], `${part}.before`, main);
  reader.prose(idea["after"], `${part}.after`, main);
  checkDiagram(reader, idea["diagram"], `${part}.diagram`, main);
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
    const proof = reader.object<Idea["proof"][number]>(item, at, {
      refs: true,
      text: false,
    });

    const printed: string[] = [];

    reader.list(proof?.["refs"], `${at}.refs`, (ref, refAt) => {
      checkRef(reader, ref, facts, refAt, true);

      if (typeof ref === "string") {
        printed.push(
          ...recordedWords(citedRecord(facts, ref)).map(({ words }) => words)
        );
      }
    });

    reader.prose(proof?.["text"], `${at}.text`, main);
    const found = reader.namedIds(printed.join("\n"));

    if (proof?.["text"] === undefined && found.length > 0) {
      reader.report(
        at,
        `cites a record whose words name the internal ID ${found.join(", ")}; add text in plain words`
      );
    }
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

/** Names the replacement of `flow`, which the unknown-key report would not. */
const withoutFlow = (reader: Reader, value: unknown) => {
  if (!isRecord(value) || !Object.hasOwn(value, "flow")) {
    return value;
  }

  reader.report("flow", 'is no longer read; use "diagram", a list of rows');
  const { flow: _, ...rest } = value;

  return rest;
};

const checkParts = (reader: Reader, value: unknown, facts: StoryFacts) => {
  const story = reader.object<Story>(withoutFlow(reader, value), "story", {
    title: true,
    outcome: true,
    why: true,
    ideas: true,
    risks: true,
    undo: true,
    checks: true,
    diagram: false,
    gaps: false,
    updates: false,
  });

  if (!story) {
    return;
  }

  reader.prose(story["title"], "title");
  reader.prose(story["outcome"], "outcome");

  if (story["why"] !== undefined) {
    const why = reader.object<Story["why"]>(story["why"], "why", {
      text: true,
      detail: false,
    });

    reader.prose(why?.["text"], "why.text");
    reader.detail(why?.["detail"], "why.detail");
  }

  checkDiagram(reader, story["diagram"], "diagram", true);

  reader.list(story["ideas"], "ideas", (idea, at, index) => {
    checkIdea(reader, idea, facts, at, index < MAIN_IDEAS);
  });

  reader.list(story["risks"], "risks", (item, at) => {
    const risk = reader.object<Story["risks"][number]>(item, at, {
      text: true,
      effect: true,
      detail: false,
    });

    reader.prose(risk?.["text"], `${at}.text`);
    reader.prose(risk?.["effect"], `${at}.effect`);
    reader.detail(risk?.["detail"], `${at}.detail`);
  });

  if (story["undo"] !== undefined) {
    const undo = reader.object<Story["undo"]>(story["undo"], "undo", {
      text: true,
      detail: false,
    });

    reader.prose(undo?.["text"], "undo.text");
    reader.detail(undo?.["detail"], "undo.detail");
  }

  reader.list(
    story["gaps"],
    "gaps",
    (item, at) => {
      const gap = reader.object<Gap>(item, at, { ref: true, text: true });
      checkRef(reader, gap?.["ref"], facts, `${at}.ref`, false);
      reader.prose(gap?.["text"], `${at}.text`);
    },
    { min: 0 }
  );

  reader.list(
    story["checks"],
    "checks",
    (item, at) => {
      const check = reader.object<Story["checks"][number]>(item, at, {
        title: true,
        why: true,
        run: false,
        path: false,
        detail: false,
      });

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

/** A word of a command as a repository path; a wildcard stands for the folder before it. */
const commandPath = (word: string) => {
  const parts = word
    .replaceAll(/\\?["'`]/gu, "")
    .replaceAll(/\\+/gu, "/")
    // A test name or a line number; the two characters before keep a drive letter.
    .replace(/(?<=..):.*$/u, "")
    .replace(/^(?:\.\/)+/u, "")
    .split("/")
    .filter((part) => part !== "");

  const wild = parts.findIndex((part) => part === "..." || /[*?]/u.test(part));

  return parts.slice(0, wild === -1 ? parts.length : wild).join("/") || ".";
};

const covers = (word: string, file: string) => {
  const at = commandPath(word);

  return at === "." || atOrBelow(file, at);
};

/** Only a story whose commands already name tests of the work can have outdated them. */
const uncoveredNotice = (
  value: unknown,
  { testFiles, followUpTests }: StoryFacts
) => {
  const checks: unknown[] =
    isRecord(value) && Array.isArray(value["checks"]) ? value["checks"] : [];

  const records = checks.filter(isRecord);

  const words = records.flatMap(({ run }) =>
    isNonBlank(run) ? run.split(/[\s=;,&|]+/u).filter(Boolean) : []
  );

  // A bare word, such as the `test` of `npm test`, is more often a command than a path.
  const namesTests = words.some(
    (word) =>
      /[/\\]|\.[A-Za-z]\w*(?::|["'`]|$)/u.test(word) &&
      testFiles.some((file) => covers(word, file))
  );

  const covering = [
    ...words,
    ...records.flatMap(({ path }) => (isNonBlank(path) ? [path] : [])),
  ];

  const missed = namesTests
    ? followUpTests.filter(
        (file) => !covering.some((word) => covers(word, file))
      )
    : [];

  const rest = missed.length - UNCOVERED_SHOWN;
  const them = missed.length === 1 ? "it" : "them";

  return missed.length === 0
    ? undefined
    : `no story check covers ${missed.slice(0, UNCOVERED_SHOWN).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}, changed by a follow-up, so add ${them} to a check command or leave ${them} out on purpose`;
};

export const checkStory = (
  source: string,
  facts: StoryFacts
): ({ story: Story } | { problems: StoryProblem[] }) & { notice?: string } => {
  let value: unknown;

  try {
    value = JSON.parse(source);
  } catch (error) {
    return { problems: [{ part: "story", message: errorMessage(error) }] };
  }

  const reader = storyReader(facts);
  checkParts(reader, value, facts);
  const words = reader.words();

  // Both are advice: a finished delivery does not wait for a text edit.
  const notice = joinWarnings(
    words > STORY_WORD_LIMIT
      ? `the story shows ${words} words, above the limit of ${STORY_WORD_LIMIT}, so shorten it or move text into a detail`
      : undefined,
    uncoveredNotice(value, facts)
  );

  const advice = notice !== undefined && { notice };

  if (reader.problems.length > 0) {
    return { problems: reader.problems, ...advice };
  }

  // SAFETY: no problem means that every part above has its stated shape.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return { story: value as Story, ...advice };
};
