import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../skills/dispatch/scripts/lib/fs-ext.ts";
import { isEntry } from "../skills/dispatch/scripts/lib/node-fs-ext.ts";
import type { Read } from "./doc-links.ts";
import {
  fixtureIdentity,
  packErrors,
  packLines,
  renderPackRows,
} from "./pack-report.ts";
import type { Pack, PackFixtureOptions } from "./pack-report.ts";
import {
  growthErrors,
  measure,
  measureWholeFiles,
  READING_LIMITS,
  readingLine,
  VERBS,
  wholeFileLine,
} from "./reading-size.ts";

export interface CliOptions extends PackFixtureOptions {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  git?: (args: string[]) => string;
  limits?: typeof READING_LIMITS;
  packs?: readonly Pack[];
}

const USAGE = "Usage: path-bytes [--at <commit> | --report]\n";

const readSkillFile: Read = (file) =>
  fs.readFileSync(
    path.join(import.meta.dirname, "../skills/dispatch", file),
    "utf-8"
  );

const runGit = (args: string[]) =>
  execFileSync("git", args, {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const verbLines = (read: Read, limits = READING_LIMITS) =>
  VERBS.map((verb) => readingLine(verb, measure(read, verb), limits[verb]));

const gate = ({ limits = READING_LIMITS }: CliOptions) => {
  const errors = VERBS.flatMap((verb) =>
    growthErrors(verb, measure(readSkillFile, verb), limits[verb])
  );

  // NOTE: the gate prints the full figures only on growth; a pass prints one line because `npm test` output enters every agent's context.
  const lines = errors.length
    ? verbLines(readSkillFile, limits)
    : [`path-bytes: ${VERBS.length} paths within their limits`];

  return { lines, errors };
};

/** Measures a Git revision with today's model, without gating it. */
const atCommit = (commit: string, { git = runGit }: CliOptions) => {
  const object = git(["rev-parse", "--verify", `${commit}^{commit}`]).trim();

  const read: Read = (file) =>
    git(["show", `${object}:skills/dispatch/${file}`]);

  const lines = VERBS.map((verb) => {
    try {
      return readingLine(verb, measure(read, verb));
    } catch (error) {
      return `${verb}: missing ${errorMessage(error)}`;
    }
  });

  return { lines, errors: [] };
};

const report = async (options: CliOptions) => {
  const rows = await renderPackRows(options, options.packs);

  const lines = [
    fixtureIdentity(),
    "",
    "Per-verb mandatory reading (bytes)",
    ...verbLines(readSkillFile),
    "",
    "Per-verb whole-file reading (informational; distinct files on the normal path, including split execution guides)",
    ...VERBS.map((verb) =>
      wholeFileLine(verb, measureWholeFiles(readSkillFile, verb))
    ),
    "",
    "Actor packs (static fixture; rendered = raw UTF-8 bytes the actor receives; portable = paths and line endings normalized)",
    ...packLines(rows),
  ];

  return { lines, errors: packErrors(rows) };
};

/** Prints the figures of one form; resolves to 0, 1 on growth or a failed render, or 2 on wrong usage or an unknown commit. */
export const cli = async (args: string[], options: CliOptions = {}) => {
  const {
    stdout = (text: string) => process.stdout.write(text),
    stderr = (text: string) => process.stderr.write(text),
  } = options;

  const [form, commit] = args;
  const isAt = args.length === 2 && form === "--at" && commit !== undefined;

  if (args.length > 0 && !isAt && !(args.length === 1 && form === "--report")) {
    stderr(USAGE);

    return 2;
  }

  try {
    const { lines, errors } = isAt
      ? atCommit(commit, options)
      : await (form === undefined ? gate(options) : report(options));

    stdout(`${lines.join("\n")}\n`);
    stderr(errors.map((error) => `${error}\n`).join(""));

    return errors.length ? 1 : 0;
  } catch (error) {
    stderr(`${errorMessage(error)}\n`);

    return isAt ? 2 : 1;
  }
};

if (isEntry(import.meta.url)) {
  process.exitCode = await cli(process.argv.slice(2));
}
