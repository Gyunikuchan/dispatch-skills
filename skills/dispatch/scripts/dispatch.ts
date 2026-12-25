import fs from "node:fs";
import path from "node:path";

import { isEntry } from "./lib/node-fs-ext.ts";
import { AmbiguousSessionIdentityError, findRepoRoot } from "./lib/session.ts";
import { ToolError } from "./lib/tool-error.ts";
import { isToolAction } from "./toolkit/capture-store.ts";
import { main as toolkitMain } from "./toolkit/cli.ts";
import {
  isSessionAction,
  parseSessionCommand,
  renderCallTable,
  SESSION_CONTRACTS,
  stripGeneratedMarkers,
} from "./toolkit/contracts.ts";
import {
  helpHeadings,
  helpSection,
} from "./toolkit/domain/markdown-structure.ts";
import type { CliDeps } from "./toolkit/handler.ts";
import { nodeDeps } from "./toolkit/node-deps.ts";
import { printReply, toolFailure } from "./toolkit/output.ts";

// SECTION: Help
const printHelp = (heading: string, deps: CliDeps) => {
  const fail = ({ message, reason, exit }: ToolError) => {
    printReply(deps.stdout, {
      ok: false,
      summary: message,
      path: null,
      reason,
    });

    return exit;
  };

  const key = heading.toLowerCase();

  if (key === "" || key === "call table") {
    deps.stdout(renderCallTable());

    return 0;
  }

  let text: string;

  try {
    text = stripGeneratedMarkers(
      fs.readFileSync(
        path.join(deps.skillRoot, "references", "toolkit.md"),
        "utf-8"
      )
    );
  } catch (error) {
    return fail(toolFailure(error, "fault"));
  }

  const section = helpSection(text, key);

  if (section === null) {
    return fail(
      new ToolError(
        "usage",
        `Unknown heading; valid headings: ${helpHeadings(text).join(", ")}`
      )
    );
  }

  deps.stdout(`${section.text}
`);

  return 0;
};

/** The heading that `argv` asks help for, "" for the call table; undefined when it asks for none. */
const helpTopic = (argv: readonly string[]) => {
  if (argv[0] === "help") {
    // NOTE: a `--flag` token and the token after it are options, not heading text; `--help` takes no value.
    return argv
      .slice(1)
      .filter((arg) => arg !== "--help")
      .filter(
        (arg, index, rest) =>
          !arg.startsWith("--") && rest[index - 1]?.startsWith("--") !== true
      )
      .join(" ")
      .trim();
  }

  const end = argv.indexOf("--");
  const options = argv.slice(0, end === -1 ? undefined : end);
  const [tool = "", action = ""] = argv;
  const name = `${tool} ${action}`;

  const topic =
    isToolAction(name) || (tool === "session" && isSessionAction(action))
      ? name
      : "";

  return options.includes("--help") ? topic : undefined;
};

const CANDIDATE_LIMIT = 5;
const CANDIDATE_MAX_BYTES = 1024;

const sessionFailure = (error: unknown, argv: readonly string[]) => {
  const { message, reason, exit } = toolFailure(error, "fault");
  const refusal = { ok: false, summary: message, path: null, reason };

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
        ...refusal,
        help: "session reactivate",
        candidates,
        candidateCount,
        omitted: candidateCount - candidates.length,
      },
      exit,
    };
  }

  return {
    reply: {
      ...refusal,
      help: isSessionAction(argv[1] ?? "")
        ? `session ${argv[1]}`
        : "call table",
    },
    exit,
  };
};

export const main = async (
  argv: readonly string[] = process.argv.slice(2),
  deps: CliDeps = nodeDeps()
) => {
  const topic = helpTopic(argv);

  if (topic !== undefined) {
    return printHelp(topic, deps);
  }

  if (argv[0] !== "session") {
    return await toolkitMain([...argv], deps);
  }

  try {
    const command = parseSessionCommand(argv);
    const repo = findRepoRoot(deps.cwd ? deps.cwd() : process.cwd());

    if (repo === null) {
      throw new ToolError("usage", "session requires a Git repository");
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

if (isEntry(import.meta.url)) {
  process.exitCode = await main();
}
