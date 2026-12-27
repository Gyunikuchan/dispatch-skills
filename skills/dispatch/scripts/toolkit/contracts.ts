import { unnamedSource } from "../lib/escape-regexp.ts";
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
import { ARTIFACT_REVIEW_KINDS, isIncrementId } from "./domain/ids.ts";
import { isToolAction } from "./domain/tool-actions.ts";
import type { ToolAction } from "./domain/tool-actions.ts";
import { renderLiteReview } from "./fix-review-lite.ts";
import { drop, reopen } from "./follow-up.ts";
import type { Handler, HandlerContext, SessionAction } from "./handler.ts";
import {
  checkRunHint,
  HINT_MAX_BYTES,
  landRunHint,
  ledgerAppendHint,
  lintRunHint,
  reportCompleteHint,
  reviewRunHint,
  worktreeCreateHint,
  worktreeDeliverHint,
  worktreeDropHint,
  worktreeReopenHint,
  worktreeSquashHint,
} from "./hints.ts";
import type { HintRule } from "./hints.ts";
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
import type {
  SessionCommand,
  SessionInput,
  SessionReply,
} from "./session-commands.ts";
import { squash } from "./squash.ts";
import { statusShow } from "./status.ts";
import { cleanup } from "./worktree-cleanup.ts";
import { abandon } from "./writers.ts";

export const CALL_TABLE_MAX_BYTES = 12_288;

type RefusalHelp = Readonly<Partial<Record<ReplyReason, string>>>;

export interface ActionContract {
  readonly arguments: string;
  readonly handler: Handler;
  /** The call runs on the session host: always, or only with the named boolean flag. */
  readonly onHost?: true | string;
  /** The rule of the step hint, else the hint every action shares; standalone, terminal and review-adjudication actions omit it. */
  readonly hint?: false | HintRule;
  /** The action reports an invalid host config in its own reply, so it runs without one. */
  readonly config?: false;
  readonly okReason?: string;
  /** The step whose refusal points `help` at this action. */
  readonly step?: StepName;
  /** The help heading of a refusal reason whose recovery text stands outside the action's own section. */
  readonly refusalHelp?: RefusalHelp;
  /** The boolean flag under which the observation's resume reference joins the result. */
  readonly resumeRef?: string;
  readonly observedKind?: (
    values: HandlerContext["values"],
    args: HandlerContext["args"]
  ) => string;
}

/** The next-action fields that a routine step reads from stdout when the result went to a file. */
export const KEY_FIELDS: readonly string[] = [
  "briefPath",
  "findingsCount",
  "rulingsFile",
  "hash",
  "warning",
];

const alternatives = (items: readonly string[], word: "and" | "or") =>
  items.length === 1
    ? String(items[0])
    : `${items.slice(0, -1).join(", ")} ${word} ${String(items.at(-1))}`;

const callTableIntro = (): readonly string[] => [
  "A subagent assigned a map may run `lint run` on that map only, without `--edit`; the host runs other tools. Paths: artifact from repo root, record/question from cwd.",
  `Stdout is one JSON line: \`{ok, value, reason?}\` for a result of <=${VALUE_MAX_BYTES} B as compact JSON; else \`{ok, summary?, path, reason?}\` (read the session JSON at \`path\`) plus any ${alternatives(
    KEY_FIELDS.map((field) => `\`${field}\``),
    "or"
  )} that it holds; \`{ok: false, summary, reason}\` for a refusal or fault with no result. \`hint\` <=${HINT_MAX_BYTES} B on \`ok: true\`; \`summary\` <=${SUMMARY_MAX_BYTES} B. Items: counts, \`first <k>:\` (<=${SUMMARY_ITEM_LIMIT}), \`+<n> more in result\`. Exit: 0 returned, 1 invalid input/usage, 2 fault, 3 lock held, 4 gate or \`native-pending\`.`,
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
    arguments:
      "delegate run [<question-file|->|--text <text>] --session <session> [--level <level>] [--pins <pins>] [--model <id>] [--effort <level>] [--native-failed '<attempt>=<reason>' ...]",
    handler: delegateRun,
    hint: false,
    okReason: "complete",
  },
  "review run": {
    onHost: true,
    arguments: `review run <target> --session <session> [--kind ${[...ARTIFACT_REVIEW_KINDS, "code"].join("|")}] [--spec <path>] [--level <level>] [--pins <pins>] [--model <id>] [--effort <level>] [--native-failed '<attempt>=<reason>' ...] [--resume-ref <ref>] [--note <file|->]`,
    handler: reviewRun,
    okReason: "complete",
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
    arguments: "report render --session <session>",
    handler: reportRender,
  },
  "report complete": {
    arguments: "report complete --session <session>",
    handler: reportComplete,
    hint: reportCompleteHint,
  },
  "brief render": {
    onHost: true,
    arguments: "brief render <task> --session <session>",
    handler: renderBrief,
  },
  "brief explorer": {
    onHost: true,
    arguments:
      "brief explorer [<values.json|->] [--json <json|->] [--objective <text> --questions <text> [--output-path <path>]] [--solo] --session <session>",
    handler: renderExplorerBrief,
    hint: false,
  },
  "brief fix-review-lite": {
    onHost: true,
    arguments:
      "brief fix-review-lite [<plan-or-design-path|code-review-id>] [--skip --reason <reason>] --session <session>",
    handler: renderLiteReview,
    step: "fix-review-lite",
  },
  "brief orchestrator": {
    onHost: true,
    arguments:
      "brief orchestrator --increment <id> [--parent-model-effort <text>] --session <session>",
    handler: renderOrchestratorBrief,
  },
  "worktree continue": {
    arguments: "worktree continue <task> --session <session>",
    handler: continueIntegration,
  },
  "worktree commit": {
    arguments:
      "worktree commit --session <session> --reason <reason> [--review-fix <json-file|-> | --review-fix-json <json|->]",
    handler: commit,
  },
  "worktree abort": {
    arguments: "worktree abort <task> --session <session> --reason <reason>",
    handler: abort,
  },
  "worktree deliver": {
    arguments:
      "worktree deliver --session <session> (--commit <message-file|-> | --message <text>)",
    handler: deliver,
    hint: worktreeDeliverHint,
    refusalHelp: {
      "reopen-required": "worktree reopen",
      "verification-required": "verification re-check",
      "story-required": "report render",
      "sync-review-required": "brief fix-review-lite",
      "fix-review-lite-required": "brief fix-review-lite",
      ...helpAt("worktree deliver recovery", [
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
    arguments:
      "worktree reopen --session <session> [--include <commit>[,<commit>...]]",
    handler: reopen,
    hint: worktreeReopenHint,
  },
  "worktree drop": {
    arguments: "worktree drop --session <session> --reason <reason>",
    handler: drop,
    hint: worktreeDropHint,
  },
  "worktree squash": {
    arguments:
      "worktree squash --session <session> (--commit <message-file|-> | --message <text>)",
    handler: squash,
    hint: worktreeSquashHint,
  },
  "worktree close": {
    arguments: "worktree close --session <session> --reason <reason>",
    handler: close,
  },
  "worktree cleanup": {
    arguments: "worktree cleanup --session <session>",
    handler: cleanup,
    hint: false,
  },
  "worktree create": {
    arguments:
      "worktree create <task> --session <session> [--relaunch] [--tier coding] [--brief]",
    handler: createWorktree,
    hint: worktreeCreateHint,
    onHost: "brief",
    refusalHelp: { "baseline-pending": "check run" },
  },
  "worktree land": {
    arguments:
      "worktree land <task>[,<task>...] --session <session> [--no-check | --no-reuse] [--ack-stale <rationale>]",
    handler: land,
    hint: landRunHint,
    refusalHelp: { "integration-abandoned": "worktree create" },
  },
  "worktree abandon": {
    arguments: "worktree abandon <task> --session <session> --reason <reason>",
    handler: abandon,
  },
  "check run": {
    arguments: "check run --session <session> [--no-reuse | --open]",
    handler: checkAction,
    hint: checkRunHint,
    step: "check",
  },
  "brief verifier": {
    onHost: true,
    arguments:
      "brief verifier [<values.json|->] [--json <json|->] [--constraints <text>] [--cycle <n>] [--checkout-path <path>] [--base <ref>] [--spec-path <path>] --session <session>",
    handler: renderVerifierBrief,
  },
  "ledger append": {
    arguments:
      "ledger append [<record.json|->] [--json <json|->] --session <session>",
    handler: ledgerAppend,
    hint: ledgerAppendHint,
    step: "note",
  },
  "ledger query": {
    arguments:
      "ledger query --session <session> [--kind <kind>] [--key <key>] [--since <seq>]",
    handler: ledgerQuery,
    hint: false,
  },
  "doctor run": {
    onHost: true,
    arguments: "doctor run --session <session> [--level <level>] [--probe]",
    handler: doctorRun,
    hint: false,
    config: false,
  },
  "status show": {
    arguments: "status show --session <session> [--resume]",
    handler: statusShow,
    resumeRef: "resume",
  },
  "lint run": {
    onHost: "fix-review-lite",
    arguments:
      "lint run <artifact> --session <session> [--edit <fields.json|-> | --json <json|-> | --class <class> --rationale <text> --affects <id[,id...]> --diff-ref <ref>] [--confirm <quote>] [--fix-review-lite] [--fix] [--cycle <n>]",
    handler: lintRun,
    hint: lintRunHint,
    step: "edit",
  },
  "diagnostics render": {
    arguments: "diagnostics render --session <session>",
    handler: diagnosticsRender,
    hint: false,
  },
} as const satisfies Readonly<Record<ToolAction, ActionContract>>;

export const TOOL_ACTIONS = Object.keys(ACTION_CONTRACTS).filter(isToolAction);

export const actionContract = (action: string): ActionContract | undefined =>
  isToolAction(action) ? ACTION_CONTRACTS[action] : undefined;

export const runsOnHost = (
  action: string,
  values: HandlerContext["values"]
) => {
  const onHost = actionContract(action)?.onHost;

  return onHost === true || (onHost !== undefined && values[onHost] === true);
};

export const toPlatform = (raw: string) => {
  const id = normalizePlatform(raw);

  return isPlatformId(id) ? id : undefined;
};

// SECTION: Session commands
interface SessionContract {
  readonly arguments: string;
  /** Hosts still write a bare `--` before an objective, although `--objective` carries it; what follows is ignored. */
  readonly positional?: true;
  readonly run: (input: SessionInput) => SessionReply | Promise<SessionReply>;
}

export const SESSION_CONTRACTS = {
  init: {
    arguments:
      'session init --objective "<objective>" --host <platform> [--session-id <id>]',
    positional: true,
    run: initCommand,
  },
  reactivate: {
    arguments: "session reactivate --session-dir <session> --host <platform>",
    positional: true,
    run: reactivateCommand,
  },
  "quota-reprobe": {
    arguments:
      "session quota-reprobe --session-dir <session> --platform <id> --mode <mode> [--model <alias>]",
    run: quotaReprobe,
  },
  list: { arguments: "session list [--limit <n>]", run: listCommand },
  "seed-increment": {
    arguments:
      "session seed-increment --design-session <dir> --increment <id> --host <platform> [--brief] [--parent-model-effort <text>]",
    run: seedCommand,
  },
  "controller-capture": {
    arguments:
      "session controller-capture --session-dir <session> --host <platform> [--ref <rev>]",
    run: captureCommand,
  },
} as const satisfies Readonly<Record<SessionAction, SessionContract>>;

export const isSessionAction = (action: string): action is SessionAction =>
  Object.hasOwn(SESSION_CONTRACTS, action);

export const SESSION_ACTIONS =
  Object.keys(SESSION_CONTRACTS).filter(isSessionAction);

const ALL_ACTIONS: readonly string[] = [
  ...TOOL_ACTIONS,
  ...SESSION_ACTIONS.map((action) => `session ${action}`),
];

export const TOOL_NAMES: readonly string[] = [
  ...new Set(ALL_ACTIONS.map((name) => name.split(" ", 1)[0] ?? "")),
];

/** The refusal for an unknown action or help heading: one suggestion that is not run, else the names of its group, else the tools (and record kinds for a heading). */
export const unknownName = (noun: "action" | "help heading", given: string) => {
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
// The usage lines govern generated help and the reading of a call: a flag followed by a value token takes a string, a trailing `...` repeats it, any other flag is boolean, and one outside every `[…]` and `(…)` is required.
const FLAG_VALUE = /^(?![\])|]|--|$)\S+/u;

const grammarFlags = (usageLine: string) =>
  Array.from(
    usageLine.matchAll(/--(?<flag>[a-z][a-z-]*)\b(?=(?<rest>.*))/gu),
    (match) => {
      const before = usageLine.slice(0, match.index);
      const rest = String(match.groups?.["rest"]).trimStart();
      const value = FLAG_VALUE.exec(rest)?.[0];

      return {
        flag: String(match.groups?.["flag"]),
        type: value === undefined ? ("boolean" as const) : ("string" as const),
        multiple:
          value !== undefined &&
          rest.slice(value.length).trimStart().startsWith("..."),
        optional: before.split(/[[(]/u).length > before.split(/[\])]/u).length,
      };
    }
  );

/** Each option of each usage line. */
export const OPTIONS = [
  ...Object.entries(ACTION_CONTRACTS),
  ...SESSION_ACTIONS.map(
    (name) => [`session ${name}`, SESSION_CONTRACTS[name]] as const
  ),
].flatMap(([action, { arguments: usageLine }]) =>
  grammarFlags(usageLine).map((option) => ({ ...option, action }))
);

/** The faults of the option values with a fixed form; an option that the call lacks has none. */
const valueFaults = (values: HandlerContext["values"]) => {
  const { host, platform, mode, limit, increment } = values;

  const id =
    typeof platform === "string" && isPlatformId(platform)
      ? platform
      : undefined;

  return [
    typeof host === "string" &&
      toPlatform(host) === undefined &&
      `Unknown --host; use ${PLATFORMS.join(", ")}`,
    typeof platform === "string" && id === undefined && "Unknown --platform",
    id !== undefined &&
      typeof mode === "string" &&
      !SPECS[id].modes.some((entry) => entry.id === mode) &&
      "Unknown --mode for platform",
    typeof limit === "string" &&
      !/^[1-9]\d*$/u.test(limit) &&
      "--limit must be a positive integer",
    typeof increment === "string" &&
      !isIncrementId(increment) &&
      "--increment must be an increment ID such as I01",
  ].filter((fault) => fault !== false);
};

/** Reads a whole call against the usage line of its action and collects every fault: those of the arguments in their order, then those of the values, then the missing ones. A `<…>` right after the action name is its one positional, required without `[…]`. A session command takes `--session` for `--session-dir` and no option twice; a tool action also takes `--host`. */
// oxlint-disable-next-line eslint/complexity -- one branch per kind of argument fault.
export const readArguments = (
  {
    arguments: usageLine,
    positional,
  }: Pick<ActionContract, "arguments"> & Pick<SessionContract, "positional">,
  argv: readonly string[]
) => {
  const isSession = usageLine.startsWith("session ");
  const own = grammarFlags(usageLine);
  const accepted = own.map(({ flag }) => flag);
  accepted.push(...(isSession ? [] : ["host"]));

  const slot = /^\S+ \S+ (?<open>\[?)<(?<name>[^>]*)>/u.exec(usageLine)?.groups;

  // A value-less `--edit` adds nothing to the edit field options, so it drops.
  const editFields = argv.some((arg) =>
    EDIT_FIELDS.some(({ flag }) => arg.split("=", 1)[0] === `--${flag}`)
  );

  const values: HandlerContext["values"] = {};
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
      const owners = OPTIONS.flatMap(({ flag, action }) =>
        flag === name ? [action] : []
      );

      faults.push(`--${name} is only for ${alternatives(owners, "and")}`);
      continue;
    }

    if (isSession && Object.hasOwn(values, name)) {
      faults.push(`--${name} is repeated`);
    }

    const blank = value?.trim() === "";

    if (option.type === "boolean") {
      if (value !== undefined) {
        faults.push(`--${name} takes no value`);
      }
    } else if (value === undefined || blank) {
      faults.push(`--${name} requires a ${blank ? "nonempty " : ""}value`);
    }

    // A faulty option still counts as given, so it is not also reported as required.
    const read = blank ? true : (value ?? true);

    values[name] =
      option.multiple && typeof read === "string"
        ? [...[values[name] ?? []].flat(), read]
        : read;
  }

  faults.push(...valueFaults(values));

  if (slot?.["open"] === "" && args.length === 0) {
    faults.push(`<${slot["name"]}> is required`);
  }

  faults.push(
    ...own.flatMap(({ flag, optional }) =>
      optional || Object.hasOwn(values, flag) ? [] : [`--${flag} is required`]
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

  const contract: SessionContract = SESSION_CONTRACTS[action];
  const { values, faults } = readArguments(contract, rest);

  if (faults.length > 0) {
    throw new ToolError(
      "usage",
      `${faults.join("; ")}\nUsage: ${contract.arguments}`
    );
  }

  const flags = Object.fromEntries(
    Object.entries(values).map(([name, value]) => [name, String(value)])
  );

  const { limit, host, platform = "" } = flags;

  return {
    action,
    flags,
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
  const usage = (type: string, heading: string, line: string) =>
    tool === undefined || heading.startsWith(`${tool} `)
      ? [`| ${type} | ${heading} | \`${escapePipes(line)}\` |`]
      : [];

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
    ...Object.entries(ACTION_CONTRACTS).flatMap(([heading, contract]) =>
      usage("action", heading, contract.arguments)
    ),
    ...(tool === undefined ? records : []),
    ...Object.entries(SESSION_CONTRACTS).flatMap(([action, contract]) =>
      usage("session", `session ${action}`, contract.arguments)
    ),
  ];

  const intro = callTableIntro().flatMap((line) => [line, ""]);

  return `${[...(tool === undefined ? ["### call table", "", ...intro] : []), ...table].join("\n")}\n`;
};

export const GENERATED_MARKER =
  /<!-- (?<cap1>END )?GENERATED: (?<cap2>[^\s<>]+) -->/gu;

const MARKER_SOURCE = unnamedSource(GENERATED_MARKER);

const HELP_MARKER = new RegExp(
  `^${MARKER_SOURCE}(?:\\r?\\n|$)|${MARKER_SOURCE}`,
  "gmu"
);

export const stripGeneratedMarkers = (markdown: string) =>
  markdown.replaceAll(HELP_MARKER, "");
