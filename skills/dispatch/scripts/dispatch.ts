import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { errorMessage } from "./lib/fs-ext.ts";
import { AmbiguousSessionIdentityError, findRepoRoot } from "./lib/session.ts";
import { main as toolkitMain } from "./toolkit/cli.ts";
import {
  isSessionAction,
  parseSessionCommand,
  renderCallTable,
  SESSION_CONTRACTS,
  stripGeneratedMarkers,
} from "./toolkit/contracts.ts";
import { helpSection } from "./toolkit/domain/markdown-structure.ts";
import type { CliDeps } from "./toolkit/handler.ts";
import { nodeDeps } from "./toolkit/node-deps.ts";
import { printReply, ToolError, toolFailure } from "./toolkit/output.ts";

// SECTION: help — prints call table from contracts or one toolkit.md section as raw text; reads no session, config or ledger.
const printHelp = (heading: string, deps: EntryDeps) => {
  const fail = (summary: string, reason: string, exit: number) => {
    printReply(deps.stdout, { ok: false, summary, path: null, reason });

    return exit;
  };

  const key = heading.toLowerCase();

  if (key === "call table") {
    deps.stdout(renderCallTable());

    return 0;
  }

  let lines: string[];

  try {
    lines = stripGeneratedMarkers(
      fs.readFileSync(
        path.join(deps.skillRoot, "references", "toolkit.md"),
        "utf-8"
      )
    ).split(/\r?\n/u);
  } catch (error) {
    return fail(errorMessage(error), "fault", 2);
  }

  const section = helpSection(lines, key);

  if (section === null) {
    return fail(
      `Unknown or empty heading; valid headings: ${lines
        .filter((line) => /^#{2,3} /u.test(line))
        .map((line) => line.replace(/^#{2,3} /u, ""))
        .join(", ")}`,
      "usage",
      1
    );
  }

  deps.stdout(`${section.text}
`);

  return 0;
};

type EntryDeps = CliDeps & { cwd?: () => string };

// The ambiguity refusal lists at most this many candidates within this many JSON bytes.
const CANDIDATE_LIMIT = 5;
const CANDIDATE_MAX_BYTES = 1024;

/** The reply and exit code of a failed `session` command. */
const sessionFailure = (error: unknown, argv: readonly string[]) => {
  if (error instanceof AmbiguousSessionIdentityError) {
    const candidates: string[] = [];

    for (const candidate of error.candidates.slice(0, CANDIDATE_LIMIT)) {
      if (
        Buffer.byteLength(JSON.stringify([...candidates, candidate])) >
        CANDIDATE_MAX_BYTES
      ) {
        break;
      }

      candidates.push(candidate);
    }

    const candidateCount = error.candidates.length;

    return {
      reply: {
        ok: false,
        summary: error.message,
        path: null,
        reason: "fault",
        help: "session reactivate",
        candidates,
        candidateCount,
        omitted: candidateCount - candidates.length,
      },
      exit: 2,
    };
  }

  const failure = toolFailure(error, 2, "fault");

  return {
    reply: {
      ok: false,
      summary: failure.message,
      path: null,
      reason: failure.reason,
      help: isSessionAction(argv[1] ?? "")
        ? `session ${argv[1]}`
        : "call table",
    },
    exit: failure.exit,
  };
};

export const main = async (
  argv: readonly string[] = process.argv.slice(2),
  deps: EntryDeps = nodeDeps()
) => {
  if (argv[0] === "help") {
    // NOTE: a `--flag` token and the token after it are options, not heading text.
    const words = argv
      .slice(1)
      .filter(
        (arg, index, rest) =>
          !arg.startsWith("--") && rest[index - 1]?.startsWith("--") !== true
      );

    return printHelp(words.join(" ").trim(), deps);
  }

  if (argv[0] !== "session") {
    return await toolkitMain([...argv], deps);
  }

  try {
    const command = parseSessionCommand(argv);
    const repo = findRepoRoot(deps.cwd ? deps.cwd() : process.cwd());

    if (repo === null) {
      throw new ToolError(1, "usage", "session requires a Git repository");
    }

    printReply(
      deps.stdout,
      await SESSION_CONTRACTS[command.action].run({ command, repo, deps })
    );

    return 0;
  } catch (error) {
    const { reply, exit } = sessionFailure(error, argv);
    printReply(deps.stdout, reply);

    return exit;
  }
};

export const isEntry = (
  argvPath: string | undefined,
  realpath: (file: string) => string = fs.realpathSync,
  moduleUrl = import.meta.url
) =>
  argvPath !== undefined &&
  argvPath !== "" &&
  pathToFileURL(realpath(path.resolve(argvPath))).href === moduleUrl;

// NOTE: Node resolves symlinks for import.meta.url but not argv[1]; compare real paths so symlinked skill installs run.
if (isEntry(process.argv[1])) {
  process.exitCode = await main();
}
