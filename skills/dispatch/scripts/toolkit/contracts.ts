import {
  isPlatformId,
  normalizePlatform,
  PLATFORMS,
} from "../lib/platform-registry.ts";
import { ToolError } from "../lib/tool-error.ts";
import type { ReplyReason, StepName } from "../lib/tool-error.ts";
import { SPECS } from "../platforms/index.ts";
import { renderOrchestratorBrief } from "./brief-orchestrator.ts";
import { renderExplorerBrief } from "./brief-utility.ts";
import { renderVerifierBrief } from "./brief-verifier.ts";
import { createWorktree, renderBrief } from "./brief.ts";
import { checkAction } from "./check.ts";
import { commit } from "./commit.ts";
import { delegateRun } from "./delegate.ts";
import { close, deliver } from "./deliver.ts";
import { diagnosticsRender } from "./diagnostics.ts";
import { doctorRun } from "./doctor.ts";
import { closestName } from "./domain/closest-match.ts";
import { isIncrementId } from "./domain/ids.ts";
import { isToolAction, OPTIONS, USAGE } from "./domain/tool-actions.ts";
import type {
  ActionName,
  OptionOf,
  OptionValues,
  SessionAction,
  ToolAction,
} from "./domain/tool-actions.ts";
import { renderLiteReview } from "./fix-review-lite.ts";
import { drop, reopen } from "./follow-up.ts";
import type { Handler, HandlerContext } from "./handler.ts";
import {
  checkRunHint,
  HINT_MAX_BYTES,
  landRunHint,
  ledgerAppendHint,
  lintRunHint,
  reportCompleteHint,
  reviewRunHint,
  verifierBriefHint,
  worktreeCreateHint,
  worktreeDeliverHint,
  worktreeDropHint,
  worktreeReopenHint,
  worktreeSquashHint,
} from "./hints.ts";
import type { HintRule, ReplyValue } from "./hints.ts";
import { EDIT_FIELDS } from "./input.ts";
import { abort, continueIntegration } from "./integrate.ts";
import { land } from "./land.ts";
import { ledgerAppend, ledgerQuery } from "./ledger-command.ts";
import { lintRun } from "./lint-command.ts";
import {
  clipBytes,
  VALUE_MAX_BYTES,
  SUMMARY_ITEM_LIMIT,
  SUMMARY_MAX_BYTES,
} from "./output.ts";
import { recordSchemas } from "./records.ts";
import { reportComplete, reportRender } from "./report.ts";
import { requestedReviewKind, reviewRun } from "./review.ts";
import {
  captureCommand,
  initCommand,
  listCommand,
  quotaReprobe,
  reactivateCommand,
  seedCommand,
} from "./session-commands.ts";
import type { SessionCommand, SessionInput } from "./session-commands.ts";
import { squash } from "./squash.ts";
import { statusShow } from "./status.ts";
import { cleanup } from "./worktree-cleanup.ts";
import { abandon } from "./writers.ts";

type RefusalHelp = Readonly<Partial<Record<ReplyReason, string>>>;

export interface ActionContract {
  readonly handler: Handler;
  /** The call runs on the session host: always, or only with the named switch. */
  readonly onHost?: true | OptionOf<true>;
  /** The rule of the step hint, else the hint every action shares; standalone, terminal and review-adjudication actions omit it. */
  readonly hint?: false | HintRule;
  /** The action reports an invalid host config in its own reply, so it runs without one. */
  readonly config?: false;
  /** The step whose refusal points `help` at this action. */
  readonly step?: StepName;
  /** The help heading of a refusal reason whose recovery text stands outside the action's own section. */
  readonly refusalHelp?: RefusalHelp;
  readonly observedKind?: (
    values: OptionValues,
    args: HandlerContext["args"]
  ) => string;
}

// Without the index signatures, which would admit every name.
type FieldOf<T> = T extends unknown
  ? keyof { [K in keyof T as string extends K ? never : K]: T[K] }
  : never;

/** A field that the result of some action holds. */
type ReplyField = FieldOf<
  ReplyValue<(typeof ACTION_CONTRACTS)[ToolAction]["handler"]>
>;

/** The next-action fields that a routine step reads from stdout when the result went to a file. */
export const KEY_FIELDS: readonly string[] = [
  "briefPath",
  "findingsCount",
  "rulingsFile",
  "hash",
  "warning",
] satisfies readonly ReplyField[];

const alternatives = (items: readonly string[], word: "and" | "or") =>
  items.length === 1
    ? String(items[0])
    : `${items.slice(0, -1).join(", ")} ${word} ${String(items.at(-1))}`;

const callTableIntro = (): readonly string[] => [
  "A subagent assigned a map may run `lint run` on that map only, without `--edit`; the host runs other tools. Paths: artifact from repo root, record/question from cwd.",
  `Stdout is one JSON line: \`{ok, value, reason?}\` for a result of <=${VALUE_MAX_BYTES} B as compact JSON; else \`{ok, summary?, path, reason?}\` (read the session JSON at \`path\`) plus any ${alternatives(
    KEY_FIELDS.map((field) => `\`${field}\``),
    "or"
  )} that it holds; \`{ok: false, summary, reason}\` for a refusal or fault with no result. \`hint\` <=${HINT_MAX_BYTES} B on \`ok: true\`; \`summary\` <=${SUMMARY_MAX_BYTES} B. Items: counts, \`first <k>:\` (<=${SUMMARY_ITEM_LIMIT}), \`+<n> more in result\`. Exit: 0 returned, 1 invalid input/usage, 2 fault, 3 lock held, 4 gate, unproved check or \`native-pending\`.`,
  "`node <skills-dir>/dispatch/scripts/dispatch.ts help <heading words...>` prints raw text (exit 0, no session); a bare `help` prints this table and an action with `--help` its section. `help <tool>` lists its actions. A `record` beside `hint` is unsent: fill its empty strings. Refusals may include `help` (next heading), except `native-pending`. Tool actions run on the session's recorded host; `session reactivate` changes it.",
  "`\\|` separates alternatives; `?` marks optional record fields. `<...|->` reads a UTF-8 file or stdin (`-`, BOM ignored); prefer `-` or a file above 4,096 B. `ledger append` reads an object or array. `help <kind>` lists fields. Phased rows show agent phases; `help writer`, `help increment`, and `help integrate` with `help ledger query`, list all.",
];

const helpAt = (
  heading: string,
  reasons: readonly ReplyReason[]
): RefusalHelp =>
  Object.fromEntries(reasons.map((reason) => [reason, heading]));

export const ACTION_CONTRACTS = {
  "delegate run": {
    onHost: true,
    handler: delegateRun,
    hint: false,
  },
  "review run": {
    onHost: true,
    handler: reviewRun,
    step: "review",
    refusalHelp: helpAt("review run recovery", [
      "invalid-input",
      "lint-errors",
      "missing-confirmation",
      "level-unapproved",
      "nothing-to-review",
      "host-sandboxed",
      "target-moved",
      "escalation-open",
      "review-ceiling",
      "coverage-decision",
      "coverage-required",
      "review-failed",
      "findings-pending",
    ]),
    hint: reviewRunHint,
    observedKind: requestedReviewKind,
  },
  "report render": {
    handler: reportRender,
  },
  "report complete": {
    handler: reportComplete,
    hint: reportCompleteHint,
  },
  "brief render": {
    onHost: true,
    handler: renderBrief,
  },
  "brief explorer": {
    onHost: true,
    handler: renderExplorerBrief,
    hint: false,
  },
  "brief fix-review-lite": {
    onHost: true,
    handler: renderLiteReview,
    step: "fix-review-lite",
    refusalHelp: helpAt("brief fix-review-lite recovery", [
      "invalid-input",
      "lint-errors",
      "nothing-to-review",
    ]),
  },
  "brief orchestrator": {
    onHost: true,
    handler: renderOrchestratorBrief,
  },
  "worktree continue": {
    handler: continueIntegration,
  },
  "worktree commit": {
    handler: commit,
  },
  "worktree abort": {
    handler: abort,
  },
  "worktree deliver": {
    handler: deliver,
    hint: worktreeDeliverHint,
    refusalHelp: {
      "verification-required": "verification re-check",
      "story-required": "report render",
      ...helpAt("brief fix-review-lite recovery", [
        "sync-review-required",
        "fix-review-lite-required",
      ]),
      ...helpAt("worktree deliver recovery", [
        "reopen-required",
        "move-pending",
        "caller-moved",
        "caller-dirty",
        "unsupported-sparse",
        "unsupported-entry",
        "recovery-blocked",
        "integration-pending",
        "no-integration",
        "staged-changes",
        "delivered-content-changed",
        "commit-failed",
        "commit-differs",
        "sync-conflict",
        "lock-held",
      ]),
    },
  },
  "worktree reopen": {
    handler: reopen,
    hint: worktreeReopenHint,
  },
  "worktree drop": {
    handler: drop,
    hint: worktreeDropHint,
  },
  "worktree squash": {
    handler: squash,
    hint: worktreeSquashHint,
  },
  "worktree close": {
    handler: close,
  },
  "worktree cleanup": {
    handler: cleanup,
    hint: false,
  },
  "worktree create": {
    handler: createWorktree,
    hint: worktreeCreateHint,
    onHost: "brief",
    refusalHelp: { "baseline-pending": "check run" },
  },
  "worktree land": {
    handler: land,
    hint: landRunHint,
    refusalHelp: { "integration-abandoned": "worktree create" },
  },
  "worktree abandon": {
    handler: abandon,
  },
  "check run": {
    handler: checkAction,
    hint: checkRunHint,
    step: "check",
  },
  "brief verifier": {
    onHost: true,
    handler: renderVerifierBrief,
    hint: verifierBriefHint,
    refusalHelp: helpAt("brief verifier recovery", ["invalid-input"]),
  },
  "ledger append": {
    handler: ledgerAppend,
    hint: ledgerAppendHint,
    step: "note",
  },
  "ledger query": {
    handler: ledgerQuery,
    hint: false,
  },
  "doctor run": {
    onHost: true,
    handler: doctorRun,
    hint: false,
    config: false,
  },
  "status show": {
    handler: statusShow,
  },
  "lint run": {
    onHost: "fix-review-lite",
    handler: lintRun,
    hint: lintRunHint,
    step: "edit",
    refusalHelp: helpAt("lint run recovery", ["invalid-input", "lint-errors"]),
  },
  "diagnostics render": {
    handler: diagnosticsRender,
    hint: false,
  },
} as const satisfies Readonly<Record<ToolAction, ActionContract>>;

export const TOOL_ACTIONS = Object.keys(ACTION_CONTRACTS).filter(isToolAction);

export const actionContract = (action: string): ActionContract | undefined =>
  isToolAction(action) ? ACTION_CONTRACTS[action] : undefined;

export const runsOnHost = (action: string, values: OptionValues) => {
  const onHost = actionContract(action)?.onHost;

  return onHost === true || (onHost !== undefined && values[onHost] === true);
};

export const toPlatform = (raw: string) => {
  const id = normalizePlatform(raw);

  return isPlatformId(id) ? id : undefined;
};

// SECTION: Session commands
interface SessionContract {
  /** Hosts still write a bare `--` before an objective, although `--objective` carries it; what follows is ignored. */
  readonly positional?: true;
  readonly run: (input: SessionInput) => object | Promise<object>;
}

export const SESSION_CONTRACTS = {
  init: {
    positional: true,
    run: initCommand,
  },
  reactivate: {
    positional: true,
    run: reactivateCommand,
  },
  "quota-reprobe": {
    run: quotaReprobe,
  },
  list: { run: listCommand },
  "seed-increment": {
    run: seedCommand,
  },
  "controller-capture": {
    run: captureCommand,
  },
} as const satisfies Readonly<Record<SessionAction, SessionContract>>;

export const isSessionAction = (action: string): action is SessionAction =>
  Object.hasOwn(SESSION_CONTRACTS, action);

export const SESSION_ACTIONS =
  Object.keys(SESSION_CONTRACTS).filter(isSessionAction);

const ALL_ACTIONS: readonly string[] = Object.keys(USAGE);

export const TOOL_NAMES: readonly string[] = [
  ...new Set(ALL_ACTIONS.map((name) => name.split(" ", 1)[0] ?? "")),
];

/** The refusal for an unknown action or help heading: one suggestion that is not run, else the `headings` that hold every given word, else the names of its group, else the tools (and record kinds for a heading). */
export const unknownName = (
  noun: "action" | "help heading",
  given: string,
  headings: readonly string[] = []
) => {
  const clipped = clipBytes(given, 64);
  const isHeading = noun === "help heading";
  const shown = isHeading ? `"${clipped}"` : clipped;
  const head = given === "" ? `Missing ${noun}` : `Unknown ${noun} ${shown}`;
  const kinds = isHeading ? recordSchemas().map(({ kind }) => kind) : [];

  const match = closestName(
    given,
    isHeading ? [...ALL_ACTIONS, ...TOOL_NAMES, ...kinds] : ALL_ACTIONS
  );

  if (match !== undefined) {
    return `${head}; did you mean ${match}?`;
  }

  const words = given.toLowerCase().split(/\s+/u).filter(Boolean);

  const holding =
    words.length === 0
      ? []
      : headings
          .filter((heading) => {
            const held = new Set(heading.toLowerCase().split(/\s+/u));

            return words.every((word) => held.has(word));
          })
          .slice(0, 3);

  if (holding.length > 0) {
    return `${head}; did you mean ${alternatives(holding, "or")}?`;
  }

  const [tool = ""] = given.split(" ", 1);

  const actions = ALL_ACTIONS.flatMap((name) =>
    name.startsWith(`${tool} `) ? [name.slice(tool.length + 1)] : []
  );

  const records = isHeading ? `; record kinds: ${kinds.join(", ")}` : "";

  return actions.length > 0
    ? `${head}; ${tool} actions: ${actions.join(", ")}`
    : `${head}; tools: ${TOOL_NAMES.join(", ")}${records}`;
};

// SECTION: Argument reader
/** The faults of the option values with a fixed form; an option that the call lacks has none. */
const valueFaults = ({
  host,
  platform,
  mode,
  limit,
  increment,
}: OptionValues) => {
  const id =
    platform !== undefined && isPlatformId(platform) ? platform : undefined;

  return [
    host !== undefined &&
      toPlatform(host) === undefined &&
      `Unknown --host; use ${PLATFORMS.join(", ")}`,
    platform !== undefined && id === undefined && "Unknown --platform",
    id !== undefined &&
      mode !== undefined &&
      !SPECS[id].modes.some((entry) => entry.id === mode) &&
      "Unknown --mode for platform",
    limit !== undefined &&
      !/^[1-9]\d*$/u.test(limit) &&
      "--limit must be a positive integer",
    increment !== undefined &&
      !isIncrementId(increment) &&
      "--increment must be an increment ID such as I01",
  ].filter((fault) => fault !== false);
};

/** Reads a whole call against the usage line of its action and collects every fault: those of the arguments in their order, then those of the values, then the missing ones. A `<…>` right after the action name is its one positional, required without `[…]`. A session command takes `--session` for `--session-dir` and no option twice; a tool action also takes `--host`. */
// oxlint-disable-next-line eslint/complexity -- one branch per kind of argument fault.
export const readArguments = (
  action: ActionName,
  argv: readonly string[],
  { positional }: Pick<SessionContract, "positional"> = {}
) => {
  const isSession = action.startsWith("session ");
  const own = OPTIONS.filter((option) => option.action === action);
  const accepted = own.map(({ flag }) => flag);
  accepted.push(...(isSession ? [] : ["host"]));

  const slot = /^\S+ \S+ (?<open>\[?)<(?<name>[^>]*)>/u.exec(
    USAGE[action]
  )?.groups;

  // A value-less `--edit` adds nothing to the edit field options, so it drops.
  const editFields = argv.some((arg) =>
    EDIT_FIELDS.some(({ flag }) => arg.split("=", 1)[0] === `--${flag}`)
  );

  const read: Record<string, string | true | readonly string[]> = {};
  // A faulty option still counts as given, so it is not also reported as required.
  const given = new Set<string>();
  const args: string[] = [];
  const faults: string[] = [];
  const queue = [...argv];
  // Whether an unknown option takes the tokens after it is unknown, so none of them is a stray.
  let unknown = false;

  const take = (value: string) => {
    args.push(value);

    if (!unknown && args.length > (slot === undefined ? 0 : 1)) {
      faults.push(`Unexpected argument ${clipBytes(value, 64)}`);
    }
  };

  for (let token = queue.shift(); token !== undefined; token = queue.shift()) {
    if (token === "--") {
      if (!isSession) {
        for (const rest of queue) {
          take(rest);
        }
      } else if (positional !== true) {
        faults.push("Unexpected argument --");
      }

      break;
    }

    // A lone `-` is stdin.
    if (token === "-" || !token.startsWith("-")) {
      take(token);
      continue;
    }

    const [raw = ""] = token.split("=", 1);
    let name = raw.startsWith("--") ? raw.slice(2) : raw;

    if (isSession && name === "session" && accepted.includes("session-dir")) {
      name = "session-dir";
    }

    // `--session` of an action without it is unknown, not an option of another action.
    const option =
      name === "session" && !accepted.includes(name)
        ? undefined
        : OPTIONS.find(({ flag }) => flag === name);

    let value = raw === token ? undefined : token.slice(raw.length + 1);

    // One dash starts a value, so that `-` and a negative `--since` reach their option.
    if (
      value === undefined &&
      option?.type === "string" &&
      queue[0]?.startsWith("--") === false
    ) {
      value = queue.shift();
    }

    if (editFields && name === "edit" && value === undefined) {
      continue;
    }

    if (option === undefined) {
      const match = closestName(name, accepted);
      const hint = match === undefined ? "" : `, did you mean --${match}`;
      unknown = true;
      faults.push(`Unknown option ${clipBytes(raw, 64)}${hint}`);
      continue;
    }

    if (!accepted.includes(name)) {
      const owners = OPTIONS.flatMap((other) =>
        other.flag === name ? [other.action] : []
      );

      faults.push(`--${name} is only for ${alternatives(owners, "and")}`);
      continue;
    }

    if (isSession && given.has(name)) {
      faults.push(`--${name} is repeated`);
    }

    given.add(name);

    if (option.type === "boolean") {
      if (value !== undefined) {
        faults.push(`--${name} takes no value`);
      }

      read[name] = true;
    } else if (value === undefined) {
      faults.push(`--${name} requires a value`);
    } else if (value.trim() === "") {
      faults.push(`--${name} requires a nonempty value`);
    } else {
      const earlier = read[name];

      read[name] = option.multiple
        ? [...(typeof earlier === "object" ? earlier : []), value]
        : value;
    }
  }

  // SAFETY: `OPTIONS` gives each value its form, and `OptionValues` reads the same usage lines.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a name read at run time cannot narrow the record.
  const values = read as OptionValues;

  faults.push(...valueFaults(values));

  if (slot?.["open"] === "" && args.length === 0) {
    faults.push(`<${slot["name"]}> is required`);
  }

  faults.push(
    ...own.flatMap(({ flag, optional }) =>
      optional || given.has(flag) ? [] : [`--${flag} is required`]
    )
  );

  return { values, args, faults };
};

export const parseSessionCommand = (
  argv: readonly string[]
): SessionCommand & { action: SessionAction } => {
  const [command, action = "", ...rest] = argv;

  if (command !== "session") {
    throw new ToolError("usage", "Expected session");
  }

  if (!isSessionAction(action)) {
    throw new ToolError(
      "usage",
      unknownName("action", `session ${action}`.trim())
    );
  }

  const name = `session ${action}` as const;
  const contract: SessionContract = SESSION_CONTRACTS[action];
  const { values, faults } = readArguments(name, rest, contract);

  if (faults.length > 0) {
    throw new ToolError("usage", `${faults.join("; ")}\nUsage: ${USAGE[name]}`);
  }

  const { limit, host, platform = "" } = values;

  return {
    action,
    values,
    limit: limit === undefined ? undefined : Number(limit),
    host: host === undefined ? undefined : toPlatform(host),
    platform: isPlatformId(platform) ? platform : undefined,
  };
};

const escapePipes = (text: string) => text.replaceAll("|", String.raw`\|`);

const recordRow = (
  heading: string,
  fields: { required: readonly string[]; optional: readonly string[] }
) =>
  `| record | ${heading} | ${[...fields.required, ...fields.optional.map((field) => `${field}?`)].join(", ")} |`;

// With a tool name, only the table head and the rows of that tool.
export const renderCallTable = (tool?: string) => {
  const usage = (type: string, headings: readonly ActionName[]) =>
    headings.flatMap((name) =>
      tool === undefined || name.startsWith(`${tool} `)
        ? [`| ${type} | ${name} | \`${escapePipes(USAGE[name])}\` |`]
        : []
    );

  const records = recordSchemas().flatMap((schema) =>
    schema.phased
      ? schema.phases
          .filter(({ author }) => author === "agent")
          .map((phase) => recordRow(`${schema.kind} (${phase.phase})`, phase))
      : [recordRow(schema.kind, schema)]
  );

  const table = [
    "| Type | Heading | Arguments |",
    "| --- | --- | --- |",
    ...usage("action", TOOL_ACTIONS),
    ...(tool === undefined ? records : []),
    ...usage(
      "session",
      SESSION_ACTIONS.map((action) => `session ${action}` as const)
    ),
  ];

  const intro = callTableIntro().flatMap((line) => [line, ""]);

  return `${[...(tool === undefined ? ["### call table", "", ...intro] : []), ...table].join("\n")}\n`;
};
