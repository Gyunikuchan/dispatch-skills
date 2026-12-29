// The walkthrough page of a delivered change: pure markup from a prepared view, safe to pass on.
import { escapeRegExp } from "../lib/escape-regexp.ts";
import { toPosixPath } from "../lib/fs-ext.ts";
import { STATE_DIR } from "../lib/session-paths.ts";
import type { Coverage } from "./coverage.ts";
import { lineTotal, readingOrder } from "./delivered-diff.ts";
import { el, styleElement } from "./domain/html.ts";
import type { HtmlElement, HtmlNode } from "./domain/html.ts";
import { CONTRACT_CRITERION } from "./domain/ids.ts";
import type { DeliveredFile } from "./domain/patch.ts";
import { includeSpec } from "./domain/pathspec.ts";
import { HTTPS_LINK, imageType, isScreenshot } from "./domain/relative-path.ts";
import { plural, stripControls } from "./domain/sanitize.ts";
import { isSeverity } from "./domain/severity.ts";
import type { FindingRuling, Severity } from "./domain/severity.ts";
import {
  citedRecord,
  criterionName,
  excerptRows,
  internalIdPattern,
  MAIN_IDEAS,
  PATH_SOURCE,
  recordedWords,
} from "./domain/story.ts";
import type { Story, StoryProblem } from "./domain/story.ts";
import type { ClaimRow, CriterionStatus } from "./domain/types.ts";
import { markedRows } from "./domain/word-diff.ts";
import type { RowPart } from "./domain/word-diff.ts";
import type { LateFixScope } from "./late-fix-paths.ts";
import type { ProofView } from "./proof-view.ts";
import { VERIFICATION_DIR } from "./verification-layout.ts";
import { collapsible } from "./walkthrough-parts.ts";
import { WALKTHROUGH_CSS } from "./walkthrough-style.ts";

export const FILE_DIFF_BYTES = 65_536;
export const PAGE_DIFF_BYTES = 1024 * 1024;
export const FINDINGS_ANCHOR = "all-findings";
export const IMAGE_BYTES = 2 * 1024 * 1024;
export const PAGE_IMAGE_BYTES = 8 * 1024 * 1024;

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
  findings: readonly {
    /** A finding of the integration code review. */
    integration: boolean;
    /** An open escalation already names this finding. */
    escalated?: boolean;
    summary: string;
    severity: string;
    ruling: FindingRuling | null;
    rationale: string;
    /** True once the reviewer confirmed the rejection of a `MUST` finding. */
    confirmed?: boolean;
    downgradedFrom?: string;
    /** As the reviews section names them; shown in the closed fold only. */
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

/** Cleans recorded text of what only the records use: session files, hashes other than the delivered commits, and internal IDs. */
const recordCleaner = (view: WalkthroughView) => {
  const clean = textCleaner(view);
  const files = sessionNames(view);
  const ids = internalIdPattern(view.ids);
  const delivered = [...view.commits, ...view.updates.flat()];

  return (text: string) =>
    (files ? clean(text).replaceAll(files, "[session file]") : clean(text))
      .replaceAll(COMMIT_OR_TREE, (found: string, path?: string) =>
        path !== undefined ||
        delivered.some((commit) => commit.startsWith(found))
          ? found
          : "[hash]"
      )
      .replaceAll(ids, (found: string, path?: string) => path ?? "[id]");
};

/** Cleans the finished tree, so no part can forget it; diff text, the style and image data stay as they are, and a command keeps its hashes and IDs. */
const cleanTree = (
  node: HtmlElement,
  clean: (text: string) => string,
  asCommand: (text: string) => string
): HtmlElement => {
  if (node.raw === true || node.attributes["class"] === "diff") {
    return node;
  }

  const own = node.attributes["class"] === "cmd" ? asCommand : clean;

  return {
    ...node,
    attributes: Object.fromEntries(
      Object.entries(node.attributes).map(([name, value]) => [
        name,
        value === true || name === "src" ? value : own(value),
      ])
    ),
    children: node.children.map((child) =>
      typeof child === "string" ? own(child) : cleanTree(child, own, asCommand)
    ),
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

  for (const row of [
    ...cited.flatMap((ref) => rows.filter(({ id }) => id === ref)),
    ...rows,
  ]) {
    const captioned = new Map<string, HtmlElement[]>();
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
          el("img", {
            alt: caption,
            src: `data:image/${imageType(entry)};base64,${Buffer.from(bytes).toString("base64")}`,
          }),
        ]);
        continue;
      }

      leftOut.push(p(`Screenshot left out: ${left}.`));
    }

    figures.set(row.id, [
      ...(figures.get(row.id) ?? []),
      ...[...captioned].map(([caption, images]) =>
        el("figure", {}, ...images, el("figcaption", {}, caption))
      ),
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

    return el(
      "li",
      {},
      chip(
        LABELS.find((label) => proofs.some((item) => item.label === label)) ??
          "Not proved"
      ),
      el(
        "div",
        {},
        ...words,
        ...(reasons.length > 0
          ? [p(`Reason for the waiver: ${reasons.join("; ")}`)]
          : []),
        ...proofs.flatMap((item) => figuresOf(item.ref))
      )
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
                  ? p(words)
                  : p(el("b", {}, lead), ` ${words}`)
              )
            )
          )
        : [line(proofs, [p(text)])];
    })
  );
};

// SECTION: code

const diffBlock = (rows: readonly RowPart[][], attributes = {}) =>
  el(
    "pre",
    { ...attributes, class: "diff" },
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
  anchor: string,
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

    return { note: "", body: [diffBlock(marked, { id: anchor })] };
  }

  const { base, commit } = view.diffRange;

  return {
    note: "Diff left out because of its size. In the repository, this command prints it:",
    body: [
      command(`git diff ${base} ${commit} -- "${includeSpec(file.path)}"`),
    ],
  };
};

const fileEntry = (
  view: WalkthroughView,
  file: DeliveredFile,
  anchor: string,
  spent: { bytes: number }
) => {
  const action = file.action === "changed" ? "" : ` (${file.action})`;

  const head = [
    el("span", { class: "path" }, `${file.path}${action}`),
    ...lineCounts(file),
  ];

  const { note, body } = fileContent(view, file, anchor, spent);

  const mark = view.shared.includes(file.path)
    ? [
        p(
          "Other commits also changed this file, so its diff holds more than this work."
        ),
      ]
    : [];

  if (body === undefined) {
    return el(
      "div",
      { class: "file", id: anchor },
      el("div", { class: "flat" }, ...head),
      p(note),
      ...mark
    );
  }

  // NOTE: the anchor sits inside the fold, so that following a link to it opens the fold.
  return el(
    "details",
    { class: "file" },
    el("summary", {}, ...head),
    ...mark,
    ...(note ? [el("p", { id: anchor }, note)] : []),
    ...body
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

const changedFiles = (view: WalkthroughView) => {
  const cited =
    view.story?.ideas.flatMap((idea) => idea.code.map((item) => item.path)) ??
    [];

  const anchors = new Map<string, string>();
  const spent = { bytes: 0 };

  const entry = (file: DeliveredFile) => {
    const anchor = `f-${anchors.size}`;
    anchors.set(file.path, anchor);

    return fileEntry(view, file, anchor, spent);
  };

  const taskGroup = ({
    title,
    files: names,
  }: WalkthroughView["taskGroups"][number]) => {
    const files = view.files.filter((file) => names.includes(file.path));

    return files.length > 0
      ? [
          collapsible(
            { class: "fold" },
            [
              ...groupHeading(title, files),
              " ",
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

  const groups =
    view.taskGroups.length > 0
      ? view.taskGroups.flatMap(taskGroup)
      : readingOrder(view.files, cited, view.scope).flatMap(
          ({ group, files }) => [
            el("h3", {}, ...groupHeading(GROUP_TITLES[group], files)),
            ...files.map(entry),
          ]
        );

  const count = view.files.length;

  return {
    anchors,
    node: collapsible(
      { class: "fold", open: true },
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

const missingName = (row: Criterion) =>
  row.commands
    ? `${criterionName(row)} (no pass for ${row.commands.join(", ")})`
    : criterionName(row);

const isOpenFinding = (finding: WalkthroughView["findings"][number]) =>
  finding.ruling === null ||
  (finding.ruling === "rejected" &&
    finding.severity === "MUST" &&
    finding.confirmed !== true);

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
      problem("Open decision", item.summary)
    ),
    ...view.findings
      .filter((finding) => isOpenFinding(finding) && finding.escalated !== true)
      .map((finding) =>
        problem(
          finding.ruling === null
            ? "Open review finding"
            : "Rejected serious finding that its reviewer has not confirmed",
          finding.summary
        )
      ),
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

const status = (view: WalkthroughView, count: number) => {
  const open = blockers(view).length;

  return el(
    "div",
    { class: "status" },
    el(
      "div",
      {},
      el(
        "b",
        {},
        open > 0 ? `Needs your decision (${open})` : "No open blockers"
      ),
      el(
        "span",
        {},
        open > 0
          ? "Each item is listed under the risks."
          : "No open decision or review finding, no failed claim and no acceptance check without a result."
      )
    ),
    el(
      "div",
      {},
      el("b", {}, TIERS[view.risk.tier]),
      el("span", {}, view.risk.reason ?? "No reason recorded.")
    ),
    el(
      "div",
      {},
      el(
        "b",
        {},
        count > 0 ? `${plural(count, "thing")} to know` : "Nothing unsettled"
      ),
      el(
        "span",
        {},
        el("a", { href: "#wrong" }, "See what could still go wrong")
      )
    )
  );
};

// SECTION: story parts

const flowRow = (name: string, side: string, steps: readonly string[]) =>
  el(
    "div",
    { class: "row" },
    el("b", {}, name),
    el(
      "ol",
      { class: `flow ${side}` },
      ...steps.map((step) => el("li", {}, step))
    )
  );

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
      ? [
          ...(story.flow
            ? [
                flowRow("Before", "before", story.flow.before),
                flowRow("After", "after", story.flow.after),
              ]
            : []),
          ...ideas(view, story, anchors, figuresOf),
        ]
      : [p("Not written. The changed files are listed under Full detail.")]),
  ];
};

// SECTION: how it was checked

const COUNT_WORDS: Readonly<Record<Label, string>> = {
  "Tried live": "tried live",
  "Confirmed by the user": "confirmed by the user",
  "Automated test": "shown by an automated test",
  "Read, not run": "read but not run",
  "Waived by the user": "waived by the user",
  "Not proved": "not proved",
  Failed: "failed",
};

const proofCounts = (view: WalkthroughView) => {
  const claims = view.proof?.rows ?? [];

  const labels =
    claims.length > 0
      ? claims.map((row) => CLAIM_LABELS[row.grade])
      : view.criteria
          .filter((row) => row.criterion !== CONTRACT_CRITERION)
          .map((row) => CRITERION_LABELS[row.state]);

  const counts = LABELS.toReversed().flatMap((label) => {
    const count = labels.filter((entry) => entry === label).length;

    return count > 0 ? [`${count} ${COUNT_WORDS[label]}`] : [];
  });

  const unit = claims.length > 0 ? "claim" : "acceptance check";

  return counts.length > 0
    ? `${plural(labels.length, unit)} for this change: ${counts.join(", ")}.`
    : "No claim and no acceptance check is recorded.";
};

const reviewResult = (view: WalkthroughView) => {
  if (reviewsUnreadable(view)) {
    return "The review records cannot be read.";
  }

  if (view.reviewRounds === 0) {
    return "No independent review ran.";
  }

  const findings = view.findings.filter((finding) => finding.integration);
  const open = findings.filter(isOpenFinding).length;

  return `${plural(view.reviewRounds, "round")} of code review, ${plural(findings.length, "finding")}, ${open > 0 ? `${open} open` : "none open"}.`;
};

const howChecked = (view: WalkthroughView) => {
  const live =
    view.proof?.rows.some((row) => row.grade === "observed") === true;

  return [
    el("h2", {}, "How it was checked"),
    el(
      "div",
      { class: "checked" },
      p(proofCounts(view)),
      ...(live ? [] : [p("Nothing was tried live.")]),
      p(reviewResult(view)),
      p(
        view.reviewRounds > 0
          ? "AI agents did the work, the tests and the reviews."
          : "AI agents did the work and the tests."
      )
    ),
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

const findingEntry = (finding: WalkthroughView["findings"][number]) => {
  const ruling = finding.ruling ?? "open";

  const lowered =
    finding.downgradedFrom === undefined
      ? ""
      : `, rated down from ${severityWord(finding.downgradedFrom).toLowerCase()}`;

  const reviewers = finding.reviewers ?? [];

  return el(
    "div",
    { class: "risk" },
    p(
      el("b", {}, `${severityWord(finding.severity)}${lowered}, ${ruling}: `),
      finding.summary
    ),
    ...(finding.rationale ? [p(finding.rationale)] : []),
    ...(reviewers.length > 0 ? [p(`Found by ${reviewers.join(", ")}`)] : [])
  );
};

const reviewFold = (view: WalkthroughView) => {
  const ruled =
    view.proof?.concerns.filter((concern) => concern.disposition) ?? [];

  return fold(
    `${plural(view.findings.length, "finding")} from all reviews and ${plural(ruled.length, "answered verification question")}`,
    el("div", { id: FINDINGS_ANCHOR }, ...view.findings.map(findingEntry)),
    ...ruled.map((concern) =>
      el(
        "div",
        { class: "risk" },
        p(el("b", {}, "Question: "), concern.questions),
        p(`${concern.disposition?.ruling}: ${concern.disposition?.rationale}`)
      )
    )
  );
};

const departureFold = (view: WalkthroughView) => {
  const items = [
    ...view.edits.map(
      (edit) =>
        `Changed the ${edit.artifact} (${edit.class}): ${edit.rationale}`
    ),
    ...view.deviations.map((text) => `Departure: ${text}`),
    ...view.unplanned.map((file) => `File outside the plan: ${file}`),
    ...view.reviewFixes.map(
      (fix) => `Fix after review: ${fix.reason} (${fix.status})`
    ),
  ];

  return fold(
    `${plural(items.length, "departure")} from the plan`,
    items.length > 0 ? list(items) : p("None.")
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
      el("h3", {}, "Claims"),
      ...(claims.length > 0
        ? claims.map((row) => claimEntry(row, figuresOf(row.id)))
        : [p("None recorded.")]),
      el("h3", {}, "Checks"),
      ...view.criteria.map(criterionEntry)
    ),
    reviewFold(view),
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

const header = (view: WalkthroughView) => {
  const { branch, commits, noop, updates, followUpOpen } = view;

  const size = `${plural(view.files.length, "file")} changed, ${plural(lineTotal(view.files, "added"), "line")} added, ${lineTotal(view.files, "removed")} removed`;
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
    el("p", { class: "meta" }, `${delivery} · ${size}`),
    ...(followUpOpen || !delivered
      ? [el("p", { class: "alert" }, pending)]
      : []),
    ...storyNotice(view),
    ...updateList(view),
  ];
};

/** Three radios that the style reads, so the reader picks a theme without a script. */
const themeSwitch = () =>
  el(
    "div",
    { class: "theme", role: "radiogroup", "aria-label": "Colour theme" },
    ...["Auto", "Light", "Dark"].flatMap((label, index) => {
      const id = `theme-${label.toLowerCase()}`;

      return [
        el("input", {
          type: "radio",
          name: "theme",
          id,
          ...(index === 0 && { checked: true as const }),
        }),
        el("label", { for: id }, label),
      ];
    })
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

/** The writer of the file adds the doctype. `measured` holds the sections of `measuredSections`, which the cold read leaves out. */
export const walkthroughPage = (
  view: WalkthroughView,
  measured: readonly HtmlNode[] = []
): HtmlElement => {
  const files = changedFiles(view);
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
          ...header(view),
          status(view, open.count),
          ...why(view),
          ...whatChanged(view, files.anchors, figuresOf),
          ...howChecked(view),
          ...couldGoWrong(view, open.nodes),
          ...checkYourself(view, files.anchors),
          ...measured,
          ...fullDetail(view, files.node, figuresOf)
        )
      )
    ),
    recordCleaner(view),
    textCleaner(view)
  );
};
