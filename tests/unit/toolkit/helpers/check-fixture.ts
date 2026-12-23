import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { parseJson } from "../../../../skills/dispatch/scripts/lib/json.ts";
import type {
  JsonObject,
  JsonValue,
} from "../../../../skills/dispatch/scripts/lib/json.ts";
import type { CliDeps } from "../../../../skills/dispatch/scripts/toolkit/handler.ts";
import { appendRecords } from "../../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  binding,
  rowsOf as foldedRows,
} from "../../../../skills/dispatch/scripts/toolkit/records.ts";
import type { Kind } from "../../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  contextMapSource,
  planSource,
} from "../../../e2e/helpers/toolkit-repo.ts";
import {
  flag,
  narrow,
  nullable,
  optional,
  text,
  withFields,
} from "../../../helpers/guards.ts";
import type { StubDeps } from "../../../helpers/main-with.ts";
import { mainWith } from "../../../helpers/main-with.ts";
import { gitModel } from "./git-model.ts";
import { sessionFixture } from "./session.ts";

export { planSource } from "../../../e2e/helpers/toolkit-repo.ts";

const envelope = withFields({
  ok: flag,
  summary: text,
  reason: optional(text),
  path: optional(nullable(text)),
});

export interface ShellResult {
  exit?: number;
  stdout?: string;
  stderr?: string;
}

/** What a plan command does in `cwd`: the files it writes, and its result. */
export type ShellScript = (
  cwd: string
) => ShellResult | undefined | Promise<ShellResult | undefined>;

// The plan commands a test may name, as `node -e "<code>"` snippets; each runs in process on the memory filesystem.
const unescape = (value: string) => value.replaceAll("\\n", "\n");
const arg = String.raw`'((?:[^'\\]|\\.)*)'`;

const SNIPPETS: {
  match: RegExp;
  run: (cwd: string, groups: string[]) => ShellResult;
}[] = [
  {
    match: /^process\.exit\((?<code>\d+)\)$/u,
    run: (_cwd, [code = "0"]) => ({ exit: Number(code) }),
  },
  {
    match: new RegExp(String.raw`^process\.stdout\.write\(${arg}\)$`, "u"),
    run: (_cwd, [out = ""]) => ({ stdout: unescape(out) }),
  },
  {
    match: new RegExp(
      String.raw`^require\('fs'\)\.appendFileSync\(${arg},${arg}\)$`,
      "u"
    ),
    run: (cwd, [file = "", body = ""]) => {
      fs.appendFileSync(path.resolve(cwd, file), unescape(body));

      return {};
    },
  },
  {
    match: new RegExp(
      String.raw`^require\('fs'\)\.writeFileSync\(${arg},${arg}\)$`,
      "u"
    ),
    run: (cwd, [file = "", body = ""]) => {
      fs.writeFileSync(path.resolve(cwd, file), unescape(body));

      return {};
    },
  },
  {
    match: new RegExp(
      String.raw`^process\.exit\(require\('fs'\)\.readFileSync\(${arg},'utf-8'\)\.trim\(\)===${arg}\?0:1\)$`,
      "u"
    ),
    run: (cwd, [file = "", wanted = ""]) => ({
      exit:
        fs.readFileSync(path.resolve(cwd, file), "utf-8").trim() === wanted
          ? 0
          : 1,
    }),
  },
  {
    match: new RegExp(
      String.raw`^process\.exit\(require\('fs'\)\.existsSync\(${arg}\) \? 1 : 0\)$`,
      "u"
    ),
    run: (cwd, [file = ""]) => ({
      exit: fs.existsSync(path.resolve(cwd, file)) ? 1 : 0,
    }),
  },
];

/** Runs a plan command of the form `node -e "<code>"` that `SNIPPETS` names; anything else is unscripted. */
const runSnippet = (command: string, cwd: string): ShellResult | undefined => {
  const code = /^node -e "(?<code>.*)"$/su.exec(command)?.groups?.["code"];

  if (code === undefined) {
    return undefined;
  }

  for (const { match, run } of SNIPPETS) {
    const found = match.exec(code);

    if (found) {
      return run(
        cwd,
        found.slice(1).map((part) => part ?? "")
      );
    }
  }

  return undefined;
};

/**
 * A repository on the Git model with a bound, confirmed plan, whose plan commands run in process on the memory
 * filesystem. `check run` then follows the real code path, from the integration worktree to the evidence records,
 * with no process spawned.
 */
export const checkRepo = async (
  source = planSource,
  files: Record<string, string> = {}
) => {
  const f = sessionFixture({ memory: true });
  const git = gitModel([".scratch", "ignored"]);
  const scripts = new Map<string, ShellScript>();
  const shells: { command: string; cwd: string }[] = [];

  const run: CliDeps["run"] = async (argv, options) => {
    if (argv[0] === "git") {
      return await git.run(argv, options);
    }

    const command = argv.at(-1) ?? "";
    shells.push({ command, cwd: options.cwd });

    const script = scripts.get(command) ?? ((cwd) => runSnippet(command, cwd));
    const result = await script(options.cwd);

    if (result === undefined) {
      throw new Error(`Unscripted command: ${command}`);
    }

    return {
      exit: result.exit ?? 0,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  };

  f.deps.run = run;
  fs.mkdirSync(path.join(f.root, "src"), { recursive: true });

  const base = {
    "src/file.ts": "initial\n",
    "work.plan.md": source,
    "work.plan.context.md": contextMapSource,
    "work.spec.md":
      "# Spec\n\n> **Status:** draft\n\n## Requirements\n### REQ-1 — Work\n- Acceptance: works\n",
    ...files,
  };

  for (const [name, body] of Object.entries(base)) {
    fs.mkdirSync(path.dirname(path.join(f.root, name)), { recursive: true });
    fs.writeFileSync(path.join(f.root, name), body);
  }

  git.init(f.root);
  git.commit(f.root, "base");

  await appendRecords(
    f.session,
    {
      kind: "bind",
      by: "orchestrator",
      key: "bind",
      data: { spec: "work.spec.md", plan: "work.plan.md" },
    },
    f.deps
  );

  const bound = currentHashes(f.root, binding(foldLedger(f.session)));

  await appendRecords(
    f.session,
    {
      kind: "confirm",
      by: "user",
      quote: "confirmed",
      key: "confirm",
      data: { spec: bound.spec },
    },
    f.deps
  );

  const exec = async (
    args: string[],
    hook?: CliDeps["hook"],
    overrides: Partial<StubDeps> = {}
  ) => {
    f.lines.length = 0;

    const exit = await mainWith([...args, "--session", f.session], {
      ...f.deps,
      ...(hook && { hook }),
      ...overrides,
    });

    const [line] = f.lines;

    if (f.lines.length !== 1 || line === undefined) {
      throw new Error("Expected one output line");
    }

    const output = narrow(parseJson(line), envelope);

    const value: JsonValue | null =
      output.path === undefined || output.path === null || output.path === ""
        ? null
        : parseJson(fs.readFileSync(output.path, "utf-8"));

    return { exit, output, value };
  };

  const integration = path.join(f.session, ".state/worktrees/integration");

  return {
    ...f,
    git,
    run: exec,
    /** Appends the orchestrator's `level` record, as a plan with a brief needs. */
    level: async (value = "low") =>
      await appendRecords(
        f.session,
        {
          kind: "level",
          by: "orchestrator",
          key: `level:${foldLedger(f.session).lastSeq}`,
          data: { level: value },
        },
        f.deps
      ),
    /** Appends an orchestrator `edit` record; without a change of the hash it only marks the affected tasks stale. */
    edit: async (data: JsonObject) =>
      await appendRecords(
        f.session,
        {
          kind: "edit",
          by: "orchestrator",
          key: `edit:${foldLedger(f.session).lastSeq}`,
          data,
        },
        f.deps
      ),
    /** Trimmed output of a Git command that must succeed; the working directory is the caller's repository unless named. */
    gitOut: async (args: string[], cwd = f.root) => {
      const result = await run(["git", ...args], { cwd });

      if (result.exit !== 0) {
        throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
      }

      return result.stdout.trim();
    },
    integration,
    /** Writes `file` in the integration worktree and commits it there, as a verifier or cleanup commit lands between check runs. */
    commitInIntegration: (file: string, body = "changed\n") => {
      const target = path.join(integration, file);

      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body);
      git.commit(integration, `change ${file}`);
    },
    /** Registers what `command` does in its working directory. */
    script: (command: string, body: ShellScript) => {
      scripts.set(command, body);
    },
    /** The plan commands run so far, in order. */
    shells,
  };
};

export type CheckRepo = Awaited<ReturnType<typeof checkRepo>>;

/** The ledger rows of one kind. */
export const rowsOf = <K extends Kind>(
  r: Pick<CheckRepo, "session">,
  kind: K
) => foldedRows(foldLedger(r.session), kind);

/**
 * Commands that wait for each other: `wait(me, other)` names a command that marks `me` and then holds until `other`
 * is marked, so only commands that run at the same time finish; a sequential run reaches the timeout and exits 3.
 * `attach` installs them in a repository.
 */
export const rendezvous = (timeout = 500) => {
  const marks = new Map<string, PromiseWithResolvers<undefined>>();
  const commands = new Map<string, ShellScript>();

  const mark = (name: string) => {
    const found = marks.get(name) ?? Promise.withResolvers<undefined>();
    marks.set(name, found);

    return found;
  };

  return {
    wait: (me: string, other: string) => {
      const command = `rendezvous ${me} ${other}`;

      commands.set(command, async () => {
        mark(me).resolve(undefined);

        const abort = new AbortController();

        const outcome = await Promise.race([
          mark(other).promise,
          sleep(timeout, "timeout" as const, {
            signal: abort.signal,
          }).catch(() => "aborted" as const),
        ]);

        abort.abort();

        return outcome === "timeout" ? { exit: 3 } : {};
      });

      return command;
    },
    attach: (r: Pick<CheckRepo, "script">) => {
      for (const [command, body] of commands) {
        r.script(command, body);
      }
    },
  };
};
