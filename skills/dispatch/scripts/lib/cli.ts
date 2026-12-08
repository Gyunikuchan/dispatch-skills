export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export const SESSION_ACTIONS = [
  "init",
  "reactivate",
  "quota-reprobe",
  "list",
  "seed-increment",
  "controller-capture",
] as const;

const FLAGS = new Set([
  "objective",
  "session-dir",
  "session-id",
  "platform",
  "model",
  "mode",
  "host",
  "limit",
  "design-session",
  "increment",
  "ref",
]);

// Each action names the flags it requires and the optional ones it takes; every other flag is refused.
const ACTION_FLAGS = {
  init: { required: ["objective", "host"], optional: ["session-id"] },
  reactivate: { required: ["session-dir", "host"], optional: [] },
  "quota-reprobe": {
    required: ["session-dir", "platform", "mode"],
    optional: ["model"],
  },
  list: { required: [], optional: ["limit"] },
  "seed-increment": {
    required: ["design-session", "increment", "host"],
    optional: [],
  },
  "controller-capture": {
    required: ["session-dir", "host"],
    optional: ["ref"],
  },
} satisfies Record<
  (typeof SESSION_ACTIONS)[number],
  { required: string[]; optional: string[] }
>;

// `--` before the objective is an `init` and `reactivate` habit; no other action takes a positional.
const NO_POSITIONAL = new Set([
  "quota-reprobe",
  "list",
  "seed-increment",
  "controller-capture",
]);

export interface ParsedCommand {
  action: string;
  flags: Record<string, string>;
}

/** Fills `flags` from `--name value` tokens; returns whether a `--` positional marker ended them. */
const readFlags = (
  args: string[],
  flags: Record<string, string>,
  command: string
) => {
  for (let token = args.shift(); token !== undefined; token = args.shift()) {
    if (token === "--") {
      return true;
    }

    if (!token.startsWith("--")) {
      throw new UsageError(
        `Unexpected argument ${token}; use -- before the objective`
      );
    }

    const name = token.slice(2);

    if (!FLAGS.has(name) || Object.hasOwn(flags, name)) {
      throw new UsageError(`Invalid or repeated flag ${token} for ${command}`);
    }

    const value = args.shift();

    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new UsageError(`${token} requires a value`);
    }

    flags[name] = value;
  }

  return false;
};

export const parseCommand = (argv: readonly string[]) => {
  const args = [...argv];
  const command = args.shift();

  if (command !== "session") {
    throw new UsageError("Expected session");
  }

  // SAFETY: `flags` starts empty and only string values are written below.
  const flags: Record<string, string> = {};

  const out: ParsedCommand = {
    action: args.shift() ?? "",
    flags,
  };

  const spec = Object.entries(ACTION_FLAGS).find(
    ([action]) => action === out.action
  )?.[1];

  if (spec === undefined) {
    throw new UsageError(
      `session requires ${SESSION_ACTIONS.slice(0, -1).join(
        ", "
      )}, or ${SESSION_ACTIONS.at(-1)}`
    );
  }

  const positional = readFlags(args, out.flags, command);

  const allowed = [...spec.required, ...spec.optional];

  for (const name of spec.required) {
    if (typeof out.flags[name] !== "string") {
      throw new UsageError(`--${name} is required`);
    }
  }

  const stray = Object.keys(out.flags).filter(
    (name) => !allowed.includes(name)
  );

  if (stray.length || (positional && NO_POSITIONAL.has(out.action))) {
    throw new UsageError(
      `session ${out.action} accepts only ${allowed.join(", ")}`
    );
  }

  for (const name of ["platform", "model", "mode"]) {
    if (out.flags[name]?.trim() === "") {
      throw new UsageError(`--${name} requires a nonempty value`);
    }
  }

  const { limit, increment } = out.flags;

  if (limit !== undefined && !/^[1-9]\d*$/u.test(limit)) {
    throw new UsageError("--limit must be a positive integer");
  }

  if (increment !== undefined && !/^I\d{2,}$/u.test(increment)) {
    throw new UsageError("--increment must be an increment ID such as I01");
  }

  return out;
};
