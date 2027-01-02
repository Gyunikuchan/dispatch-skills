// The walkthrough page of a delivered change: pure markup from a prepared view, safe to pass on.
import { escapeRegExp } from "../lib/escape-regexp.ts";
import { toPosixPath } from "../lib/fs-ext.ts";
import { STATE_DIR } from "../lib/session-paths.ts";
import type { Coverage } from "./coverage.ts";
import { lineTotal, readingOrder } from "./delivered-diff.ts";
import type { IssueCategory } from "./domain/diagnostics-facts.ts";
import {
  isUnresolvedLocus,
  parseCodeLocus,
} from "./domain/finding-identity.ts";
import { el, styleElement } from "./domain/html.ts";
import type { HtmlElement, HtmlNode } from "./domain/html.ts";
import {
  CONTRACT_CRITERION,
  CRITERION_ID_SOURCE,
  DEC_ID_SOURCE,
  DESIGN_DECISION_ID_SOURCE,
  FINDING_ID_SOURCE,
  INCREMENT_ID_SOURCE,
  REQ_ID_SOURCE,
  reviewKindOf,
  TASK_ID_SOURCE,
} from "./domain/ids.ts";
import { imageSize } from "./domain/image-size.ts";
import type { DeliveredFile } from "./domain/patch.ts";
import { includeSpec } from "./domain/pathspec.ts";
import { HTTPS_LINK, imageType, isScreenshot } from "./domain/relative-path.ts";
import { plural, stripControls } from "./domain/sanitize.ts";
import { isSeverity, SEVERITIES } from "./domain/severity.ts";
import type { FindingRuling, Severity } from "./domain/severity.ts";
import {
  citedRecord,
  criterionName,
  excerptRows,
  internalIdPattern,
  MAIN_IDEAS,
  PATH_SOURCE,
  recordedWords,
  markedPart,
} from "./domain/story.ts";
import type {
  DiagramRow,
  PartMark,
  Story,
  StoryProblem,
} from "./domain/story.ts";
import type { ClaimRow, CriterionStatus } from "./domain/types.ts";
import { markedRows } from "./domain/word-diff.ts";
import type { RowPart } from "./domain/word-diff.ts";
import type { LateFixScope } from "./late-fix-paths.ts";
import type { ProofView } from "./proof-view.ts";
import { VERIFICATION_DIR } from "./verification-layout.ts";
import { collapsible, hidden } from "./walkthrough-parts.ts";
import { PREVIEW_HEIGHT, WALKTHROUGH_CSS } from "./walkthrough-style.ts";

export const FILE_DIFF_BYTES = 65_536;
export const PAGE_DIFF_BYTES = 1024 * 1024;
export const FINDINGS_ANCHOR = "all-findings";
export const CLAIMS_ANCHOR = "all-claims";
const FILES_ANCHOR = "all-files";
export const IMAGE_BYTES = 2 * 1024 * 1024;
export const PAGE_IMAGE_BYTES = 8 * 1024 * 1024;

/** The widest that the page's column shows an image. */
export const PREVIEW_COLUMN = 736;

/** Below this share of its column size, a shrunk image is no longer readable. */
export const PREVIEW_SHRINK = 0.6;

export interface WalkthroughView {
  /** The plan title, or the plan stem; the title of a page without a story. */
  planTitle: string;
  /** Absolute; `textCleaner` makes paths below it relative. */
  repositoryRoot: string;
  /** Absolute session folder, whose paths the page never shows. */
  session: string;
  /** The destination branch; null before integration. */
  branch: string | null;
  /** The delivery added no commit. */
  noop: boolean;
  /** Every commit of the work, oldest first; empty before the first delivery. */
  commits: readonly string[];
  /** The commits of each change after the first delivery, oldest first; the last one is open while `followUpOpen`. */
  updates: readonly (readonly string[])[];
  followUpOpen: boolean;
  /** The revisions of `files`, for the command that prints a diff left out for size. */
  diffRange: { base: string; commit: string };
  risk: { tier: "low" | "med" | "high"; reason: string | null };
  /** The story when it is valid; otherwise null, with the problems of an invalid one (none when the file is missing). */
  story: Story | null;
  storyProblems: readonly StoryProblem[];
  files: readonly DeliveredFile[];
  /** The paths in `files` that commits outside this work also changed. */
  shared: readonly string[];
  /** Tells the tests from the other source in the reading order. */
  scope: LateFixScope;
  /** Every criterion state, the `contract` row included, with the plan's wording. */
  criteria: readonly (CriterionStatus & { title: string })[];
  /** The verification record of the integration tree. */
  proof?: ProofView;
  /** False when a proof exists but issues are open or a later change needs new proof. */
  proofFinal: boolean;
  /** Why each repeat verification that the proof still owes is needed. */
  owedRechecks: readonly string[];
  /** The fixes after the proof that no verification covers. */
  uncoveredFixes: readonly { commit: string; reason: string }[];
  /** The bytes behind each session evidence entry that `isScreenshot` accepts; null when unreadable. */
  screenshots: ReadonlyMap<string, Uint8Array | null>;
  openEscalations: readonly { summary: string }[];
  /** The task, claim, issue and concern IDs of the run, which the page never shows. */
  ids: readonly string[];
  /** With several plan tasks, each task's title and files, then the files of no task; else empty. */
  taskGroups: readonly { title: string; files: readonly string[] }[];
  /** The completed rounds of the integration code review. */
  reviewRounds: number;
  /** Every completed round of every review, those without findings included; `startSeq` orders the reviews of one kind. */
  completedRounds: readonly {
    review: string;
    round: number;
    startSeq?: number;
  }[];
  findings: readonly {
    review: string;
    round: number;
    category?: string;
    locus?: string;
    /** A finding of the integration code review. */
    integration: boolean;
    /** An open escalation names this finding, which then stands for both on the page. */
    escalated?: boolean;
    summary: string;
    severity: string;
    ruling: FindingRuling | null;
    rationale: string;
    fix?: { proposed: boolean; text: string };
    /** What each fix commit that names an accepted finding did. */
    fixesMade?: readonly string[];
    /** True once the reviewer confirmed the rejection of a `MUST` finding. */
    confirmed?: boolean;
    downgradedFrom?: string;
    /** As the reviews section names them; shown under Full detail only. */
    reviewers?: readonly string[];
  }[];
  reviewsUnreadable: boolean;
  coverage: Coverage;
  reviewFixes: readonly {
    commit: string;
    reason: string;
    status: "re-reviewed" | "verified but not re-reviewed" | "not verified";
  }[];
  /** Delivered paths, tests excepted, that no plan task owns. */
  unplanned: readonly string[];
  edits: readonly { artifact: string; class: string; rationale: string }[];
  /** Accepted departures from the spec, in the words of their rulings. */
  deviations: readonly string[];
  /** Decisions that the user put off. */
  deferred: readonly string[];
}

// SECTION: cleaning

const PATH_END = String.raw`[^\s"'\x60<>|)\]]*`;

const posixFolder = (folder: string) =>
  toPosixPath(folder).replace(/\/+$/u, "");

/** Matches a `posixFolder` however a text writes its separators, the Git Bash drive form included. */
const folderPattern = (folder: string) => {
  const drive = /^(?<letter>[A-Za-z]):/u.exec(folder)?.groups?.["letter"];

  const forms = [
    folder,
    ...(drive === undefined ? [] : [`/${drive}${folder.slice(2)}`]),
  ];

  return `(?:${forms
    .map((form) =>
      form
        .split("/")
        .map(escapeRegExp)
        .join(String.raw`[\\/]+`)
    )
    .join("|")})`;
};

const PRIVATE_START = String.raw`(?:(?<![A-Za-z])[A-Za-z]:[\\/]|(?<!\\)\\\\[\w.$?-]+\\|(?<![\w.~)\]}-])(?:~[\\/]|(?:/mnt)?(?:/[A-Za-z])?/(?:home|Users|root|tmp|var/tmp|var/folders|private)/))`;

// A folder name may hold up to three spaces, as a user name does, while prose after a path is left alone.
const SEGMENT = String.raw`[^\\/\s"'\x60<>|]+`;

const QUOTED_PATH = new RegExp(
  String.raw`(["'\x60])${PRIVATE_START}[^"'\x60\n]*\1`,
  "gu"
);

const PRIVATE_PATH = new RegExp(
  String.raw`${PRIVATE_START}(?:${SEGMENT}(?: ${SEGMENT}){0,3}[\\/]+)*${PATH_END}(?<![.,;:!?])`,
  "gu"
);

/** Records name session files relative to the session folder. */
const SESSION_FILE = new RegExp(
  String.raw`(?<![\w.~)\]}/\\-])(?:${escapeRegExp(STATE_DIR)}|${escapeRegExp(VERIFICATION_DIR)}[\\/]+\d+)[\\/]${PATH_END}(?<![.,;:!?])`,
  "gu"
);

const HASH = /(?<![\dA-Fa-f])(?:sha256:)?[\dA-Fa-f]{64}(?![\dA-Fa-f])/gu;

/** Removes what only the author's session needs from a text. */
const textCleaner = ({
  repositoryRoot,
  session,
}: Pick<WalkthroughView, "repositoryRoot" | "session">) => {
  const root = posixFolder(repositoryRoot);
  const folder = posixFolder(session);
  const flags = /^[A-Za-z]:/u.test(root) ? "giu" : "gu";

  const sessionForms = [folderPattern(folder)];

  if (folder.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
    sessionForms.push(
      String.raw`(?<![\w.-])${folderPattern(folder.slice(root.length + 1))}`
    );
  }

  const inSession = new RegExp(
    String.raw`(?:${sessionForms.join("|")})(?![\w-])(?:[\\/]${PATH_END}(?<![.,;:!?]))?`,
    flags
  );

  // NOTE: a short root such as `/app` must not match inside `src/app/`.
  const rootStart = String.raw`(?<![\w.~)\]}-])${folderPattern(root)}`;

  const belowRoot = new RegExp(String.raw`${rootStart}[\\/]+(?=[^\s])`, flags);

  const atRoot = new RegExp(
    String.raw`${rootStart}(?![\w-]|\.\w)[\\/]*`,
    flags
  );

  return (text: string) =>
    stripControls(text)
      .replaceAll(inSession, "[session file]")
      .replaceAll(SESSION_FILE, "[session file]")
      .replaceAll(belowRoot, "")
      .replaceAll(atRoot, "the repository")
      .replaceAll(QUOTED_PATH, "$1[local path]$1")
      .replaceAll(PRIVATE_PATH, "[local path]")
      .replaceAll(HASH, "[hash]");
};

// A short hash holds a letter and a digit, so words and numbers stay.
const COMMIT_OR_TREE = new RegExp(
  String.raw`(?<path>${PATH_SOURCE})|(?<![\w-])(?:(?=[\da-f]*[a-f])(?=[\da-f]*\d)[\da-f]{7,}|[\da-f]{40,})(?![\w-])`,
  "gu"
);

/** Matches the names of the session files that the proof cites, unless a delivered file has the same name. */
const sessionNames = ({ proof, files }: WalkthroughView) => {
  const delivered = new Set(files.map((file) => baseName(file.path)));

  const names = [
    proof?.report,
    ...(proof?.reports ?? []),
    ...(proof?.artifacts ?? []),
    ...(proof?.rows.flatMap((row) => row.evidence) ?? []),
  ].flatMap((entry) =>
    entry === undefined || HTTPS_LINK.test(entry)
      ? []
      : [entry, baseName(entry)].flatMap((name) =>
          name.includes(".") && !delivered.has(name) ? [escapeRegExp(name)] : []
        )
  );

  return names.length > 0
    ? new RegExp(
        String.raw`(?<![\w./\\-])(?:${names.join("|")})(?![\w-])`,
        "gu"
      )
    : undefined;
};

/** The noun for an internal ID, by its form; each takes a plural "s". */
const ID_NOUNS = (
  [
    [REQ_ID_SOURCE, "requirement"],
    [`${DEC_ID_SOURCE}|${DESIGN_DECISION_ID_SOURCE}`, "decision"],
    [CRITERION_ID_SOURCE, "success check"],
    [FINDING_ID_SOURCE, "finding"],
    [TASK_ID_SOURCE, "task"],
    [INCREMENT_ID_SOURCE, "design part"],
    [String.raw`[1-9]\d*:V[1-9]\d*`, "verification issue"],
    [String.raw`(?:[1-9]\d*:)?C[1-9]\d*`, "verification question"],
    [String.raw`A[1-9]\d*\.[1-9]\d*`, "claim"],
  ] as const
).map(([source, noun]) => [new RegExp(`^(?:${source})$`, "u"), noun] as const);

const UNKNOWN_ID = "internal reference";

const idNoun = (id: string) =>
  ID_NOUNS.find(([form]) => form.test(id))?.[1] ?? UNKNOWN_ID;

const SENTENCE_START = /(?:^|[.!?]["')\]]?\s)\s*$/u;

const DETERMINER =
  /\b(?:an?|the|this|that|these|those|each|every|any|its|their)\s$/iu;

/** What joins two IDs of one list; "or" keeps them apart, because a count would change the meaning. */
const LIST_JOIN = /^(?:,? and |, |\/)$/u;

/** The words for `count` listed IDs of one kind, fitted to the text on both sides; empty when that text says it all, as in "the T3 task". */
const idWords = (
  noun: string,
  count: number,
  before: string,
  after: string
) => {
  // A plural after one ID can be a verb, as in "SC1 checks".
  const next = new RegExp(
    String.raw`^\s(?<word>${noun}|${noun.split(" ").at(-1)})${count > 1 ? "s" : ""}\b`,
    "u"
  ).exec(after)?.groups?.["word"];

  if (count > 1) {
    return next === undefined ? `${count} ${noun}s` : `${count}`;
  }

  if (DETERMINER.test(before)) {
    return next === undefined ? noun : "";
  }

  const article = /^[aeiou]/u.test(next ?? noun) ? "an" : "a";
  const words = next === undefined ? `${article} ${noun}` : article;

  return SENTENCE_START.test(before)
    ? `${words.charAt(0).toUpperCase()}${words.slice(1)}`
    : words;
};

/** An ID alone in brackets, at the start of a line or after a space. */
const BRACKETED =
  /(?:(?<start>^|\n)[([](?<label>[^\s()[\]]+)[)\]][ \t]*|[ \t]+[([](?<token>[^\s()[\]]+)[)\]])(?=(?<lower>\s*[a-z])?)/gu;

/** Replaces internal IDs with words; an ID that stands alone in brackets goes with them. */
const idReplacer = (runIds: readonly string[]) => {
  // The story may name a part of a design, so only the page adds that form.
  const ids = new RegExp(
    String.raw`${internalIdPattern(runIds).source}|(?<![\w-])${INCREMENT_ID_SOURCE}\b`,
    "gu"
  );

  const isId = (token: string) =>
    [...token.matchAll(ids)].some(
      (match) => match[0] === token && match.groups?.["path"] === undefined
    );

  /** Drops a bracketed ID, but a sentence that it starts keeps it as its subject. */
  const unbracket = (text: string) =>
    text.replaceAll(
      BRACKETED,
      (
        found: string,
        start: string | undefined,
        label: string | undefined,
        token: string | undefined,
        lower: string | undefined,
        at: number
      ) => {
        const id = label ?? token ?? "";

        if (!isId(id)) {
          return found;
        }

        return lower !== undefined &&
          SENTENCE_START.test(`${text.slice(0, at)} `)
          ? found.replace(/[([](?<id>[^\s()[\]]+)[)\]]/u, "$1")
          : (start ?? "");
      }
    );

  return (text: string) => {
    const rest = unbracket(text);

    const lists: { noun: string; count: number; at: number; end: number }[] =
      [];

    for (const match of rest.matchAll(ids)) {
      if (match.groups?.["path"] !== undefined) {
        continue;
      }

      const noun = idNoun(match[0]);
      const end = match.index + match[0].length;
      const last = lists.at(-1);

      if (
        last?.noun === noun &&
        LIST_JOIN.test(rest.slice(last.end, match.index))
      ) {
        last.count += 1;
        last.end = end;
      } else {
        lists.push({ noun, count: 1, at: match.index, end });
      }
    }

    let out = "";
    let from = 0;

    for (const { noun, count, at, end } of lists) {
      const before = rest.slice(0, at);
      out += rest.slice(from, at);
      from = end;

      // "task T3" already names the thing.
      const named = new RegExp(String.raw`\b${noun}(?<many>s)?\s$`, "iu").exec(
        before
      );

      if (named) {
        const many = count > 1 && named.groups?.["many"] === undefined;
        out = `${out.trimEnd()}${many ? "s" : ""}`;
        continue;
      }

      const words = idWords(noun, count, before, rest.slice(end));
      out = words === "" ? out.trimEnd() : out + words;
    }

    return out + rest.slice(from);
  };
};

/** Cleans recorded text of what only the records use: session files, hashes other than the delivered commits, and internal IDs. */
const recordCleaner = (view: WalkthroughView) => {
  const clean = textCleaner(view);
  const files = sessionNames(view);
  const replaceIds = idReplacer(view.ids);
  const delivered = [...view.commits, ...view.updates.flat()];

  return (text: string) =>
    replaceIds(
      (files
        ? clean(text).replaceAll(files, "[session file]")
        : clean(text)
      ).replaceAll(COMMIT_OR_TREE, (found: string, path?: string) =>
        path !== undefined ||
        delivered.some((commit) => commit.startsWith(found))
          ? found
          : "[hash]"
      )
    );
};

/** A pair of backtick runs of equal length; `split` keeps the run and the text between. */
const CODE_PAIR = /(?<!`)(?<run>`+)(?!`)(?<code>[\s\S]+?)(?<!`)\k<run>(?!`)/u;

const inlineCode = (text: string): HtmlNode[] =>
  // Each match adds its two groups after the text before it.
  text.split(CODE_PAIR).flatMap((part, index): HtmlNode[] => {
    if (index % 3 === 2) {
      return [el("code", {}, part)];
    }

    return index % 3 === 0 && part !== "" ? [part] : [];
  });

/** Elements whose text stays exact. */
const VERBATIM_TAGS: ReadonlySet<string> = new Set(["pre", "code", "title"]);

/** Cleans the finished tree, so no part can forget it; diff text, file names (cleaned before their split), the style and image data stay as they are, and a command keeps its hashes and IDs. A backtick pair in other text becomes inline code after its cleaning. */
const cleanTree = (
  node: HtmlElement,
  clean: (text: string) => string,
  asCommand: (text: string) => string,
  verbatim = false
): HtmlElement => {
  const kept = node.attributes["class"];

  if (node.raw === true || kept === "diff" || kept === "name") {
    return node;
  }

  const own = kept === "cmd" ? asCommand : clean;
  const exact = verbatim || kept === "cmd" || VERBATIM_TAGS.has(node.tag);

  return {
    ...node,
    attributes: Object.fromEntries(
      Object.entries(node.attributes).map(([name, value]) => [
        name,
        value === true || name === "src" ? value : own(value),
      ])
    ),
    children: node.children.flatMap((child) => {
      if (typeof child !== "string") {
        return [cleanTree(child, own, asCommand, exact)];
      }

      return exact ? [own(child)] : inlineCode(own(child));
    }),
  };
};

// SECTION: small parts

const p = (...children: HtmlNode[]) => el("p", {}, ...children);

const list = (items: readonly HtmlNode[], attributes = {}) =>
  el("ul", attributes, ...items.map((item) => el("li", {}, item)));

const fold = (summary: string, ...children: HtmlNode[]) =>
  collapsible({ class: "fold" }, [summary], ...children);

const countedFold = (summary: string, items: readonly HtmlNode[]) =>
  items.length > 0 ? [fold(summary, list(items))] : [];

const detailFold = (detail: { label: string; text: string } | undefined) =>
  detail
    ? [collapsible({ class: "detail" }, [detail.label], p(detail.text))]
    : [];

const shortCommit = (commit: string) => commit.slice(0, 12);

const commitNames = (commits: readonly string[]) =>
  `${commits.length === 1 ? "Commit" : "Commits"} ${commits.map(shortCommit).join(", ")}`;

const command = (text: string) =>
  el("pre", { class: "cmd" }, el("code", {}, text));

const baseName = (file: string) => file.slice(file.lastIndexOf("/") + 1);

/** Weakest first: a line with several proofs shows the weakest one. */
const LABELS = [
  "Failed",
  "Not proved",
  "Waived by the user",
  "Read, not run",
  "Automated test",
  "Confirmed by the user",
  "Tried live",
] as const;

type Label = (typeof LABELS)[number];

const CHIP_CLASS: Readonly<Record<Label, string>> = {
  Failed: "n",
  "Not proved": "n",
  "Waived by the user": "w",
  "Read, not run": "r",
  "Automated test": "t",
  "Confirmed by the user": "t",
  "Tried live": "t",
};

const chip = (label: Label) =>
  el("span", { class: `chip ${CHIP_CLASS[label]}` }, label);

const CLAIM_LABELS: Readonly<Record<ClaimRow["grade"], Label>> = {
  observed: "Tried live",
  tested: "Automated test",
  inspected: "Read, not run",
  "not proved": "Not proved",
  failed: "Failed",
};

const CRITERION_LABELS: Readonly<Record<CriterionStatus["state"], Label>> = {
  verified: "Automated test",
  inspected: "Read, not run",
  manual: "Confirmed by the user",
  waived: "Waived by the user",
  missing: "Not proved",
};

type Criterion = WalkthroughView["criteria"][number];

const waiverReasons = (row: Criterion) => [
  ...new Set(
    [row.reason, ...(row.waived ?? []).map((item) => item.reason)].filter(
      (reason) => reason !== undefined && reason !== ""
    )
  ),
];

interface RefProof {
  ref: string;
  words: ReturnType<typeof recordedWords>;
  label: Label;
  reasons: ReturnType<typeof waiverReasons>;
}

const refProof = (view: WalkthroughView, ref: string): RefProof => {
  const record = citedRecord(
    { claims: view.proof?.rows ?? [], criteria: view.criteria },
    ref
  );

  const cited = { ref, words: recordedWords(record) };

  if (!record) {
    return { ...cited, label: "Not proved", reasons: [] };
  }

  if ("claim" in record) {
    return { ...cited, label: CLAIM_LABELS[record.claim.grade], reasons: [] };
  }

  const { criterion } = record;

  return {
    ...cited,
    label: CRITERION_LABELS[criterion.state],
    reasons: criterion.state === "waived" ? waiverReasons(criterion) : [],
  };
};

// SECTION: screenshots

/** Whether the preview can show the image whole and still readable; else the style cuts it. */
const fitsPreview = (bytes: Uint8Array) => {
  const size = imageSize(bytes);

  return (
    size !== undefined &&
    size.height * Math.min(1, PREVIEW_COLUMN / size.width) * PREVIEW_SHRINK <=
      PREVIEW_HEIGHT
  );
};

/** An image in a popover: the style keeps it in the page while closed and lays it over the window while open, so no script and no second copy. */
const enlargeable = (
  { image, whole }: { image: HtmlElement; whole: boolean },
  caption: string,
  number: number
) => {
  const id = `shot-${number}`;

  return el(
    "div",
    { class: whole ? "shot whole" : "shot" },
    el(
      "div",
      { class: "viewer", id, popover: true },
      image,
      el("button", {
        type: "button",
        class: "close",
        popovertarget: id,
        popovertargetaction: "hide",
        "aria-label": "Close",
        autofocus: true,
      })
    ),
    el("button", {
      type: "button",
      class: "enlarge",
      popovertarget: id,
      "aria-label": `Enlarge screenshot ${number}: ${caption}`,
    })
  );
};

/** The figures of each claim's images, handed out once; the claims that an idea cites spend the page's image budget first. */
const claimFigures = (view: WalkthroughView) => {
  const rows = view.proof?.rows ?? [];

  const cited =
    view.story?.ideas.flatMap((idea) =>
      idea.proof.flatMap(({ refs }) => refs)
    ) ?? [];

  const figures = new Map<string, HtmlElement[]>();
  const placed = new Set<string>();
  let spent = 0;
  let shots = 0;

  // Numbered as the figures are built, so that two images with one caption get different names.
  const numbered = (
    shot: Parameters<typeof enlargeable>[0],
    caption: string
  ) => {
    shots += 1;

    return enlargeable(shot, caption, shots);
  };

  for (const row of [
    ...cited.flatMap((ref) => rows.filter(({ id }) => id === ref)),
    ...rows,
  ]) {
    const captioned = new Map<string, Parameters<typeof enlargeable>[0][]>();
    const leftOut: HtmlElement[] = [];

    for (const entry of row.evidence.filter(isScreenshot)) {
      if (placed.has(entry)) {
        continue;
      }

      placed.add(entry);

      const bytes = view.screenshots.get(entry);
      let left: string;

      if (!bytes) {
        left = "the file could not be read";
      } else if (bytes.length > IMAGE_BYTES) {
        left = "it is too large to include";
      } else if (spent + bytes.length > PAGE_IMAGE_BYTES) {
        left = "the screenshots before it use all the room for images";
      } else {
        spent += bytes.length;

        const caption = row.captions?.[entry] ?? row.claim;

        captioned.set(caption, [
          ...(captioned.get(caption) ?? []),
          {
            image: el("img", {
              alt: caption,
              src: `data:image/${imageType(entry)};base64,${Buffer.from(bytes).toString("base64")}`,
            }),
            whole: fitsPreview(bytes),
          },
        ]);
        continue;
      }

      leftOut.push(p(`Screenshot left out: ${left}.`));
    }

    const own = [...captioned].map(([caption, images]) =>
      el(
        "figure",
        {},
        ...images.map((shot) => numbered(shot, caption)),
        el("figcaption", {}, caption)
      )
    );

    figures.set(row.id, [
      ...(figures.get(row.id) ?? []),
      ...(own.length > 0 ? [el("div", { class: "shots" }, ...own)] : []),
      ...leftOut,
    ]);
  }

  return (ref: string) => {
    const own = figures.get(ref) ?? [];
    figures.delete(ref);

    return own;
  };
};

type Figures = ReturnType<typeof claimFigures>;

const proofLines = (
  view: WalkthroughView,
  idea: Story["ideas"][number],
  figuresOf: Figures
) => {
  const line = (proofs: readonly RefProof[], words: readonly HtmlNode[]) => {
    const reasons = proofs.flatMap((item) => item.reasons);
    const [result, ...how] = words;

    return el(
      "li",
      {},
      el(
        "p",
        { class: "res" },
        chip(
          LABELS.find((label) => proofs.some((item) => item.label === label)) ??
            "Not proved"
        ),
        ...(result === undefined ? [] : [" ", el("span", {}, result)])
      ),
      ...how,
      ...(reasons.length > 0
        ? [p(`Reason for the waiver: ${reasons.join("; ")}`)]
        : []),
      ...proofs.flatMap((item) => figuresOf(item.ref))
    );
  };

  return el(
    "ul",
    { class: "proof" },
    ...idea.proof.flatMap(({ refs, text }) => {
      const proofs = refs.map((ref) => refProof(view, ref));

      return text === undefined
        ? proofs.map((item) =>
            line(
              [item],
              item.words.map(({ lead, words }) =>
                lead === undefined
                  ? words
                  : el("p", { class: "how" }, el("b", {}, lead), ` ${words}`)
              )
            )
          )
        : [line(proofs, [text])];
    })
  );
};

// SECTION: code

const diffBlock = (rows: readonly RowPart[][]) =>
  el(
    "pre",
    { class: "diff" },
    el(
      "code",
      {},
      ...rows.map((parts) => {
        const row = parts.map(({ text }) => text).join("");
        let kind = "";

        if (row.startsWith("+")) {
          kind = " add";
        } else if (row.startsWith("-")) {
          kind = " del";
        } else if (row.startsWith("@@")) {
          kind = " hunk";
        }

        const content = parts.map(({ text, changed }) =>
          changed ? el("mark", {}, text) : text
        );

        return el("span", { class: `l${kind}` }, ...(row ? content : [" "]));
      })
    )
  );

const excerpt = (
  view: WalkthroughView,
  anchors: ReadonlyMap<string, string>,
  citation: Story["ideas"][number]["code"][number]
) => {
  const found =
    citation.lines === undefined
      ? undefined
      : excerptRows(view.files, citation);

  const anchor = anchors.get(citation.path);
  const caption = citation.note ?? citation.path;

  // Marked over the whole hunk, so a replaced row outside the excerpt still counts.
  const marked = found ? markedRows(found.hunk.body.split("\n")) : [];

  const rows = found?.rows.map((row, index) => {
    const text = `${row.mark}${row.text}`;
    // The hunk body starts with its header row.
    const parts = marked[found.start + 1 + index] ?? [];

    // A "No newline" row prints here with a leading space that the hunk lacks.
    return parts.map((part) => part.text).join("") === text
      ? parts
      : [{ text, changed: false }];
  });

  const content = [
    ...(rows ? [diffBlock(rows)] : []),
    ...(anchor === undefined
      ? []
      : [
          el(
            "a",
            { class: "src", href: `#${anchor}` },
            `${baseName(citation.path)}: see the whole diff`
          ),
        ]),
  ];

  return rows
    ? collapsible({ class: "code" }, [caption], ...content)
    : el("figure", {}, el("figcaption", {}, caption), ...content);
};

const lineCounts = ({
  added,
  removed,
}: Pick<DeliveredFile, "added" | "removed">) =>
  added === null || removed === null
    ? []
    : [
        el(
          "span",
          { class: "count" },
          el("b", { class: "pa" }, `+${added}`),
          " ",
          el("b", { class: "pd" }, `−${removed}`)
        ),
      ];

interface FileContent {
  /** Why the diff is not shown as it is; empty for a shown diff. */
  note: string;
  body?: HtmlElement[];
}

/** `spent` collects the page's diff bytes in reading order. */
const fileContent = (
  view: WalkthroughView,
  file: DeliveredFile,
  spent: { bytes: number }
): FileContent => {
  if (file.kind === "binary") {
    return { note: `Binary file, ${file.bytes ?? 0} bytes` };
  }

  if (file.kind === "generated") {
    return { note: "Generated file: line counts only" };
  }

  if (file.kind === "withheld") {
    return { note: "Its content is not shown" };
  }

  if (file.kind === "empty") {
    return { note: "No content lines changed" };
  }

  const rows = file.hunks.flatMap((hunk) => hunk.body.split("\n"));
  const size = Buffer.byteLength(rows.join("\n"));

  if (size <= FILE_DIFF_BYTES && spent.bytes + size <= PAGE_DIFF_BYTES) {
    spent.bytes += size;

    const marked = file.hunks.flatMap((hunk) =>
      markedRows(hunk.body.split("\n"))
    );

    return { note: "", body: [diffBlock(marked)] };
  }

  const { base, commit } = view.diffRange;

  return {
    note: "Diff left out because of its size. In the repository, this command prints it:",
    body: [
      command(`git diff ${base} ${commit} -- "${includeSpec(file.path)}"`),
    ],
  };
};

/** A period inside a file name or a version has no space after it, so it ends nothing; nor does one after an initial or a common abbreviation. */
const SENTENCE_END =
  /(?<!\b(?:[Ee]\.g|[Ii]\.e|vs|cf|[Ff]igs?|[Aa]pprox|[Ii]ncl|[A-Z]))(?<=\S)[.!?]["'`)\]]*(?=\s|$)/u;

const firstSentence = (text: string) => {
  const trimmed = text.trim();
  const end = SENTENCE_END.exec(trimmed);

  return end ? trimmed.slice(0, end.index + end[0].length) : trimmed;
};

/** The one sentence that stands for a finding, and what its source text says after it. */
const headlineParts = ({ ruling, rationale, summary }: Finding) => {
  const fromReason =
    rationale.trim() !== "" && (ruling === "accepted" || ruling === "deferred");

  const text = (fromReason ? rationale : summary).trim();
  const headline = firstSentence(text);

  return { fromReason, headline, rest: text.slice(headline.length).trim() };
};

const headlineOf = (finding: Finding) => headlineParts(finding).headline;

/** Why each changed file is worth special attention; a file without a reason is absent. */
const flagReasons = (view: WalkthroughView, cited: readonly string[]) => {
  const problems = view.findings.flatMap((finding) => {
    const { integration, ruling, severity, locus = "" } = finding;
    const code = parseCodeLocus(locus);

    return integration &&
      (ruling === "accepted" || ruling === "deferred") &&
      (severity === "MUST" || severity === "SHOULD") &&
      code
      ? [
          {
            path: toPosixPath(code.file),
            text: `Review found a problem here: ${headlineOf(finding)}`,
          },
        ]
      : [];
  });

  // A page without task groups already lists the cited files first.
  const keyFiles = new Set(view.taskGroups.length > 0 ? cited : []);

  return new Map(
    view.files.flatMap(({ path }) => {
      const reasons = new Set([
        ...(keyFiles.has(path) ? ["Key file of this change"] : []),
        ...problems
          .filter((found) => found.path === path)
          .map((found) => found.text),
      ]);

      return reasons.size > 0 ? [[path, [...reasons]] as const] : [];
    })
  );
};

const flag = () =>
  el(
    "svg",
    { class: "flag", viewBox: "0 0 12 12", "aria-hidden": "true" },
    el("polygon", {
      points: "2,1 11,1 8.5,4 11,7 3.5,7 3.5,11 2,11",
      fill: "currentColor",
    })
  );

const fileEntry = (
  view: WalkthroughView,
  file: DeliveredFile,
  anchor: string,
  spent: { bytes: number },
  reasons: readonly string[],
  clean: (text: string) => string
) => {
  const action = file.action === "changed" ? "" : ` (${file.action})`;
  // Cleaned whole and then split, because a folder alone does not read as a path and would lose words.
  const path = clean(file.path);
  const folder = path.slice(0, path.length - baseName(path).length);

  const head = [
    el(
      "span",
      { class: "path" },
      ...(reasons.length > 0
        ? [flag(), hidden("Worth special attention"), " "]
        : []),
      el(
        "span",
        { class: "name" },
        ...(folder ? [el("span", { class: "dir" }, folder)] : []),
        el("b", {}, baseName(path)),
        action
      )
    ),
    ...lineCounts(file),
  ];

  const { note, body } = fileContent(view, file, spent);

  const mark = view.shared.includes(file.path)
    ? [
        p(
          "Other commits also changed this file, so its diff holds more than this work."
        ),
      ]
    : [];

  const why = reasons.map((reason) => p(reason));

  if (body === undefined) {
    return el(
      "div",
      { class: "file", id: anchor },
      el("div", { class: "flat" }, ...head),
      ...why,
      p(note),
      ...mark
    );
  }

  // NOTE: the anchor sits inside the fold, so that following a link to it opens the fold, and above the reasons, so that they stay in view.
  return el(
    "details",
    { class: "file" },
    el("summary", {}, ...head),
    el(
      "div",
      { id: anchor },
      ...why,
      ...mark,
      ...(note ? [p(note)] : []),
      ...body
    )
  );
};

const GROUP_TITLES = {
  cited: "Read first",
  source: "Other source",
  docs: "Instructions and docs",
  tests: "Tests",
  generated: "Generated",
} as const;

const groupHeading = (title: string, files: readonly DeliveredFile[]) => [
  `${title} `,
  el("small", {}, plural(files.length, "file")),
];

const changedFiles = (
  view: WalkthroughView,
  clean: (text: string) => string
) => {
  const cited =
    view.story?.ideas.flatMap((idea) => idea.code.map((item) => item.path)) ??
    [];

  const flagged = flagReasons(view, cited);
  const anchors = new Map<string, string>();
  const spent = { bytes: 0 };

  const entry = (file: DeliveredFile) => {
    const anchor = `f-${anchors.size}`;
    anchors.set(file.path, anchor);

    const reasons = flagged.get(file.path) ?? [];

    return fileEntry(view, file, anchor, spent, reasons, clean);
  };

  const taskGroup = ({
    title,
    files: names,
  }: WalkthroughView["taskGroups"][number]) => {
    const files = view.files.filter((file) => names.includes(file.path));
    const marked = files.filter((file) => flagged.has(file.path)).length;

    return files.length > 0
      ? [
          collapsible(
            { class: "fold" },
            [
              ...groupHeading(title, files),
              " ",
              ...(marked > 0
                ? [
                    flag(),
                    ` ${marked}`,
                    hidden(
                      ` ${marked === 1 ? "file" : "files"} worth special attention`
                    ),
                    " ",
                  ]
                : []),
              ...lineCounts({
                added: lineTotal(files, "added"),
                removed: lineTotal(files, "removed"),
              }),
            ],
            ...readingOrder(files, cited, view.scope)
              .flatMap((group) => group.files)
              .map(entry)
          ),
        ]
      : [];
  };

  const plainGroups = () => {
    const ordered = readingOrder(view.files, cited, view.scope);

    return ordered.flatMap(({ group, files }) => [
      // A lone "Read first" heading orders nothing.
      ...(group === "cited" && ordered.length === 1
        ? []
        : [el("h3", {}, ...groupHeading(GROUP_TITLES[group], files))]),
      ...files.map(entry),
    ]);
  };

  const groups =
    view.taskGroups.length > 0
      ? view.taskGroups.flatMap(taskGroup)
      : plainGroups();

  const count = view.files.length;

  return {
    anchors,
    node: collapsible(
      { class: "fold", id: FILES_ANCHOR, open: true },
      [`All ${plural(count, "changed file")}, in reading order`],
      ...groups
    ),
  };
};

// SECTION: unsettled

const risk = (...children: HtmlNode[]) =>
  el("div", { class: "risk" }, ...children);

const problem = (kind: string, recorded: string, plain?: string) =>
  risk(
    p(el("b", {}, `${kind}: `), plain ?? recorded),
    ...detailFold(
      plain === undefined
        ? undefined
        : { label: "The recorded claim", text: recorded }
    )
  );

/** An item that waits for the user: its first sentence stays in view, and the rest folds. */
const decision = (kind: string, recorded: string, reason = "") => {
  const text = recorded.trim();
  const headline = firstSentence(text);
  const rest = text.slice(headline.length).trim();

  const more = [
    ...(rest ? [p(rest)] : []),
    ...(reason.trim()
      ? [
          el(
            "dl",
            { class: "said" },
            el("dt", {}, "Reason for the rejection"),
            el("dd", {}, reason)
          ),
        ]
      : []),
  ];

  return risk(
    p(el("b", {}, `${kind}: `), headline),
    ...(more.length > 0
      ? [collapsible({ class: "detail" }, ["Details"], ...more)]
      : [])
  );
};

const missingName = (row: Criterion) =>
  row.commands
    ? `${criterionName(row)} (no pass for ${row.commands.join(", ")})`
    : criterionName(row);

// An open escalation keeps its finding open, whatever its severity became.
const isOpenFinding = (finding: WalkthroughView["findings"][number]) =>
  finding.escalated === true ||
  finding.ruling === null ||
  (finding.ruling === "rejected" &&
    finding.severity === "MUST" &&
    finding.confirmed !== true);

const openFindingItem = ({
  ruling,
  severity,
  summary,
  rationale,
}: WalkthroughView["findings"][number]) => {
  if (ruling === "rejected") {
    return decision(
      `Rejected ${severity === "MUST" ? "serious " : ""}finding that its reviewer has not confirmed`,
      summary,
      rationale
    );
  }

  return decision(
    ruling === null ? "Open review finding" : "Open decision",
    summary
  );
};

const reviewsUnreadable = (view: WalkthroughView) =>
  view.reviewsUnreadable || view.coverage.state === "unreadable";

const plainGaps = ({ story }: WalkthroughView) =>
  new Map(story?.gaps?.map(({ ref, text }) => [ref, text]));

const claimProblems = (view: WalkthroughView, grade: ClaimRow["grade"]) => {
  const gaps = plainGaps(view);

  return (view.proof?.rows ?? [])
    .filter((row) => row.grade === grade)
    .map((row) => problem(CLAIM_LABELS[grade], row.claim, gaps.get(row.id)));
};

/** What waits for a decision or lacks a result. */
const blockers = (view: WalkthroughView) => {
  const gaps = plainGaps(view);

  return [
    ...view.openEscalations.map((item) =>
      decision("Open decision", item.summary)
    ),
    ...view.findings.filter(isOpenFinding).map(openFindingItem),
    ...claimProblems(view, "failed"),
    ...view.criteria
      .filter((row) => row.state === "missing")
      .map((row) =>
        problem("Missing proof", missingName(row), gaps.get(row.criterion))
      ),
    ...(reviewsUnreadable(view)
      ? [
          risk(
            p("The review records cannot be read, so their result is unknown.")
          ),
        ]
      : []),
  ];
};

/** What no claim and no review has shown. */
const unprovedLines = (view: WalkthroughView) => {
  const unclaimed = view.proof?.gaps?.length ?? 0;

  return [
    ...claimProblems(view, "not proved"),
    ...(unclaimed > 0
      ? [problem("Not proved", `requirements without any claim: ${unclaimed}`)]
      : []),
    ...(view.reviewRounds === 0 && !reviewsUnreadable(view)
      ? [risk(p("No independent review ran on this change."))]
      : []),
  ];
};

const verificationLines = (view: WalkthroughView) => {
  const { proof, proofFinal, owedRechecks, uncoveredFixes } = view;

  if (!proof) {
    return [];
  }

  // Each of these already says why the proof is not final.
  const explained =
    proof.rows.some((row) => row.grade === "failed") ||
    owedRechecks.length > 0 ||
    uncoveredFixes.length > 0;

  return [
    ...proof.concerns
      .filter((concern) => !concern.disposition)
      .map((concern) =>
        risk(
          p(
            el("b", {}, "Open question from verification: "),
            concern.questions
          ),
          ...detailFold({
            label: "Evidence and alternative",
            text: `${concern.evidence} Alternative: ${concern.alternative}`,
          })
        )
      ),
    ...owedRechecks.map((reason) =>
      problem("A repeat verification is still owed", reason)
    ),
    ...uncoveredFixes.map((fix) =>
      problem("A later fix is not covered by any verification", fix.reason)
    ),
    ...(proofFinal || explained
      ? []
      : [
          problem(
            "The recorded proof is not final",
            "issues are open, or a later change needs new proof"
          ),
        ]),
  ];
};

const waivedItems = ({ criteria }: WalkthroughView) => {
  const items = new Map<string, string>();

  for (const row of criteria) {
    for (const item of row.waived ?? []) {
      items.set(
        item.command,
        `${item.command}: waived by the user. Reason: ${item.reason ?? "none recorded"}`
      );
    }

    if (row.state === "waived" && !row.waived) {
      items.set(
        row.criterion,
        `${criterionName(row)}: waived by the user. Reason: ${row.reason ?? "none recorded"}`
      );
    }
  }

  return [...items.values()];
};

const coverageItems = (coverage: Coverage) =>
  coverage.state === "readable"
    ? [
        ...coverage.open.map(
          (slot) =>
            `Reviewer ${slot} did not complete a review of the whole change.`
        ),
        ...coverage.overridden.map(
          ({ slot }) =>
            `Reviewer ${slot} did not complete; the user accepted the review without it.`
        ),
      ]
    : [];

/** Every unsettled item once, as the lines and folds under the risks, so that the status count cannot differ from them. */
const unsettled = (view: WalkthroughView) => {
  const uncovered = new Set(view.uncoveredFixes.map((fix) => fix.commit));

  const lines = [
    ...blockers(view),
    ...unprovedLines(view),
    ...verificationLines(view),
  ];

  const putOff = [
    ...view.deferred,
    ...view.findings
      .filter((finding) => finding.ruling === "deferred")
      .map((finding) => finding.summary),
  ];

  const unreviewed = view.reviewFixes
    .filter((fix) => fix.status !== "re-reviewed" && !uncovered.has(fix.commit))
    .map((fix) => `${fix.reason} (${fix.status})`);

  const groups = (
    [
      [putOff, (count) => `${plural(count, "problem")} put off`],
      [waivedItems(view), (count) => plural(count, "waived check")],
      [
        view.proof?.limits.map((limit) => limit.text) ?? [],
        (count) => plural(count, "recorded limit"),
      ],
      [
        coverageItems(view.coverage),
        (count) => `${plural(count, "gap")} in review coverage`,
      ],
      [unreviewed, (count) => plural(count, "unreviewed fix")],
    ] satisfies [string[], (count: number) => string][]
  ).map(([items, title]) => ({ items: [...new Set(items)], title }));

  return {
    count: groups.reduce((sum, { items }) => sum + items.length, lines.length),
    nodes: [
      ...lines,
      ...groups.flatMap(({ items, title }) =>
        countedFold(title(items.length), items)
      ),
    ],
  };
};

// SECTION: status

const TIERS = { low: "Low risk", med: "Medium risk", high: "High risk" };

const COUNT_WORDS: Readonly<Record<Label, string>> = {
  "Tried live": "tried live",
  "Confirmed by the user": "confirmed by the user",
  "Automated test": "shown by an automated test",
  "Read, not run": "read but not run",
  "Waived by the user": "waived by the user",
  "Not proved": "not proved",
  Failed: "failed",
};

/** "2 tried live", strongest first; a label that nothing carries is left out. */
const labelCounts = (labels: readonly Label[]) =>
  LABELS.toReversed().flatMap((label) => {
    const count = labels.filter((entry) => entry === label).length;

    return count > 0 ? [`${count} ${COUNT_WORDS[label]}`] : [];
  });

/** A claim or check with one of these labels is not counted as checked. */
const UNCHECKED: ReadonlySet<Label> = new Set([
  "Failed",
  "Not proved",
  "Waived by the user",
]);

/** The parts of the proof bar, strongest first. */
const PROOF_PARTS: readonly (readonly [string, ReadonlySet<Label>])[] = [
  ["live", new Set<Label>(["Tried live", "Confirmed by the user"])],
  ["test", new Set<Label>(["Automated test"])],
  ["read", new Set<Label>(["Read, not run"])],
  ["unproved", UNCHECKED],
];

/** Each part is as wide as its share of the labels; the words beside it say the same. */
const proofBar = (labels: readonly Label[]) =>
  el(
    "span",
    { class: "proofbar", "aria-hidden": "true" },
    ...PROOF_PARTS.flatMap(([css, members]) => {
      const count = labels.filter((label) => members.has(label)).length;

      return count > 0 ? [el("i", { class: css, style: `flex:${count}` })] : [];
    })
  );

/** The space keeps the two apart in the plain text of the cold read. */
const cell = (title: HtmlNode, ...line: HtmlNode[]) =>
  el("div", {}, el("b", {}, title), " ", el("span", {}, ...line));

/** The title as a link to its evidence, on a page that holds it. */
const toEvidence = (title: string, anchor: string, detailed: boolean) =>
  detailed ? el("a", { href: `#${anchor}` }, title) : title;

const checkedCell = (view: WalkthroughView, detailed: boolean) => {
  const claims = view.proof?.rows ?? [];

  const labels =
    claims.length > 0
      ? claims.map((row) => CLAIM_LABELS[row.grade])
      : view.criteria
          .filter((row) => row.criterion !== CONTRACT_CRITERION)
          .map((row) => CRITERION_LABELS[row.state]);

  if (labels.length === 0) {
    return cell(
      "No checks recorded",
      "No claim and no acceptance check is recorded."
    );
  }

  const checked = labels.filter((label) => !UNCHECKED.has(label)).length;

  const [unit, done] =
    claims.length > 0 ? ["claim", "checked"] : ["acceptance check", "done"];

  const all = plural(labels.length, unit);
  const live = claims.some((row) => row.grade === "observed");

  const title = toEvidence(
    checked === labels.length
      ? `${all} ${done}`
      : `${checked} of ${all} ${done}`,
    CLAIMS_ANCHOR,
    detailed
  );

  return el(
    "div",
    {},
    el("b", {}, title),
    " ",
    proofBar(labels),
    el(
      "span",
      {},
      `${labelCounts(labels).join(", ")}.${live ? "" : " Nothing was tried live."}`
    )
  );
};

/** "2 findings in plan review" for the reviews that precede the code; empty without one. */
const earlierFindings = ({ findings }: WalkthroughView) => {
  const kinds = findings.map(({ review }) => reviewKindOf(review));

  const earlier = (["design", "plan"] as const).filter((k) =>
    kinds.includes(k)
  );

  const count = kinds.filter((k) => k === "design" || k === "plan").length;

  return count > 0
    ? `${plural(count, "finding")} in ${earlier.join(" and ")} review`
    : "";
};

const reviewCell = (view: WalkthroughView, detailed: boolean) => {
  const linked = (title: string) =>
    view.findings.length > 0
      ? toEvidence(title, FINDINGS_ANCHOR, detailed)
      : title;

  if (reviewsUnreadable(view)) {
    return cell(
      linked("Code review unknown"),
      "The review records cannot be read."
    );
  }

  const earlier = earlierFindings(view);

  if (view.reviewRounds === 0) {
    return cell(
      linked("No code review"),
      earlier ? `${earlier}.` : "No independent review ran."
    );
  }

  const findings = view.findings.filter((finding) => finding.integration);
  const open = findings.filter(isOpenFinding).length;

  return cell(
    linked(
      findings.length > 0
        ? `${plural(findings.length, "code finding")}, ${open > 0 ? `${open} open` : "none open"}`
        : "No code findings"
    ),
    `${plural(view.reviewRounds, "round")} by AI agents${earlier ? `, plus ${earlier}` : ""}.`
  );
};

const status = (view: WalkthroughView, count: number, detailed: boolean) => {
  const open = blockers(view).length;

  return el(
    "div",
    { class: "status" },
    open > 0
      ? {
          ...cell(
            `Needs your decision (${open})`,
            "Each item is listed under the risks."
          ),
          attributes: { class: "ask" },
        }
      : cell(
          "No open blockers",
          "No open decision, open finding, failed claim or check without a result."
        ),
    checkedCell(view, detailed),
    reviewCell(view, detailed),
    cell(
      TIERS[view.risk.tier],
      el(
        "a",
        { href: "#wrong" },
        count > 0 ? `${plural(count, "thing")} to know` : "Nothing unsettled"
      )
    )
  );
};

// SECTION: story parts

const MARK_WORDS: Readonly<Record<PartMark, string>> = {
  new: "New or changed",
  gone: "Problem or removed",
};

/** Parts, names and legend entries are blocks, so the plain text of the cold read keeps them apart. */
const diagram = (rows: readonly DiagramRow[] | undefined) => {
  if (!rows) {
    return [];
  }

  const used = new Set<PartMark>();

  const box = (part: string) => {
    const { text, mark } = markedPart(part);

    if (mark === undefined) {
      return el("div", {}, text);
    }

    used.add(mark);

    return el("div", { class: mark }, hidden(`${MARK_WORDS[mark]}: `), text);
  };

  const drawn = rows.map(({ name, steps }) =>
    el(
      "div",
      { class: "dr" },
      ...(name === undefined ? [] : [el("b", {}, name)]),
      el(
        "ol",
        {},
        ...steps.map((step) => el("li", {}, ...[step].flat().map(box)))
      )
    )
  );

  const legend = (["new", "gone"] as const).flatMap((mark) =>
    used.has(mark)
      ? [el("li", {}, el("i", { class: mark }), MARK_WORDS[mark])]
      : []
  );

  return [
    el(
      "div",
      {
        class: rows.some((row) => row.name !== undefined) ? "dg lab" : "dg",
        style: `--cols:${Math.max(...rows.map((row) => row.steps.length))}`,
      },
      ...drawn,
      ...(legend.length === 0 ? [] : [el("ul", { class: "legend" }, ...legend)])
    ),
  ];
};

const ideas = (
  view: WalkthroughView,
  story: Story,
  anchors: ReadonlyMap<string, string>,
  figuresOf: Figures
) =>
  story.ideas.map((idea, index) => {
    const title = `${index + 1}. ${idea.title}`;

    const content = [
      el(
        "dl",
        { class: "ba" },
        el("dt", {}, "Before"),
        el("dd", {}, idea.before),
        el("dt", {}, "After"),
        el("dd", {}, idea.after)
      ),
      ...diagram(idea.diagram),
      ...idea.code.map((citation) => excerpt(view, anchors, citation)),
      proofLines(view, idea, figuresOf),
      ...detailFold(idea.detail),
    ];

    return index < MAIN_IDEAS
      ? el("section", { class: "idea" }, el("h3", {}, title), ...content)
      : el("details", { class: "idea" }, el("summary", {}, title), ...content);
  });

const storyNotice = (view: WalkthroughView) => {
  if (view.story) {
    return [];
  }

  if (view.storyProblems.length === 0) {
    return [
      el(
        "p",
        { class: "alert" },
        "The written explanation of this change is missing."
      ),
    ];
  }

  return [
    el(
      "p",
      { class: "alert" },
      "The written explanation of this change is left out because it has problems:"
    ),
    list(view.storyProblems.map(({ part, message }) => `${part}: ${message}`)),
  ];
};

const NOT_WRITTEN = "Not written.";

const why = ({ story }: WalkthroughView) => [
  el("h2", {}, "Why this change"),
  ...(story
    ? [p(story.why.text), ...detailFold(story.why.detail)]
    : [p(NOT_WRITTEN)]),
];

const whatChanged = (
  view: WalkthroughView,
  anchors: ReadonlyMap<string, string>,
  figuresOf: Figures
) => {
  const { story } = view;

  return [
    el("h2", {}, "What changed"),
    ...(story
      ? [...diagram(story.diagram), ...ideas(view, story, anchors, figuresOf)]
      : [p("Not written. The changed files are listed under Full detail.")]),
  ];
};

// SECTION: what could still go wrong

/** Names each commit, because a range would also take back other people's commits. */
const revertAll = ({ commits }: WalkthroughView) =>
  commits.length > 1
    ? [
        p("This command takes back every commit of this work, newest first:"),
        command(
          `git revert ${commits.map(shortCommit).toReversed().join(" ")}`
        ),
      ]
    : [];

const undo = (view: WalkthroughView) => {
  const { story } = view;
  const revert = revertAll(view);

  return story || revert.length > 0
    ? [
        risk(
          p(el("b", {}, "To undo it: "), story?.undo.text ?? NOT_WRITTEN),
          ...revert,
          ...detailFold(story?.undo.detail)
        ),
      ]
    : [];
};

const couldGoWrong = (view: WalkthroughView, open: readonly HtmlNode[]) => [
  el("h2", { id: "wrong" }, "What could still go wrong"),
  p(
    el("b", {}, `${TIERS[view.risk.tier]}: `),
    view.risk.reason ?? "No reason recorded."
  ),
  ...(view.story?.risks.map((item) =>
    risk(p(item.text), p(item.effect), ...detailFold(item.detail))
  ) ?? []),
  ...open,
  ...undo(view),
];

const checkYourself = (
  view: WalkthroughView,
  anchors: ReadonlyMap<string, string>
) => [
  el("h2", {}, "Check it yourself"),
  view.story
    ? el(
        "ol",
        { class: "steps" },
        ...view.story.checks.map((check) => {
          const anchor =
            check.path === undefined ? undefined : anchors.get(check.path);

          let target: HtmlNode[] = [];

          if (check.run !== undefined) {
            target = [command(check.run)];
          } else if (anchor !== undefined) {
            target = [" ", el("a", { href: `#${anchor}` }, "Open the diff")];
          } else if (check.path !== undefined) {
            target = [` File: ${check.path}`];
          }

          return el(
            "li",
            {},
            el("b", {}, check.title),
            `: ${check.why}`,
            ...target,
            ...detailFold(check.detail)
          );
        })
      )
    : p(NOT_WRITTEN),
];

// SECTION: full detail

const claimEntry = (row: ClaimRow, figures: readonly HtmlNode[]) => {
  const observed = [row.action, row.observed].filter(Boolean).join(" → ");
  const addresses = row.evidence.filter((entry) => HTTPS_LINK.test(entry));

  return el(
    "div",
    { class: "risk" },
    p(chip(CLAIM_LABELS[row.grade]), ` ${row.claim}`),
    ...(row.reason === undefined ? [] : [p(row.reason)]),
    ...(observed ? [p(observed)] : []),
    ...(row.source.length > 0 ? [p(`Read: ${row.source.join(", ")}`)] : []),
    ...(addresses.length > 0 ? [p(`Evidence: ${addresses.join(" ")}`)] : []),
    ...figures
  );
};

const criterionEntry = (row: Criterion) => {
  let note = "";

  if (row.state === "waived") {
    note = waiverReasons(row).join("; ");
  } else if (row.state === "inspected") {
    note = row.evidence ?? "";
  }

  return el(
    "div",
    { class: "risk" },
    p(chip(CRITERION_LABELS[row.state]), ` ${criterionName(row)}`),
    ...(note ? [p(note)] : [])
  );
};

const SEVERITY_WORDS: Readonly<Record<Severity, string>> = {
  MUST: "Serious",
  SHOULD: "Moderate",
  CONSIDER: "Minor",
};

export const severityWord = (severity: string) =>
  isSeverity(severity) ? SEVERITY_WORDS[severity] : severity;

export const OTHER_KIND = "Other";

export const KIND_NAMES: Readonly<Record<IssueCategory, string>> = {
  intent: "Spec mismatch",
  correctness: "Correctness",
  testing: "Testing",
  reliability: "Reliability",
  architecture: "Architecture",
  decomposition: "Task split",
  operability: "Operation",
  usability: "Usability",
  maintainability: "Maintainability",
  standards: "Project rules",
  security: "Security",
  performance: "Performance",
  compatibility: "Compatibility",
  adjacent: "Outside the change",
  uncategorized: OTHER_KIND,
};

const isKind = (category: string): category is IssueCategory =>
  Object.hasOwn(KIND_NAMES, category);

const RULING_WORDS: Readonly<Record<FindingRuling, string>> = {
  accepted: "Accepted",
  rejected: "Rejected",
  duplicate: "Duplicate",
  deferred: "Deferred",
};

const SECTION_ID =
  /^(?:(?:Task|Increment|Decision)\s+)?(?:T|I|AD-)\d+\b[\s:.)\u2013\u2014-]*/iu;

/** A code line or a section title; any other location can hold free text or a path outside the repository. */
const whereText = (locus = "") => {
  if (isUnresolvedLocus(locus)) {
    return "";
  }

  const code = parseCodeLocus(locus);

  if (code) {
    return `${code.file}, line ${code.line}`;
  }

  const section = locus.trim();

  return section.startsWith("\u00A7")
    ? section.slice(1).trim().replace(SECTION_ID, "")
    : "";
};

type Finding = WalkthroughView["findings"][number];

const severityChip = ({ severity, downgradedFrom }: Finding) =>
  el(
    "span",
    {
      class: isSeverity(severity)
        ? `chip sev ${severity.toLowerCase()}`
        : "chip",
    },
    downgradedFrom === undefined
      ? severityWord(severity)
      : `${severityWord(severity)}, rated down from ${severityWord(downgradedFrom).toLowerCase()}`
  );

const findingEntry = (finding: Finding) => {
  const { category, ruling, rationale, summary, fix } = finding;
  const { fromReason, headline, rest } = headlineParts(finding);
  const reviewers = finding.reviewers ?? [];

  let kind: string | undefined;

  if (category !== undefined && category !== "") {
    kind = isKind(category) ? KIND_NAMES[category] : OTHER_KIND;
  }

  const where = whereText(finding.locus);

  const said = [
    ...(fromReason
      ? [
          ["Reason, continued", rest],
          ["Problem", summary],
        ]
      : [
          ["Problem, continued", rest],
          ["Reason", rationale],
        ]),
    fix
      ? [
          `Chosen fix (${fix.proposed ? "the reviewer's proposal" : "different from the reviewer's proposal"})`,
          fix.text,
        ]
      : [],
    ["Fix made", (finding.fixesMade ?? []).join("; ")],
    ["Where", where],
  ].flatMap(([label = "", text = ""]) =>
    text.trim() === "" ? [] : [el("dt", {}, label), el("dd", {}, text)]
  );

  return el(
    "div",
    { class: "finding" },
    p(
      severityChip(finding),
      " ",
      el(
        "span",
        { class: ruling === "accepted" ? "chip kept" : "chip" },
        ruling ? RULING_WORDS[ruling] : "Open"
      ),
      " ",
      el(
        "span",
        { class: "meta" },
        [
          kind,
          reviewers.length > 0
            ? `Found by ${reviewers.join(", ")}`
            : "Reviewer not recorded",
        ]
          .filter(Boolean)
          .join(" \u00B7 ")
      )
    ),
    p(headline),
    ...(said.length > 0
      ? [
          collapsible(
            { class: "detail" },
            ["Details"],
            el("dl", { class: "said" }, ...said)
          ),
        ]
      : [])
  );
};

/** The order of the rounds: design, plan, code, then any other review. */
const KIND_ORDER = ["design", "plan", "code"] as const;

const KIND_TITLES = [
  "Design review",
  "Plan review",
  "Code review",
  "Review",
] as const;

const kindRank = (review: string) => {
  const kind = reviewKindOf(review);

  return kind ? KIND_ORDER.indexOf(kind) : KIND_ORDER.length;
};

/** The completed rounds in the order of the work, each with its title; several reviews of one kind get a number. */
const orderedRounds = ({ completedRounds }: WalkthroughView) => {
  const reviews = [...Map.groupBy(completedRounds, ({ review }) => review)]
    .map(([review, rounds]) => {
      const ordered = rounds.toSorted((a, b) => a.round - b.round);

      return {
        review,
        rank: kindRank(review),
        start: ordered[0]?.startSeq ?? Number.POSITIVE_INFINITY,
        rounds: ordered,
      };
    })
    .toSorted(
      (a, b) =>
        a.rank - b.rank ||
        // Two reviews without a start give NaN, which the name then settles.
        a.start - b.start ||
        a.review.localeCompare(b.review)
    );

  return reviews.flatMap((entry) => {
    const alike = reviews.filter(({ rank }) => rank === entry.rank);
    const number = alike.length > 1 ? ` ${alike.indexOf(entry) + 1}` : "";

    return entry.rounds.map(({ round }) => ({
      review: entry.review,
      round,
      title: `${KIND_TITLES[entry.rank]}${number}, round ${round}`,
    }));
  });
};

const severityRank = ({ severity }: Finding) =>
  isSeverity(severity) ? SEVERITIES.indexOf(severity) : SEVERITIES.length;

const countedFindings = (findings: readonly Finding[]) => {
  const duplicates = findings.filter(
    ({ ruling }) => ruling === "duplicate"
  ).length;

  const total = plural(findings.length, "finding");

  return duplicates > 0
    ? `${total} (${plural(duplicates, "duplicate")})`
    : total;
};

const roundFold = (title: string, findings: readonly Finding[]) => {
  const counts = SEVERITIES.flatMap((severity) => {
    const count = findings.filter((item) => item.severity === severity).length;

    return count > 0
      ? [`${count} ${SEVERITY_WORDS[severity].toLowerCase()}`]
      : [];
  });

  const total = findings.length > 0 ? countedFindings(findings) : "no findings";

  return collapsible(
    {
      class: "fold",
      ...(findings.some((item) => item.ruling === null) && {
        open: true as const,
      }),
    },
    [
      `${title} \u2014 ${total}${counts.length > 0 ? `: ${counts.join(", ")}` : ""}`,
    ],
    ...(findings.length > 0
      ? findings
          .toSorted((a, b) => severityRank(a) - severityRank(b))
          .map(findingEntry)
      : [p("This round raised no findings.")])
  );
};

const anchored = (...children: HtmlNode[]) =>
  el("div", { id: FINDINGS_ANCHOR }, ...children);

const reviewFold = (view: WalkthroughView) => {
  const unreadable = reviewsUnreadable(view);

  if (unreadable && view.findings.length === 0) {
    return fold(
      "Review findings cannot be read",
      anchored(p("The review records cannot be read."))
    );
  }

  const rounds = orderedRounds(view);

  return fold(
    `${countedFindings(view.findings)} in ${plural(rounds.length, "review round")}`,
    anchored(
      ...(unreadable
        ? [p("Some review records cannot be read, so rounds may be missing.")]
        : []),
      ...(view.findings.some((item) => item.ruling === "duplicate")
        ? [
            p(
              "A duplicate repeats another finding. Reviews counts both as one issue."
            ),
          ]
        : []),
      ...rounds.map(({ review, round, title }) =>
        roundFold(
          title,
          view.findings.filter(
            (item) => item.review === review && item.round === round
          )
        )
      )
    )
  );
};

const questionFold = (view: WalkthroughView) => {
  const ruled =
    view.proof?.concerns.filter((concern) => concern.disposition) ?? [];

  return ruled.length > 0
    ? [
        fold(
          plural(ruled.length, "answered verification question"),
          ...ruled.map((concern) =>
            el(
              "div",
              { class: "risk" },
              p(el("b", {}, "Question: "), concern.questions),
              p(
                `${concern.disposition?.ruling}: ${concern.disposition?.rationale}`
              )
            )
          )
        ),
      ]
    : [];
};

const departureFold = (view: WalkthroughView) => {
  const groups = (
    [
      [
        "Changes to the plan or spec",
        view.edits.map(
          (edit) =>
            `Changed the ${edit.artifact} (${edit.class}): ${edit.rationale}`
        ),
      ],
      ["Departures from the spec", view.deviations],
      ["Files outside the plan", view.unplanned],
      [
        "Fixes after review",
        view.reviewFixes.map((fix) => `${fix.reason} (${fix.status})`),
      ],
    ] as const
  ).filter(([, items]) => items.length > 0);

  const total = groups.reduce((sum, [, items]) => sum + items.length, 0);

  return fold(
    `${plural(total, "departure")} from the plan`,
    ...(total > 0
      ? groups.flatMap(([title, items]) => [
          el("h3", {}, `${title} (${items.length})`),
          list(items),
        ])
      : [p("None.")])
  );
};

const fullDetail = (
  view: WalkthroughView,
  files: HtmlElement,
  figuresOf: Figures
) => {
  const claims = view.proof?.rows ?? [];

  return [
    el("h2", {}, "Full detail"),
    files,
    fold(
      `All ${plural(claims.length, "claim")} and ${plural(view.criteria.length, "check")}`,
      el("h3", { id: CLAIMS_ANCHOR }, "Claims"),
      ...(claims.length > 0
        ? claims.map((row) => claimEntry(row, figuresOf(row.id)))
        : [p("None recorded.")]),
      el("h3", {}, "Checks"),
      ...view.criteria.map(criterionEntry)
    ),
    reviewFold(view),
    ...questionFold(view),
    departureFold(view),
  ];
};

// SECTION: page

const updateList = ({ story, updates, followUpOpen }: WalkthroughView) => {
  if (updates.length === 0) {
    return [];
  }

  const items = updates.map((commits, index) => {
    let where = commitNames(commits);

    if (followUpOpen && index === updates.length - 1) {
      where =
        commits.length > 0
          ? `${commitNames(commits)}; the rest is not delivered yet`
          : "Not delivered yet";
    }

    return el(
      "li",
      {},
      story?.updates?.[index] ?? "No description yet",
      " ",
      el("small", {}, where)
    );
  });

  return [
    el(
      "section",
      { class: "updates" },
      el("h2", {}, "Updated since the first version"),
      el("ol", {}, ...items)
    ),
  ];
};

const header = (view: WalkthroughView, detailed: boolean) => {
  const { branch, commits, noop, updates, followUpOpen } = view;

  const changed = `${plural(view.files.length, "file")} changed`;
  const lines = `${plural(lineTotal(view.files, "added"), "line")} added, ${lineTotal(view.files, "removed")} removed`;
  const on = branch === null ? "" : ` on ${branch}`;
  const delivered = commits.length > 0;
  const held = noop && updates.length === 0 ? " already held this change" : "";

  const delivery = delivered
    ? `${commitNames(commits)}${on}${held}`
    : `Not delivered${on}`;

  const pending = delivered
    ? "The latest update is not delivered yet."
    : "This change is not delivered yet.";

  return [
    el("h1", {}, view.story?.title ?? view.planTitle),
    ...(view.story ? [el("p", { class: "lead" }, view.story.outcome)] : []),
    el(
      "p",
      { class: "meta" },
      `${delivery} · `,
      view.files.length > 0
        ? toEvidence(changed, FILES_ANCHOR, detailed)
        : changed,
      `, ${lines}`
    ),
    ...(followUpOpen || !delivered
      ? [el("p", { class: "alert" }, pending)]
      : []),
    ...storyNotice(view),
    ...updateList(view),
  ];
};

/** An icon of the theme switch; the colour is an SVG attribute because the style holds palette colours only. */
const themeIcon = (name: "moon" | "sun", ...shapes: HtmlNode[]) =>
  el(
    "svg",
    {
      class: name,
      viewBox: "0 0 24 24",
      "aria-hidden": "true",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    },
    ...shapes
  );

/** One checkbox that the style reads, so the reader switches the theme without a script; checked means the theme that the browser does not report. */
const themeSwitch = () =>
  el(
    "label",
    { class: "theme" },
    el("input", {
      type: "checkbox",
      id: "theme",
      "aria-label": "Switch between light and dark theme",
    }),
    themeIcon(
      "moon",
      el("path", { d: "M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z" })
    ),
    themeIcon(
      "sun",
      el("circle", { cx: "12", cy: "12", r: "4" }),
      el("path", {
        d: "M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4",
      })
    )
  );

const head = (title: string) =>
  el(
    "head",
    {},
    el("meta", { charset: "utf-8" }),
    el("meta", {
      "http-equiv": "Content-Security-Policy",
      content: "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
    }),
    el("meta", {
      name: "viewport",
      content: "width=device-width,initial-scale=1",
    }),
    el("meta", { name: "color-scheme", content: "light dark" }),
    el("title", {}, title),
    styleElement(WALKTHROUGH_CSS)
  );

const page = (
  view: WalkthroughView,
  measured: readonly HtmlNode[],
  detailed: boolean
): HtmlElement => {
  const clean = recordCleaner(view);
  const files = changedFiles(view, clean);
  const figuresOf = claimFigures(view);
  const open = unsettled(view);

  return cleanTree(
    el(
      "html",
      { lang: "en" },
      head(view.story?.title ?? view.planTitle),
      el(
        "body",
        {},
        el(
          "main",
          {},
          themeSwitch(),
          ...header(view, detailed),
          status(view, open.count, detailed),
          ...why(view),
          ...whatChanged(view, files.anchors, figuresOf),
          ...couldGoWrong(view, open.nodes),
          ...checkYourself(view, files.anchors),
          ...(detailed ? fullDetail(view, files.node, figuresOf) : []),
          ...measured
        )
      )
    ),
    clean,
    textCleaner(view)
  );
};

/** The writer of the file adds the doctype. `measured` holds the sections of `measuredSections`. */
export const walkthroughPage = (
  view: WalkthroughView,
  measured: readonly HtmlNode[] = []
) => page(view, measured, true);

/** The page without its measured sections and `Full detail`, which no story can change. */
export const coldReadPage = (view: WalkthroughView) => page(view, [], false);
