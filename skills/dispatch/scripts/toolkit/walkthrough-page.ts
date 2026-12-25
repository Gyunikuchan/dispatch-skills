// The walkthrough page of a delivered change: pure markup from a prepared view, safe to pass on.
import { escapeRegExp } from "../lib/escape-regexp.ts";
import { toPosixPath } from "../lib/fs-ext.ts";
import type { ClaimRow } from "./claim-table.ts";
import type { Coverage } from "./coverage.ts";
import { readingOrder } from "./delivered-diff.ts";
import type { DeliveredFile } from "./delivered-diff.ts";
import { includeSpec } from "./domain/fix-review-lite.ts";
import { el, styleElement } from "./domain/html.ts";
import type { HtmlElement, HtmlNode } from "./domain/html.ts";
import { HTTPS_LINK } from "./domain/relative-path.ts";
import { plural, stripControls } from "./domain/sanitize.ts";
import { excerptRows, MAIN_IDEAS } from "./domain/story.ts";
import type { Story, StoryProblem } from "./domain/story.ts";
import type { CriterionStatus } from "./evidence.ts";
import type { LateFixScope } from "./late-fix-paths.ts";
import type { ProofView } from "./proof-view.ts";
import { WALKTHROUGH_CSS } from "./walkthrough-style.ts";

export const FILE_DIFF_BYTES = 65_536;
export const PAGE_DIFF_BYTES = 1024 * 1024;
export const IMAGE_BYTES = 2 * 1024 * 1024;
export const PAGE_IMAGE_BYTES = 8 * 1024 * 1024;

export interface WalkthroughView {
  /** The plan title, or the plan stem; the title of a page without a story. */
  planTitle: string;
  /** Absolute; `cleanText` makes paths below it relative. */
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
  /** A change after a delivery is under way and not delivered yet. */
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
  /** The bytes behind each session evidence entry that `isScreenshot` accepts; null when unreadable. */
  screenshots: ReadonlyMap<string, Uint8Array | null>;
  openEscalations: readonly { summary: string }[];
  findings: readonly {
    summary: string;
    severity: string;
    ruling: string | null;
    rationale: string;
    /** True once the reviewer confirmed the rejection of a `MUST` finding. */
    confirmed?: boolean;
    downgradedFrom?: string;
  }[];
  /** The review records or their confirmations cannot be read. */
  reviewsUnreadable: boolean;
  coverage?: Coverage;
  reviewFixes: readonly { commit: string; reason: string; status: string }[];
  /** Delivered paths that no plan task owns. */
  unplanned: readonly string[];
  edits: readonly { artifact: string; class: string; rationale: string }[];
  /** Accepted departures from the spec, in the words of their rulings. */
  deviations: readonly string[];
  /** Decisions that the user put off. */
  deferred: readonly string[];
}

const IMAGE_TYPES = new Map([
  ["png", "png"],
  ["jpg", "jpeg"],
  ["jpeg", "jpeg"],
  ["gif", "gif"],
  ["webp", "webp"],
  ["svg", "svg+xml"],
]);

const imageType = (entry: string) =>
  IMAGE_TYPES.get(entry.slice(entry.lastIndexOf(".") + 1).toLowerCase());

/** Only a session file embeds; an HTTPS evidence address stays text. */
export const isScreenshot = (entry: string) =>
  !HTTPS_LINK.test(entry) && imageType(entry) !== undefined;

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
  String.raw`(?<![\w.~)\]}/\\-])(?:\.state|verification[\\/]+\d+)[\\/]${PATH_END}(?<![.,;:!?])`,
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

/** Cleans the finished tree, so no part can forget it; diff text, the style and image data stay as they are. */
const cleanTree = (
  node: HtmlElement,
  clean: (text: string) => string
): HtmlElement => {
  if (node.raw === true || node.attributes["class"] === "diff") {
    return node;
  }

  return {
    ...node,
    attributes: Object.fromEntries(
      Object.entries(node.attributes).map(([name, value]) => [
        name,
        value === true || name === "src" ? value : clean(value),
      ])
    ),
    children: node.children.map((child) =>
      typeof child === "string" ? clean(child) : cleanTree(child, clean)
    ),
  };
};

// SECTION: small parts

const p = (...children: HtmlNode[]) => el("p", {}, ...children);

const list = (items: readonly HtmlNode[], attributes = {}) =>
  el("ul", attributes, ...items.map((item) => el("li", {}, item)));

const fold = (summary: string, ...children: HtmlNode[]) =>
  el("details", { class: "fold" }, el("summary", {}, summary), ...children);

/** A counted fold that is left out when it would hold nothing. */
const countedFold = (summary: string, items: readonly HtmlNode[]) =>
  items.length > 0 ? [fold(summary, list(items))] : [];

const detailFold = (detail: { label: string; text: string } | undefined) =>
  detail
    ? [
        el(
          "details",
          { class: "detail" },
          el("summary", {}, detail.label),
          p(detail.text)
        ),
      ]
    : [];

const shortCommit = (commit: string) => commit.slice(0, 12);

const commitNames = (commits: readonly string[]) =>
  `${commits.length === 1 ? "Commit" : "Commits"} ${commits.map(shortCommit).join(", ")}`;

const command = (text: string) =>
  el("pre", { class: "cmd", tabindex: "0" }, el("code", {}, text));

type Label =
  | "Failed"
  | "Not proved"
  | "Waived by the user"
  | "Read only"
  | "Confirmed by the user"
  | "Tested";

/** Weakest first: a line with several proofs shows the weakest one. */
const LABELS: readonly Label[] = [
  "Failed",
  "Not proved",
  "Waived by the user",
  "Read only",
  "Confirmed by the user",
  "Tested",
];

const CHIP_CLASS: Readonly<Record<Label, string>> = {
  Failed: "n",
  "Not proved": "n",
  "Waived by the user": "w",
  "Read only": "r",
  "Confirmed by the user": "t",
  Tested: "t",
};

const chip = (label: Label) =>
  el("span", { class: `chip ${CHIP_CLASS[label]}` }, label);

const CLAIM_LABELS: Readonly<Record<ClaimRow["grade"], Label>> = {
  observed: "Tested",
  tested: "Tested",
  inspected: "Read only",
  "not proved": "Not proved",
  failed: "Failed",
};

const CRITERION_LABELS: Readonly<Record<CriterionStatus["state"], Label>> = {
  verified: "Tested",
  inspected: "Read only",
  manual: "Confirmed by the user",
  waived: "Waived by the user",
  missing: "Not proved",
};

type Criterion = WalkthroughView["criteria"][number];

const criterionName = (row: Criterion) =>
  row.criterion === "contract" ? "The project checks" : row.title;

const waiverReasons = (row: Criterion) => [
  ...new Set(
    [row.reason, ...(row.waived ?? []).map((item) => item.reason)].filter(
      (reason) => reason !== undefined && reason !== ""
    )
  ),
];

/** The record that a story reference names; a claim ID wins over a criterion ID. */
const refProof = (view: WalkthroughView, ref: string) => {
  const claim = view.proof?.rows.find((row) => row.id === ref);

  if (claim) {
    return { label: CLAIM_LABELS[claim.grade], reasons: [] };
  }

  const row = view.criteria.find((entry) => entry.criterion === ref);

  if (row?.state === "waived") {
    return { label: CRITERION_LABELS.waived, reasons: waiverReasons(row) };
  }

  return {
    label: row ? CRITERION_LABELS[row.state] : "Not proved",
    reasons: [],
  };
};

const proofLines = (view: WalkthroughView, idea: Story["ideas"][number]) =>
  el(
    "ul",
    { class: "proof" },
    ...idea.proof.map(({ refs, text }) => {
      const proofs = refs.map((ref) => refProof(view, ref));

      const weakest =
        LABELS.find((label) => proofs.some((item) => item.label === label)) ??
        "Not proved";

      const reasons = proofs.flatMap((item) => item.reasons);

      return el(
        "li",
        {},
        chip(weakest),
        el(
          "span",
          {},
          reasons.length > 0
            ? `${text} (Reason for the waiver: ${reasons.join("; ")})`
            : text
        )
      );
    })
  );

// SECTION: code

const diffBlock = (rows: readonly string[], attributes = {}) =>
  el(
    "pre",
    { ...attributes, class: "diff", tabindex: "0" },
    el(
      "code",
      {},
      ...rows.map((row) => {
        let kind = "";

        if (row.startsWith("+")) {
          kind = " add";
        } else if (row.startsWith("-")) {
          kind = " del";
        } else if (row.startsWith("@@")) {
          kind = " hunk";
        }

        return el("span", { class: `l${kind}` }, row || " ");
      })
    )
  );

const baseName = (file: string) => file.slice(file.lastIndexOf("/") + 1);

const excerpt = (
  view: WalkthroughView,
  anchors: ReadonlyMap<string, string>,
  citation: Story["ideas"][number]["code"][number]
) => {
  const rows =
    citation.lines === undefined
      ? undefined
      : excerptRows(view.files, citation);

  const anchor = anchors.get(citation.path);

  return el(
    "figure",
    {},
    el("figcaption", {}, citation.note ?? citation.path),
    ...(rows ? [diffBlock(rows.map((row) => `${row.mark}${row.text}`))] : []),
    ...(anchor === undefined
      ? []
      : [
          el(
            "a",
            { class: "src", href: `#${anchor}` },
            `${baseName(citation.path)}: see the whole diff`
          ),
        ])
  );
};

const lineCounts = ({ added, removed }: DeliveredFile) =>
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

/** Why a file shows no diff; `spent` collects the page's diff bytes in reading order. */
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

    return { note: "", body: [diffBlock(rows, { id: anchor })] };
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

/** The changed files in reading order, and the anchor of each. */
const changedFiles = (view: WalkthroughView) => {
  const cited =
    view.story?.ideas.flatMap((idea) => idea.code.map((item) => item.path)) ??
    [];

  const anchors = new Map<string, string>();
  const spent = { bytes: 0 };

  const groups = readingOrder(view.files, cited, view.scope).flatMap(
    ({ group, files }) => [
      el(
        "h3",
        {},
        `${GROUP_TITLES[group]} `,
        el("small", {}, plural(files.length, "file"))
      ),
      ...files.map((file) => {
        const anchor = `f-${anchors.size}`;
        anchors.set(file.path, anchor);

        return fileEntry(view, file, anchor, spent);
      }),
    ]
  );

  const count = view.files.length;

  return {
    anchors,
    node: el(
      "details",
      { class: "fold", open: true },
      el(
        "summary",
        {},
        `All ${plural(count, "changed file")}, in reading order`
      ),
      ...groups
    ),
  };
};

// SECTION: status

const failedClaims = (view: WalkthroughView) =>
  view.proof?.rows.filter((row) => row.grade === "failed") ?? [];

const missingCriteria = (view: WalkthroughView) =>
  view.criteria.filter((row) => row.state === "missing");

const missingName = (row: Criterion) =>
  row.commands
    ? `${criterionName(row)} (no pass for ${row.commands.join(", ")})`
    : criterionName(row);

const isOpenFinding = (finding: WalkthroughView["findings"][number]) =>
  finding.ruling === null ||
  (finding.ruling === "rejected" &&
    finding.severity === "MUST" &&
    finding.confirmed !== true);

const openItems = (view: WalkthroughView) => [
  ...view.openEscalations.map((item) => `Open decision: ${item.summary}`),
  ...view.findings
    .filter(isOpenFinding)
    .map(
      (finding) =>
        `${finding.ruling === null ? "Open review finding" : "Rejected serious finding that its reviewer has not confirmed"}: ${finding.summary}`
    ),
  ...failedClaims(view).map((row) => `Failed: ${row.claim}`),
  ...missingCriteria(view).map((row) => `Missing proof: ${missingName(row)}`),
  ...(view.reviewsUnreadable || view.coverage?.state === "unreadable"
    ? ["The review records cannot be read, so their result is unknown."]
    : []),
];

/** Counts the claims, or the criteria when the verification holds no claim. */
const proofCounts = (view: WalkthroughView) => {
  const claims = view.proof?.rows ?? [];

  const labels =
    claims.length > 0
      ? claims.map((row) => CLAIM_LABELS[row.grade])
      : view.criteria
          .filter((row) => row.criterion !== "contract")
          .map((row) => CRITERION_LABELS[row.state]);

  const count = (label: Label) =>
    labels.filter((entry) => entry === label).length;

  const extra = (label: Label, text: string) =>
    count(label) > 0 ? [`${count(label)} ${text}`] : [];

  return {
    title: [
      `${count("Tested")} tested`,
      `${count("Read only")} only read`,
      `${count("Not proved")} not proved`,
      ...extra("Failed", "failed"),
      ...extra("Waived by the user", "waived by the user"),
      ...extra("Confirmed by the user", "confirmed by the user"),
    ].join(", "),
    total: plural(
      labels.length,
      claims.length > 0 ? "claim" : "acceptance check"
    ),
  };
};

const TIERS = { low: "Low risk", med: "Medium risk", high: "High risk" };

const status = (view: WalkthroughView) => {
  const open = openItems(view);
  const { title, total } = proofCounts(view);

  return [
    el(
      "div",
      { class: "status" },
      el(
        "div",
        {},
        el(
          "b",
          {},
          open.length > 0
            ? `Needs your decision (${open.length})`
            : "No open blockers"
        ),
        el(
          "span",
          {},
          open.length > 0
            ? "Each item is listed below."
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
        el("b", {}, title),
        el("span", {}, `of ${total}. `, el("a", { href: "#wrong" }, "See gaps"))
      )
    ),
    ...(open.length > 0 ? [list(open, { class: "open" })] : []),
  ];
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
  anchors: ReadonlyMap<string, string>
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
      proofLines(view, idea),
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
  anchors: ReadonlyMap<string, string>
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
          ...ideas(view, story, anchors),
        ]
      : [p("Not written. The changed files are listed under Full detail.")]),
  ];
};

// SECTION: what could still go wrong

const risk = (...children: HtmlNode[]) =>
  el("div", { class: "risk" }, ...children);

/** A problem line; a plain wording from the story keeps the recorded one behind a fold. */
const problem = (kind: string, recorded: string, plain?: string) =>
  risk(
    p(el("b", {}, `${kind}: `), plain ?? recorded),
    ...detailFold(
      plain === undefined
        ? undefined
        : { label: "The recorded claim", text: recorded }
    )
  );

const unprovedLines = (view: WalkthroughView) => {
  const gaps = new Map(view.story?.gaps?.map(({ ref, text }) => [ref, text]));

  return [
    ...(view.proof?.rows ?? []).flatMap((row) =>
      row.grade === "failed" || row.grade === "not proved"
        ? [problem(CLAIM_LABELS[row.grade], row.claim, gaps.get(row.id))]
        : []
    ),
    ...missingCriteria(view).map((row) =>
      problem("Not proved", missingName(row), gaps.get(row.criterion))
    ),
  ];
};

const verificationLines = ({ proof, proofFinal }: WalkthroughView) =>
  proof
    ? [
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
        ...proof.rechecks.map((recheck) =>
          problem("A repeat verification is still owed", recheck.reason)
        ),
        ...proof.fixes
          .filter((fix) => fix.state === "unaddressed")
          .map((fix) =>
            problem(
              "A later fix is not covered by any verification",
              `${fix.reason} (commit ${fix.commit.slice(0, 12)})`
            )
          ),
        ...(proofFinal
          ? []
          : [
              problem(
                "The recorded proof is not final",
                "issues are open, or a later change needs new proof"
              ),
            ]),
      ]
    : [];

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

const coverageItems = (coverage: Coverage | undefined) =>
  coverage?.state === "readable"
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

const countedProblems = (view: WalkthroughView) => {
  const waived = waivedItems(view);

  const limits = view.proof?.limits.map((limit) => limit.text) ?? [];
  const warnings = view.proof?.warnings ?? [];
  const reduced = coverageItems(view.coverage);

  const unreviewed = view.reviewFixes
    .filter((fix) => fix.status !== "re-reviewed")
    .map(
      (fix) =>
        `${fix.reason} (commit ${fix.commit.slice(0, 12)}, ${fix.status})`
    );

  const putOff = [
    ...view.deferred,
    ...view.findings
      .filter((finding) => finding.ruling === "deferred")
      .map((finding) => finding.summary),
  ];

  return [
    ...countedFold(`${plural(putOff.length, "problem")} put off`, putOff),
    ...countedFold(plural(waived.length, "waived check"), waived),
    ...countedFold(plural(limits.length, "recorded limit"), limits),
    ...countedFold(plural(warnings.length, "proof warning"), warnings),
    ...countedFold(
      `${plural(reduced.length, "gap")} in review coverage`,
      reduced
    ),
    ...countedFold(
      plural(view.unplanned.length, "unplanned file"),
      view.unplanned
    ),
    ...countedFold(plural(unreviewed.length, "unreviewed fix"), unreviewed),
  ];
};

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

const couldGoWrong = (view: WalkthroughView) => {
  const { story } = view;

  return [
    el("h2", { id: "wrong" }, "What could still go wrong"),
    ...(story?.risks.map((item) =>
      risk(p(item.text), p(item.effect), ...detailFold(item.detail))
    ) ?? []),
    ...unprovedLines(view),
    ...verificationLines(view),
    ...countedProblems(view),
    ...undo(view),
  ];
};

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

const claimEntry = (row: ClaimRow) => {
  const observed = [row.action, row.observed].filter(Boolean).join(" → ");
  const addresses = row.evidence.filter((entry) => HTTPS_LINK.test(entry));

  return el(
    "div",
    { class: "risk" },
    p(chip(CLAIM_LABELS[row.grade]), ` ${row.claim}`),
    ...(row.reason === undefined ? [] : [p(row.reason)]),
    ...(observed ? [p(observed)] : []),
    ...(row.source.length > 0 ? [p(`Read: ${row.source.join(", ")}`)] : []),
    ...(addresses.length > 0 ? [p(`Evidence: ${addresses.join(" ")}`)] : [])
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

const screenshotFold = (view: WalkthroughView) => {
  const entries = new Map<string, string>();

  for (const row of view.proof?.rows ?? []) {
    for (const entry of row.evidence.filter(isScreenshot)) {
      entries.set(entry, entries.get(entry) ?? row.claim);
    }
  }

  let spent = 0;

  const figures = [...entries].map(([entry, claim]) => {
    const name = baseName(entry);
    const bytes = view.screenshots.get(entry);
    let left: string | undefined;

    if (!bytes) {
      left = "the file could not be read";
    } else if (bytes.length > IMAGE_BYTES) {
      left = "it is too large to include";
    } else if (spent + bytes.length > PAGE_IMAGE_BYTES) {
      left = "the screenshots before it use all the room for images";
    } else {
      spent += bytes.length;

      return el(
        "figure",
        {},
        el("img", {
          alt: name,
          src: `data:image/${imageType(entry)};base64,${Buffer.from(bytes).toString("base64")}`,
        }),
        el("figcaption", {}, `${name}: ${claim}`)
      );
    }

    return p(`Screenshot ${name} left out: ${left}.`);
  });

  return figures.length > 0
    ? [fold(plural(figures.length, "screenshot"), ...figures)]
    : [];
};

const SEVERITY_WORDS = new Map([
  ["MUST", "Serious"],
  ["SHOULD", "Moderate"],
  ["CONSIDER", "Minor"],
]);

const severityWord = (severity: string) =>
  SEVERITY_WORDS.get(severity) ?? severity;

const findingEntry = (finding: WalkthroughView["findings"][number]) => {
  const ruling = finding.ruling ?? "open";

  const lowered =
    finding.downgradedFrom === undefined
      ? ""
      : `, rated down from ${severityWord(finding.downgradedFrom).toLowerCase()}`;

  return el(
    "div",
    { class: "risk" },
    p(
      el("b", {}, `${severityWord(finding.severity)}${lowered}, ${ruling}: `),
      finding.summary
    ),
    ...(finding.rationale ? [p(finding.rationale)] : [])
  );
};

const reviewFold = (view: WalkthroughView) => {
  const ruled =
    view.proof?.concerns.filter((concern) => concern.disposition) ?? [];

  return fold(
    `${plural(view.findings.length, "review finding")} and ${plural(ruled.length, "answered verification question")}`,
    ...view.findings.map(findingEntry),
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

const fullDetail = (view: WalkthroughView, files: HtmlElement) => {
  const claims = view.proof?.rows ?? [];

  return [
    el("h2", {}, "Full detail"),
    files,
    fold(
      `All ${plural(claims.length, "claim")} and ${plural(view.criteria.length, "check")}`,
      el("h3", {}, "Claims"),
      ...(claims.length > 0 ? claims.map(claimEntry) : [p("None recorded.")]),
      el("h3", {}, "Checks"),
      ...view.criteria.map(criterionEntry)
    ),
    ...screenshotFold(view),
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

  const total = (side: "added" | "removed") =>
    view.files.reduce((sum, file) => sum + (file[side] ?? 0), 0);

  const size = `${plural(view.files.length, "file")} changed, ${plural(total("added"), "line")} added, ${total("removed")} removed`;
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

/** The `html` element of the page; the writer of the file adds the doctype. */
export const walkthroughPage = (view: WalkthroughView): HtmlElement => {
  const files = changedFiles(view);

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
          ...header(view),
          ...status(view),
          ...why(view),
          ...whatChanged(view, files.anchors),
          ...couldGoWrong(view),
          ...checkYourself(view, files.anchors),
          ...fullDetail(view, files.node)
        )
      )
    ),
    textCleaner(view)
  );
};
