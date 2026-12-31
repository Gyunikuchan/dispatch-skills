import type { HostStage } from "./stages.ts";

/** The host stage of each action: `review` takes the stage of its review kind, and null marks an action that is not captured, because it reads what the captures hold. A `report render` capture only dates the walkthrough work and names its agents, so no count of toolkit calls holds it. */
export const CALL_STAGES = {
  "delegate run": "delegate",
  "review run": "review",
  "report render": "walkthrough",
  "report complete": null,
  "brief render": "implementation",
  "brief explorer": "implementation",
  "brief fix-review-lite": "implementation",
  "brief orchestrator": "implementation",
  "worktree continue": "implementation",
  "worktree commit": "implementation",
  "worktree abort": "implementation",
  "worktree deliver": "delivery",
  "worktree reopen": "implementation",
  "worktree drop": "implementation",
  "worktree squash": "implementation",
  "worktree close": "delivery",
  "worktree cleanup": "delivery",
  "worktree create": "implementation",
  "worktree land": "implementation",
  "worktree abandon": "implementation",
  "check run": "implementation",
  "brief verifier": "verification",
  "ledger append": "implementation",
  "ledger query": "implementation",
  "doctor run": "implementation",
  "status show": "implementation",
  "lint run": "implementation",
  "diagnostics render": null,
} as const satisfies Readonly<Record<string, HostStage | "review" | null>>;

export type ToolAction = keyof typeof CALL_STAGES;

export const isToolAction = (name: string): name is ToolAction =>
  Object.hasOwn(CALL_STAGES, name);

/** The usage line of each action. It governs the generated help, the reading of a call and the option types. */
export const USAGE = {
  "delegate run":
    "delegate run [<question-file|->|--text <text>] --session <session> [--level <level>] [--pins <pins>] [--model <id>] [--effort <level>] [--native-failed '<attempt>=<reason>' ...]",
  "review run":
    "review run <target> --session <session> [--kind plan|design|code] [--spec <path>] [--level <level>] [--pins <pins>] [--model <id>] [--effort <level>] [--native-failed '<attempt>=<reason>' ...] [--resume-ref <ref>] [--note <file|->]",
  "report render": "report render --session <session>",
  "report complete": "report complete --session <session>",
  "brief render": "brief render <task> --session <session>",
  "brief explorer":
    "brief explorer [<values.json|->] [--json <json|->] [--objective <text> --questions <text> [--output-path <path>]] [--solo] --session <session>",
  "brief fix-review-lite":
    "brief fix-review-lite [<plan-or-design-path|code-review-id>] [--skip --reason <reason>] --session <session>",
  "brief orchestrator":
    "brief orchestrator --increment <id> [--parent-model-effort <text>] --session <session>",
  "worktree continue": "worktree continue <task> --session <session>",
  "worktree commit":
    "worktree commit --session <session> --reason <reason> [--review-fix <json-file|-> | --review-fix-json <json|->]",
  "worktree abort":
    "worktree abort <task> --session <session> --reason <reason>",
  "worktree deliver":
    "worktree deliver --session <session> (--commit <message-file|-> | --message <text>)",
  "worktree reopen":
    "worktree reopen --session <session> [--include <commit>[,<commit>...]]",
  "worktree drop": "worktree drop --session <session> --reason <reason>",
  "worktree squash":
    "worktree squash --session <session> (--commit <message-file|-> | --message <text>)",
  "worktree close": "worktree close --session <session> --reason <reason>",
  "worktree cleanup": "worktree cleanup --session <session>",
  "worktree create":
    "worktree create <task> --session <session> [--relaunch] [--tier coding] [--brief]",
  "worktree land":
    "worktree land <task>[,<task>...] --session <session> [--no-check | --no-reuse] [--ack-stale <rationale>]",
  "worktree abandon":
    "worktree abandon <task> --session <session> --reason <reason>",
  "check run": "check run --session <session> [--no-reuse | --open]",
  "brief verifier":
    "brief verifier [<values.json|->] [--json <json|->] [--constraints <text>] [--cycle <n>] [--checkout-path <path>] [--base <ref>] [--spec-path <path>] [--rows <id,...>] --session <session>",
  "ledger append":
    "ledger append [<record.json|->] [--json <json|->] --session <session>",
  "ledger query":
    "ledger query --session <session> [--kind <kind>] [--key <key>] [--since <seq>]",
  "doctor run": "doctor run --session <session> [--level <level>] [--probe]",
  "status show": "status show --session <session> [--resume]",
  "lint run":
    "lint run <artifact> --session <session> [--edit <fields.json|-> | --json <json|-> | --class <class> --rationale <text> --affects <id[,id...]> --diff-ref <ref>] [--confirm <quote>] [--fix-review-lite] [--fix] [--cycle <n>]",
  "diagnostics render": "diagnostics render --session <session>",
  "session init":
    'session init --objective "<objective>" --host <platform> [--session-id <id>]',
  "session reactivate":
    "session reactivate --session-dir <session> --host <platform>",
  "session quota-reprobe":
    "session quota-reprobe --session-dir <session> --platform <id> --mode <mode> [--model <alias>]",
  "session list": "session list [--limit <n>]",
  "session seed-increment":
    "session seed-increment --design-session <dir> --increment <id> --host <platform> [--brief] [--parent-model-effort <text>]",
  "session controller-capture":
    "session controller-capture --session-dir <session> --host <platform> [--ref <rev>]",
} as const satisfies Readonly<Record<ToolAction | `session ${string}`, string>>;

export type ActionName = keyof typeof USAGE;

type SessionActionOf<Name> = Name extends `session ${infer Action}`
  ? Action
  : never;

export type SessionAction = SessionActionOf<ActionName>;

// SECTION: Options
// A flag followed by a value token takes a string, a trailing `...` repeats it, any other flag is boolean, and one outside every `[…]` and `(…)` is required.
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

export const OPTIONS = Object.entries(USAGE).flatMap(([action, usageLine]) =>
  grammarFlags(usageLine).map((option) => ({ ...option, action }))
);

// The types below read a usage line by the same rules.

/** The name and value type of the option that starts `Text`, which ends before the next `--`. */
type OptionAt<Text extends string> = Text extends `${infer Name} ${infer After}`
  ? Name extends `${infer Switch}]`
    ? readonly [Switch, true]
    : After extends "" | `${"]" | ")" | "|"}${string}`
      ? readonly [Name, true]
      : After extends `${string} ...${string}`
        ? readonly [Name, readonly string[]]
        : readonly [Name, string]
  : Text extends `${infer Switch}]${string}`
    ? readonly [Switch, true]
    : readonly [Text, true];

type OptionsOf<Line extends string> = Line extends `${string}--${infer Rest}`
  ? Rest extends `${infer Own}--${string}`
    ? OptionAt<Own> | OptionsOf<Rest>
    : OptionAt<Rest>
  : never;

type Option = OptionsOf<(typeof USAGE)[ActionName]>;

export type OptionName = Option[0];

/** The options whose value has the type `Value`. */
export type OptionOf<Value> = Extract<Option, readonly [string, Value]>[0];

/** The options that a call gives. It holds those of every action, so it does not show that an option belongs to another action. */
export type OptionValues = { [Item in Option as Item[0]]?: Item[1] };
