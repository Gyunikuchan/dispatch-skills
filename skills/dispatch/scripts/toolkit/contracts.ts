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
import { abort, continueIntegration } from "./integrate.ts";
import { land } from "./land.ts";
import { ledgerAppend, ledgerQuery } from "./ledger-command.ts";
import { lintRun } from "./lint-command.ts";
import {
  STRUCTURED_SUMMARY_MAX_BYTES,
  SUMMARY_ITEM_LIMIT,
  SUMMARY_MAX_BYTES,
} from "./output.ts";
import { recordSchemas } from "./records.ts";
import { reportComplete, reportRender } from "./report.ts";
import { CODE_TARGETS } from "./review-capture.ts";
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
  /** How many positionals the action takes; without it, none when the grammar names none, else the handler's payload reader counts them. */
  readonly positionals?: {
    readonly min: number;
    readonly max: number;
    readonly refusal: string;
  };
  /** The rule of the step hint, else the hint every action shares; standalone, terminal and review-adjudication actions omit it. */
  readonly hint?: false | HintRule;
  /** The action reports an invalid host config in its own reply, so it runs without one. */
  readonly config?: false;
  /** A JSON summary prints whole up to the structured bound: always, or under the named boolean flag. */
  readonly structured?: true | string;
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

/** The next-action fields that a routine step reads from stdout instead of the result file. */
export const KEY_FIELDS: readonly string[] = [
  "briefPath",
  "findingsCount",
  "rulingsFile",
  "hash",
  "warning",
];

const ONE_TASK = {
  min: 1,
  max: 1,
  refusal: "One task ID is required",
} as const;

const alternatives = (items: readonly string[], word: "and" | "or") =>
  items.length === 1
    ? String(items[0])
    : `${items.slice(0, -1).join(", ")} ${word} ${String(items.at(-1))}`;

const LINT_RUN_ARGUMENTS =
  "lint run <artifact> --session <session> [--edit <fields.json|-> | --json <json|-> | --class <class> --rationale <text> --affects <id[,id...]> --diff-ref <ref>] [--confirm <quote>] [--fix-review-lite] [--fix] [--cycle <n>]";

const callTableIntro = (): readonly string[] => [
  "A subagent assigned a map may run `lint run` on that map only, without `--edit`; the host runs other tools. Paths: artifact from repo root, record/question from cwd.",
  `Stdout is \`{ok, summary, path, reason?}\` plus any ${alternatives(
    KEY_FIELDS.map((field) => `\`${field}\``),
    "or"
  )} that the handler returns (\`hint\` <=${HINT_MAX_BYTES} B on \`ok: true\`); \`summary\` <=${SUMMARY_MAX_BYTES} B, except a JSON summary of ${alternatives(
    Object.entries<ActionContract>(ACTION_CONTRACTS).flatMap(
      ([action, { structured }]) =>
        structured === undefined
          ? []
          : [
              `\`${structured === true ? action : `${action} --${structured}`}\``,
            ]
    ),
    "or"
  )}: whole up to ${STRUCTURED_SUMMARY_MAX_BYTES} B, else \`{"truncated":true,"bytes":<n>}\` (read \`path\` for the value); \`path\` is session JSON or null on usage/write failure. Items: counts, \`first <k>:\` (<=${SUMMARY_ITEM_LIMIT}), \`+<n> more in result\`. Exit: 0 returned, 1 invalid input/usage, 2 fault, 3 lock held, 4 gate or \`native-pending\`.`,
  "`node <skills-dir>/dispatch/scripts/dispatch.ts help <heading words...>` prints raw text (exit 0, no session); a bare `help` prints this table and an action with `--help` its section. An unknown heading returns `usage` with valid headings, unreadable help `fault` (2). Refusals may include `help` (next heading), except `native-pending`. Tool actions run on the session's recorded host; `session reactivate` changes it.",
  "`\\|` separates alternatives; `?` marks optional record fields. `<...|->` reads a UTF-8 file or stdin (`-`, BOM ignored); prefer `-` or a file above 4,096 B. `ledger append` reads an object or array. `help <kind>` lists fields. Phased records list only the phases an agent appends; `help writer`, `help increment` and, for `integrate`, `help integrate` with `help ledger query` list every phase.",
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
    positionals: {
      min: 1,
      max: 1,
      refusal: `One review target is required: ${CODE_TARGETS}; ${ARTIFACT_REVIEW_KINDS.join(" and ")} targets are artifact paths`,
    },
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
    positionals: ONE_TASK,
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
    positionals: {
      min: 0,
      max: 1,
      refusal:
        "At most one plan or design artifact path or code review ID is accepted",
    },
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
    positionals: ONE_TASK,
  },
  "worktree commit": {
    arguments:
      "worktree commit --session <session> --reason <reason> [--review-fix <json-file|-> | --review-fix-json <json|->]",
    handler: commit,
  },
  "worktree abort": {
    arguments: "worktree abort <task> --session <session> --reason <reason>",
    handler: abort,
    positionals: ONE_TASK,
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
    positionals: ONE_TASK,
    hint: worktreeCreateHint,
    onHost: "brief",
    refusalHelp: { "baseline-pending": "check run" },
  },
  "worktree land": {
    arguments:
      "worktree land <task>[,<task>...] --session <session> [--no-check | --no-reuse] [--ack-stale <rationale>]",
    handler: land,
    positionals: ONE_TASK,
    hint: landRunHint,
    refusalHelp: { "integration-abandoned": "worktree create" },
  },
  "worktree abandon": {
    arguments: "worktree abandon <task> --session <session> --reason <reason>",
    handler: abandon,
    positionals: ONE_TASK,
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
    structured: true,
  },
  "status show": {
    arguments: "status show --session <session> [--resume]",
    handler: statusShow,
    resumeRef: "resume",
    structured: "resume",
  },
  "lint run": {
    onHost: "fix-review-lite",
    arguments: LINT_RUN_ARGUMENTS,
    handler: lintRun,
    positionals: {
      min: 1,
      max: 1,
      refusal: `lint run takes one artifact path. Usage: ${LINT_RUN_ARGUMENTS}`,
    },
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

// SECTION: Flag grammar
// The action grammar governs both generated help and CLI flag registration: a flag followed by a value token takes a string, a trailing `...` repeats it, and any other flag is boolean.
interface FlagGrammar {
  readonly type: "boolean" | "string";
  readonly multiple: boolean;
  readonly actions: readonly string[];
}

const FLAG_VALUE = /^(?![\])|]|--|$)\S+/u;

const grammarFlags = (grammar: string) =>
  Array.from(
    grammar.matchAll(/--(?<flag>[a-z][a-z-]*)\b(?=(?<rest>.*))/gu),
    (match) => {
      const before = grammar.slice(0, match.index);
      const rest = String(match.groups?.["rest"]).trimStart();
      const value = FLAG_VALUE.exec(rest)?.[0];

      return {
        flag: String(match.groups?.["flag"]),
        type: value === undefined ? ("boolean" as const) : ("string" as const),
        multiple:
          value !== undefined &&
          rest.slice(value.length).trimStart().startsWith("..."),
        optional: before.split("[").length > before.split("]").length,
      };
    }
  );

const flagGrammar = (
  contracts: Readonly<Record<string, { readonly arguments: string }>>
): ReadonlyMap<string, FlagGrammar> => {
  const result = new Map<
    string,
    { type: FlagGrammar["type"]; multiple: boolean; actions: string[] }
  >();

  for (const [action, contract] of Object.entries(contracts)) {
    for (const { flag, type, multiple } of grammarFlags(contract.arguments)) {
      const known = result.get(flag);

      if (known === undefined) {
        result.set(flag, { type, multiple, actions: [action] });
      } else if (known.type !== type || known.multiple !== multiple) {
        throw new Error(`--${flag} has two grammars in the action contracts`);
      } else if (!known.actions.includes(action)) {
        known.actions.push(action);
      }
    }
  }

  return result;
};

export const FLAG_GRAMMAR = flagGrammar(ACTION_CONTRACTS);

export const checkFlagScope = (
  values: HandlerContext["values"],
  action: string
) => {
  for (const [flag, { actions }] of FLAG_GRAMMAR) {
    if (
      values[flag] !== undefined &&
      flag !== "session" &&
      !actions.includes(action)
    ) {
      throw new ToolError(
        "invalid-input",
        `--${flag} is only for ${alternatives(actions, "and")}`
      );
    }
  }
};

export const checkPositionals = (
  { positionals, arguments: grammar }: ActionContract,
  args: readonly string[]
) => {
  const refused = positionals
    ? args.length < positionals.min || args.length > positionals.max
    : args.length > 0 && !/^\S+ \S+ \[?</u.test(grammar);

  if (refused) {
    throw new ToolError(
      "invalid-input",
      positionals?.refusal ??
        `The action takes no positional argument. Usage: ${grammar}`
    );
  }
};

export const runsOnHost = (
  action: string,
  values: HandlerContext["values"]
) => {
  const onHost = actionContract(action)?.onHost;

  return onHost === true || (onHost !== undefined && values[onHost] === true);
};

export const parseHost = (raw: string) => {
  const host = normalizePlatform(raw);

  if (!isPlatformId(host)) {
    throw new ToolError("usage", `Unknown --host; use ${PLATFORMS.join(", ")}`);
  }

  return host;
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

const ALL_SESSION_FLAGS = new Set(
  SESSION_ACTIONS.flatMap((action) =>
    grammarFlags(SESSION_CONTRACTS[action].arguments).map(({ flag }) => flag)
  )
);

const usage = (message: string) => new ToolError("usage", message);

const parseLimit = (value: string) => {
  if (!/^[1-9]\d*$/u.test(value)) {
    throw usage("--limit must be a positive integer");
  }

  return Number(value);
};

const parsePlatform = (value: string) => {
  if (!isPlatformId(value)) {
    throw usage("Unknown --platform");
  }

  return value;
};

const parseSessionValues = ({
  limit,
  increment,
  host,
  platform: rawPlatform,
  mode,
}: Readonly<Record<string, string>>) => {
  const count = limit === undefined ? undefined : parseLimit(limit);

  if (increment !== undefined && !isIncrementId(increment)) {
    throw usage("--increment must be an increment ID such as I01");
  }

  const hostId = host === undefined ? undefined : parseHost(host);

  const platform =
    rawPlatform === undefined ? undefined : parsePlatform(rawPlatform);

  if (
    mode !== undefined &&
    platform !== undefined &&
    !SPECS[platform].modes.some((entry) => entry.id === mode)
  ) {
    throw usage("Unknown --mode for platform");
  }

  return { limit: count, host: hostId, platform };
};

const readSessionFlags = (
  args: string[],
  flags: Record<string, string>,
  booleans: readonly string[],
  sessionAlias: boolean
) => {
  for (let token = args.shift(); token !== undefined; token = args.shift()) {
    if (token === "--") {
      return true;
    }

    if (!token.startsWith("--")) {
      throw usage(
        `Unexpected argument ${token}; session commands take only flags, such as --objective`
      );
    }

    // `--session` is the flag name of every other toolkit action.
    const name =
      sessionAlias && token === "--session" ? "session-dir" : token.slice(2);

    if (!ALL_SESSION_FLAGS.has(name) || Object.hasOwn(flags, name)) {
      throw usage(`Invalid or repeated flag ${token} for session`);
    }

    if (booleans.includes(name)) {
      flags[name] = "true";
      continue;
    }

    const value = args.shift();

    if (value === undefined || value === "" || value.startsWith("--")) {
      throw usage(`${token} requires a value`);
    }

    flags[name] = value;
  }

  return false;
};

export const parseSessionCommand = (
  argv: readonly string[]
): SessionCommand & { action: SessionAction } => {
  const args = [...argv];

  if (args.shift() !== "session") {
    throw usage("Expected session");
  }

  const action = args.shift() ?? "";

  if (!isSessionAction(action)) {
    throw usage(
      `session requires ${SESSION_ACTIONS.slice(0, -1).join(
        ", "
      )}, or ${String(SESSION_ACTIONS.at(-1))}`
    );
  }

  const flags: Record<string, string> = {};
  const contract: SessionContract = SESSION_CONTRACTS[action];
  const grammar = grammarFlags(contract.arguments);

  const positional = readSessionFlags(
    args,
    flags,
    grammar.flatMap(({ flag, type }) => (type === "boolean" ? [flag] : [])),
    grammar.some(({ flag }) => flag === "session-dir")
  );

  const allowed = grammar
    .toSorted((left, right) => Number(left.optional) - Number(right.optional))
    .map(({ flag }) => flag);

  for (const { flag, optional } of grammar) {
    if (!optional && typeof flags[flag] !== "string") {
      throw usage(`--${flag} is required`);
    }
  }

  if (
    Object.keys(flags).some((name) => !allowed.includes(name)) ||
    (positional && contract.positional === undefined)
  ) {
    throw usage(`session ${action} accepts only ${allowed.join(", ")}`);
  }

  for (const name of ["platform", "model", "mode"]) {
    if (flags[name]?.trim() === "") {
      throw usage(`--${name} requires a nonempty value`);
    }
  }

  return { action, flags, ...parseSessionValues(flags) };
};

const escapePipes = (text: string) => text.replaceAll("|", String.raw`\|`);

const formatFields = (
  required: readonly string[],
  optional: readonly string[]
) => [...required, ...optional.map((field) => `${field}?`)].join(", ");

export const renderCallTable = () => {
  const rows: string[] = [
    "| Type | Heading | Arguments |",
    "| --- | --- | --- |",
    ...Object.entries(ACTION_CONTRACTS).map(
      ([heading, contract]) =>
        `| action | ${heading} | \`${escapePipes(contract.arguments)}\` |`
    ),
  ];

  for (const schema of recordSchemas()) {
    if (schema.phased) {
      for (const phase of schema.phases.filter(
        ({ author }) => author === "agent"
      )) {
        rows.push(
          `| record | ${schema.kind} (${phase.phase}) | ${formatFields(phase.required, phase.optional)} |`
        );
      }
    } else {
      rows.push(
        `| record | ${schema.kind} | ${formatFields(schema.required, schema.optional)} |`
      );
    }
  }

  for (const action of SESSION_ACTIONS) {
    rows.push(
      `| session | session ${action} | \`${escapePipes(SESSION_CONTRACTS[action].arguments)}\` |`
    );
  }

  return `${[
    "### call table",
    "",
    ...callTableIntro().flatMap((line) => [line, ""]),
    ...rows,
  ]
    .join("\n")
    .trimEnd()}\n`;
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
