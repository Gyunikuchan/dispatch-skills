import {
  isPlatformId,
  normalizePlatform,
  PLATFORMS,
} from "../lib/platform-registry.ts";
import { SPECS } from "../platforms/index.ts";
import { renderOrchestratorBrief } from "./brief-orchestrator.ts";
import {
  renderExplorerBrief,
  renderTestCleanupBrief,
} from "./brief-utility.ts";
import { renderVerifierBrief } from "./brief-verifier.ts";
import { createWorktree, renderBrief } from "./brief.ts";
import { checkRun } from "./check.ts";
import { delegateRun } from "./delegate.ts";
import { close, deliver } from "./deliver.ts";
import { diagnosticsRender } from "./diagnostics.ts";
import { doctorRun } from "./doctor.ts";
import { isIncrementId } from "./domain/ids.ts";
import { renderLiteReview } from "./fix-review-lite.ts";
import type { Handler, HandlerContext } from "./handler.ts";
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
} from "./hints.ts";
import type { HintRule } from "./hints.ts";
import { abort, commit, continueIntegration } from "./integrate.ts";
import { land } from "./land.ts";
import { ledgerAppend, ledgerQuery } from "./ledger-command.ts";
import { LINT_RUN_ARGUMENTS, lintRun } from "./lint-command.ts";
import {
  STRUCTURED_SUMMARY_MAX_BYTES,
  SUMMARY_MAX_BYTES,
  ToolError,
} from "./output.ts";
import { recordSchemas } from "./records.ts";
import { reportComplete, reportRender } from "./report.ts";
import { CODE_TARGETS } from "./review-capture.ts";
import { requestedReviewKind, reviewRun } from "./review.ts";
import {
  captureCommand,
  hostSession,
  listCommand,
  quotaReprobe,
  seedCommand,
} from "./session-commands.ts";
import type {
  SessionCommand,
  SessionInput,
  SessionReply,
} from "./session-commands.ts";
import { statusShow } from "./status.ts";
import { cleanup } from "./worktree-cleanup.ts";
import { abandon } from "./writers.ts";

export const CALL_TABLE_MAX_BYTES = 12_288;

/** One toolkit action: its grammar drives generated help, flag parsing and flag scope; the rest is how the CLI routes its result. */
export interface ActionContract {
  readonly arguments: string;
  readonly handler: Handler;
  /** The boolean flag that alone makes `--host` required; without it the action refuses `--host`. */
  readonly hostWith?: string;
  /** How many positionals the action takes, for a handler that reads none through a payload reader. */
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
  /** The report and diagnostics actions read what observation writes, so they are not observed. */
  readonly observe?: false;
  /** The reason an `ok` result carries when its handler names none. */
  readonly okReason?: string;
  /** The step whose refusal points `help` at this action; `<step>:<reason>` takes one reason only. */
  readonly step?: string;
  /** The boolean flag under which the observation's resume reference joins the result. */
  readonly resumeRef?: string;
  /** Flags another action's grammar defines that this handler also reads; help omits them, the scope check accepts them. */
  readonly alsoReads?: readonly string[];
  /** The kind that names this action's diagnostics phase and stage. */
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

/** `a`, `a or b`, `a, b or c`. */
const alternatives = (items: readonly string[], word: "and" | "or") =>
  items.length === 1
    ? String(items[0])
    : `${items.slice(0, -1).join(", ")} ${word} ${String(items.at(-1))}`;

const callTableIntro = (): readonly string[] => [
  "A subagent assigned a map may run `lint run` on that map only, without `--edit`; the host runs other tools. Paths: artifact from repo root, record/question from cwd.",
  `Stdout is \`{ok, summary, path, reason?}\` plus the string or number value of ${alternatives(
    KEY_FIELDS.map((field) => `\`${field}\``),
    "or"
  )} when the handler returns it (\`hint\` <=${HINT_MAX_BYTES} B on \`ok: true\`); \`summary\` <=${SUMMARY_MAX_BYTES} B, except a JSON summary of ${alternatives(
    Object.entries<ActionContract>(ACTION_CONTRACTS).flatMap(
      ([action, { structured }]) =>
        structured === undefined
          ? []
          : [
              `\`${structured === true ? action : `${action} --${structured}`}\``,
            ]
    ),
    "or"
  )}: whole up to ${STRUCTURED_SUMMARY_MAX_BYTES} B, else \`{"truncated":true,"bytes":<n>}\` (read \`path\` for the value); \`path\` is session JSON or null on usage/write failure. Items: counts, \`first <k>:\` (<=5), \`+<n> more in result\`. Exit: 0 returned, 1 invalid input/usage, 2 fault, 3 lock held, 4 gate or \`native-pending\`.`,
  "`node <skills-dir>/dispatch/scripts/dispatch.ts help <heading words...>` prints raw text (exit 0, no session); an unknown or empty heading returns `usage` with valid headings, unreadable help `fault` (2). Refusals may include `help` (next heading), except `native-pending`.",
  "`\\|` separates alternatives; `?` marks optional record fields. `<...|->` reads a UTF-8 file or stdin (`-`, BOM ignored); prefer `-` or a file above 4,096 B. `ledger append <record.json|-> --session <session>` reads an object or array. `help <kind>` lists fields. Phased records list only the phases an agent appends with `ledger append`; `help writer`, `help integrate` and `help increment` list every phase.",
];

export const ACTION_CONTRACTS = {
  "delegate run": {
    arguments:
      "delegate run [<question-file|->|--text <text>] --session <session> --host <platform> [--level <level>] [--pins <pins>] [--model <id>] [--effort <level>] [--native-failed '<attempt>=<reason>' ...]",
    handler: delegateRun,
    hint: false,
    okReason: "complete",
  },
  "review run": {
    arguments:
      "review run <target> --session <session> --host <platform> [--kind plan|design|code] [--spec <path>] [--level <level>] [--pins <pins>] [--model <id>] [--effort <level>] [--native-failed '<attempt>=<reason>' ...] [--resume-ref <ref>] [--note <file|->]",
    handler: reviewRun,
    okReason: "complete",
    step: "review",
    hint: reviewRunHint,
    positionals: {
      min: 1,
      max: 1,
      refusal: `One review target is required: ${CODE_TARGETS}; plan and design targets are artifact paths`,
    },
    observedKind: requestedReviewKind,
  },
  "report render": {
    arguments: "report render --session <session>",
    handler: reportRender,
    positionals: {
      min: 0,
      max: 0,
      refusal: "report render takes no positional arguments",
    },
    observe: false,
  },
  "report complete": {
    arguments: "report complete --session <session>",
    handler: reportComplete,
    positionals: {
      min: 0,
      max: 0,
      refusal: "report complete takes no positional arguments",
    },
    hint: reportCompleteHint,
    observe: false,
  },
  "brief render": {
    arguments: "brief render <task> --session <session> --host <platform>",
    handler: renderBrief,
    positionals: ONE_TASK,
  },
  "brief explorer": {
    arguments:
      "brief explorer [<values.json|->] [--json <json|->] [--objective <text> --questions <text> [--output-path <path>]] [--solo] --session <session> --host <platform>",
    handler: renderExplorerBrief,
    hint: false,
  },
  "brief fix-review-lite": {
    arguments:
      "brief fix-review-lite [<plan-or-design-path|code-review-id>] [--skip --reason <reason>] --session <session> --host <platform>",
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
    arguments:
      "brief orchestrator --increment <id> [--parent-model-effort <text>] --session <session> --host <platform>",
    handler: renderOrchestratorBrief,
    positionals: {
      min: 0,
      max: 0,
      refusal:
        "brief orchestrator takes no values; pass --increment, and --parent-model-effort where the host does not inherit it",
    },
  },
  "brief test-cleanup": {
    arguments:
      "brief test-cleanup [<values.json|->] [--json <json|->] [--base <ref> --integration-path <path>] [--lane-failed '<lane-id>@<attempt>=<reason>' ...] --session <session> --host <platform>",
    handler: renderTestCleanupBrief,
  },
  "worktree continue": {
    arguments: "worktree continue <task> --session <session>",
    handler: continueIntegration,
    positionals: ONE_TASK,
  },
  "worktree commit": {
    arguments:
      "worktree commit --session <session> [--reason <reason>] [--review-fix <json-file|-> | --review-fix-json <json|-> | --test-cleanup <json-file|-> | --test-cleanup-json <json|-> | --helper-cleanup]",
    handler: commit,
    positionals: { min: 0, max: 0, refusal: "commit takes no task" },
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
    positionals: { min: 0, max: 0, refusal: "deliver takes no task" },
    hint: worktreeDeliverHint,
  },
  "worktree close": {
    arguments: "worktree close --session <session> --reason <reason>",
    handler: close,
    positionals: { min: 0, max: 0, refusal: "close takes no task" },
  },
  "worktree cleanup": {
    arguments: "worktree cleanup --session <session>",
    handler: cleanup,
    positionals: { min: 0, max: 0, refusal: "cleanup takes no task" },
    hint: false,
  },
  "worktree create": {
    arguments:
      "worktree create <task> --session <session> [--relaunch] [--tier coding] [--brief --host <platform>]",
    handler: createWorktree,
    positionals: ONE_TASK,
    hint: worktreeCreateHint,
    step: "integrate:integration-abandoned",
    hostWith: "brief",
  },
  "worktree land": {
    arguments:
      "worktree land <task>[,<task>...] --session <session> [--no-check | --no-reuse] [--ack-stale <rationale>]",
    handler: land,
    positionals: ONE_TASK,
    hint: landRunHint,
  },
  "worktree abandon": {
    arguments: "worktree abandon <task> --session <session> --reason <reason>",
    handler: abandon,
    positionals: ONE_TASK,
  },
  "check run": {
    arguments: "check run --session <session> [--no-reuse]",
    handler: checkRun,
    positionals: { min: 0, max: 0, refusal: "check run takes only options" },
    hint: checkRunHint,
    step: "check",
  },
  "brief verifier": {
    arguments:
      "brief verifier [<values.json|->] [--json <json|->] [--constraints <text>] [--cycle <n>] [--checkout-path <path>] [--base <ref>] [--spec-path <path>] --session <session> --host <platform>",
    handler: renderVerifierBrief,
  },
  "ledger append": {
    arguments:
      "ledger append [<record.json|->] [--json <json|->] --session <session> | ledger append - --cleanup skip --session <session>",
    handler: ledgerAppend,
    hint: ledgerAppendHint,
    step: "note",
  },
  "ledger query": {
    arguments:
      "ledger query --session <session> [--kind <kind>] [--key <key>] [--since <seq>]",
    handler: ledgerQuery,
    positionals: { min: 0, max: 0, refusal: "query takes only filters" },
    hint: false,
  },
  "doctor run": {
    arguments:
      "doctor run --session <session> --host <platform> [--level <level>] [--probe]",
    handler: doctorRun,
    hint: false,
    config: false,
    structured: true,
  },
  "status show": {
    arguments: "status show --session <session> [--resume]",
    handler: statusShow,
    positionals: { min: 0, max: 0, refusal: "status takes no arguments" },
    resumeRef: "resume",
    structured: "resume",
    alsoReads: ["spec"],
  },
  "lint run": {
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
    positionals: {
      min: 0,
      max: 0,
      refusal: "diagnostics render takes no positional arguments",
    },
    hint: false,
    observe: false,
  },
} as const satisfies Readonly<Record<string, ActionContract>>;

type ToolAction = keyof typeof ACTION_CONTRACTS;

const isToolAction = (action: string): action is ToolAction =>
  Object.hasOwn(ACTION_CONTRACTS, action);

export const TOOL_ACTIONS: readonly string[] = Object.keys(ACTION_CONTRACTS);

/** The contract of `action`, or undefined for an unknown action. */
export const actionContract = (action: string): ActionContract | undefined =>
  isToolAction(action) ? ACTION_CONTRACTS[action] : undefined;

// SECTION: Flag grammar
// The action grammar governs both generated help and CLI flag registration: a flag followed by a value token takes a string, a trailing `...` repeats it, and any other flag is boolean.
interface FlagGrammar {
  readonly type: "boolean" | "string";
  readonly multiple: boolean;
  readonly actions: readonly string[];
}

/** The value token a grammar names after its flag; none leaves the flag boolean. */
const FLAG_VALUE = /^(?![\])|]|--|$)\S+/u;

/** The flags that one action grammar names, in order; a flag in brackets is optional. */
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
  contracts: Readonly<
    Record<
      string,
      { readonly arguments: string; readonly alsoReads?: readonly string[] }
    >
  >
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

  for (const [action, { alsoReads = [] }] of Object.entries(contracts)) {
    for (const flag of alsoReads) {
      const known = result.get(flag);

      if (known === undefined) {
        throw new Error(
          `--${flag} is read by ${action} but no grammar defines it`
        );
      }

      known.actions.push(action);
    }
  }

  return result;
};

export const FLAG_GRAMMAR = flagGrammar(ACTION_CONTRACTS);

// `--session` names every action and `--host` has its own rule, so scope checks skip both.
const UNSCOPED_FLAGS = new Set(["session", "host"]);

/** Refuses the first given flag that `action`'s contract does not name. */
export const checkFlagScope = (
  values: HandlerContext["values"],
  action: string
) => {
  for (const [flag, { actions }] of FLAG_GRAMMAR) {
    if (
      values[flag] !== undefined &&
      !UNSCOPED_FLAGS.has(flag) &&
      !actions.includes(action)
    ) {
      throw new ToolError(
        1,
        "invalid-input",
        `--${flag} is only for ${alternatives(actions, "and")}`
      );
    }
  }
};

const HOST_ACTIONS: readonly string[] = FLAG_GRAMMAR.get("host")?.actions ?? [];

/** Whether `action` with these flags needs `--host`; it refuses `--host` otherwise. */
export const hostRequired = (
  action: string,
  values: HandlerContext["values"]
) => {
  const hostWith = actionContract(action)?.hostWith;

  return (
    HOST_ACTIONS.includes(action) &&
    (hostWith === undefined || values[hostWith] === true)
  );
};

export const HOST_SCOPE = `--host is only for ${alternatives(
  HOST_ACTIONS.map((action) => {
    const hostWith = actionContract(action)?.hostWith;

    return hostWith === undefined ? action : `${action} --${hostWith}`;
  }),
  "and"
)}`;

/** The platform a `--host` value names. */
export const parseHost = (raw: string) => {
  const host = normalizePlatform(raw);

  if (!isPlatformId(host)) {
    throw new ToolError(
      1,
      "usage",
      `Unknown --host; use ${PLATFORMS.join(", ")}`
    );
  }

  return host;
};

// SECTION: Session commands
/** One `session` action: its grammar drives help and flag parsing; `run` handles the parsed command. */
interface SessionContract {
  readonly arguments: string;
  /** `--` before the objective is an `init` and `reactivate` habit; no other action takes a positional. */
  readonly positional?: true;
  readonly run: (input: SessionInput) => SessionReply | Promise<SessionReply>;
}

export const SESSION_CONTRACTS = {
  init: {
    arguments:
      'session init --objective "<objective>" --host <platform> [--session-id <id>]',
    positional: true,
    run: hostSession,
  },
  reactivate: {
    arguments: "session reactivate --session-dir <session> --host <platform>",
    positional: true,
    run: hostSession,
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
} as const satisfies Readonly<Record<string, SessionContract>>;

type SessionAction = keyof typeof SESSION_CONTRACTS;

export const isSessionAction = (action: string): action is SessionAction =>
  Object.hasOwn(SESSION_CONTRACTS, action);

export const SESSION_ACTIONS =
  Object.keys(SESSION_CONTRACTS).filter(isSessionAction);

const ALL_SESSION_FLAGS = new Set(
  SESSION_ACTIONS.flatMap((action) =>
    grammarFlags(SESSION_CONTRACTS[action].arguments).map(({ flag }) => flag)
  )
);

const usage = (message: string) => new ToolError(1, "usage", message);

// Value rules per session flag, run in this order after the grammar check; each throws the flag's usage refusal.
const SESSION_FLAG_RULES = {
  limit: (value) => {
    if (!/^[1-9]\d*$/u.test(value)) {
      throw usage("--limit must be a positive integer");
    }
  },
  increment: (value) => {
    if (!isIncrementId(value)) {
      throw usage("--increment must be an increment ID such as I01");
    }
  },
  host: (value) => {
    parseHost(value);
  },
  platform: (value) => {
    if (!isPlatformId(value)) {
      throw usage("Unknown --platform");
    }
  },
  mode: (value, { platform }) => {
    if (
      platform !== undefined &&
      isPlatformId(platform) &&
      !SPECS[platform].modes.some((entry) => entry.id === value)
    ) {
      throw usage("Unknown --mode for platform");
    }
  },
} satisfies Readonly<
  Record<
    string,
    (value: string, flags: Readonly<Record<string, string>>) => void
  >
>;

/** Fills `flags` from `--name value` tokens, and from a `--name` that `booleans` lists as `"true"`; returns whether a `--` positional marker ended them. */
const readSessionFlags = (
  args: string[],
  flags: Record<string, string>,
  booleans: readonly string[]
) => {
  for (let token = args.shift(); token !== undefined; token = args.shift()) {
    if (token === "--") {
      return true;
    }

    if (!token.startsWith("--")) {
      throw usage(`Unexpected argument ${token}; use -- before the objective`);
    }

    const name = token.slice(2);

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

/** Parses `session <action> ...` against its contract; every refusal is `usage`. */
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
    grammar.flatMap(({ flag, type }) => (type === "boolean" ? [flag] : []))
  );

  // The refusal below names the required flags first.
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

  for (const [name, rule] of Object.entries(SESSION_FLAG_RULES)) {
    const value = flags[name];

    if (value !== undefined) {
      rule(value, flags);
    }
  }

  return { action, flags };
};

const escapePipes = (text: string) => text.replaceAll("|", String.raw`\|`);

// NOTE: hosts built a `focus` bullet from the field name alone, so its row states the item shape.
const FIELD_SHAPES = new Map([["focus.bullets", "{text, evidence}[]"]]);

const formatFields = (
  kind: string,
  required: readonly string[],
  optional: readonly string[]
) =>
  [...required, ...optional.map((field) => `${field}?`)]
    .map((field) => {
      const shape = FIELD_SHAPES.get(`${kind}.${field}`);

      return shape === undefined ? field : `${field} ${shape}`;
    })
    .join(", ");

/** Renders the bounded `### call table` help section from canonical action, record, and session contracts. */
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
      // Only the phases an agent appends with `ledger append`; `help writer`, `help integrate` and `help increment` list all.
      for (const phase of schema.phases.filter(
        ({ author }) => author === "agent"
      )) {
        rows.push(
          `| record | ${schema.kind} (${phase.phase}) | ${formatFields(schema.kind, phase.required, phase.optional)} |`
        );
      }
    } else {
      rows.push(
        `| record | ${schema.kind} | ${formatFields(schema.kind, schema.required, schema.optional)} |`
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

// NOTE: names are stripped because the marker appears twice and Node 22 (V8 12.4) rejects duplicate named groups.
const MARKER_SOURCE = GENERATED_MARKER.source.replaceAll(
  /\(\?<[A-Za-z]\w*>/gu,
  "("
);

const HELP_MARKER = new RegExp(
  `^${MARKER_SOURCE}(?:\\r?\\n|$)|${MARKER_SOURCE}`,
  "gmu"
);

/** Removes generated delimiters from help while preserving surrounding bytes. */
export const stripGeneratedMarkers = (markdown: string) =>
  markdown.replaceAll(HELP_MARKER, "");
