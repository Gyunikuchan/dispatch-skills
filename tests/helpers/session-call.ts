// The one place that knows how a toolkit call starts and what it prints: argv defaults, the reply envelope and the value that it prints or names.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import type { JsonValue } from "../../skills/dispatch/scripts/lib/json.ts";
import {
  readManifest,
  recordHost,
} from "../../skills/dispatch/scripts/lib/session.ts";
import {
  toPlatform,
  runsOnHost,
} from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import type { CliDeps } from "../../skills/dispatch/scripts/toolkit/handler.ts";
import { SUMMARY_MAX_BYTES } from "../../skills/dispatch/scripts/toolkit/output.ts";
import type { Caller } from "./call-context.ts";
import { defaultTestHost } from "./default-host.ts";
import { flag, narrow, optional, text, withFields } from "./guards.ts";
import type { Check } from "./guards.ts";
import { mainWith } from "./main-with.ts";
import type { StubDeps } from "./main-with.ts";

export interface CallScope {
  session: string;
  deps: CliDeps;
  caller?: Caller;
}

// SECTION: The reply

/** The line is parsed JSON, so any field of it is one. */
const json: Check<JsonValue> = (_value): _value is JsonValue => true;

const envelope = withFields({
  ok: flag,
  value: optional(json),
  summary: optional(text),
  path: optional(text),
  reason: optional(text),
  step: optional(text),
  help: optional(text),
  hint: optional(text),
  record: optional(
    withFields({
      kind: text,
      by: text,
      quote: optional(text),
      key: text,
      data: json,
    })
  ),
});

/** A line that carries no `summary` or `path` reads them as empty and null. */
export const readOutput = (line: string) => {
  const output = narrow(parseJson(line), envelope);

  return {
    ...output,
    summary: output.summary ?? "",
    path: output.path ?? null,
  };
};

/** The one line in `lines`: a call that prints more, or leaves its line open, breaks its reader. */
export const onlyLine = (lines: readonly string[]) => {
  const [line] = lines;

  return lines.length === 1 && line?.endsWith("\n") === true
    ? line
    : assert.fail(`expected one output line: ${JSON.stringify(lines)}`);
};

/** The JSON value behind the `path` of a reply; a session command names its session folder there instead, which holds none. */
const valueAt = (file: string | null) =>
  file === null || file === "" || fs.statSync(file).isDirectory()
    ? null
    : parseJson(fs.readFileSync(file, "utf-8"));

const valueOf = ({
  ok,
  value,
  path,
  reason,
  summary,
}: ReturnType<typeof readOutput>): JsonValue => {
  if (value !== undefined) {
    return value;
  }

  // A refusal with no result carries its facts in the line itself.
  return !ok && path === null ? { reason, message: summary } : valueAt(path);
};

export const resultFiles = (session: string) => {
  const directory = path.join(session, ".state", "results");

  return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
};

export const readReply = (lines: readonly string[]) => {
  const output = readOutput(onlyLine(lines));

  return { output, value: valueOf(output) };
};

export const printed = async (
  deps: StubDeps,
  start: (deps: StubDeps) => Promise<number>
) => {
  const lines: string[] = [];

  const exit = await start({
    ...deps,
    stdout: (line) => {
      lines.push(line);
    },
  });

  return { exit, lines };
};

// SECTION: The call

const recordedHost = (session: string) => {
  try {
    return readManifest(session).host ?? null;
  } catch {
    return null;
  }
};

/** `args` with the host of the fixture, its session or the config where the action always needs `--host` and the test names none. */
export const withHost = (
  { session, deps, caller }: CallScope,
  args: readonly string[]
) =>
  args.includes("--host") || !runsOnHost(`${args[0]} ${args[1]}`, {})
    ? [...args]
    : [
        ...args,
        "--host",
        caller?.host ??
          recordedHost(session) ??
          defaultTestHost(deps.skillRoot),
      ];

export const boundedReply = (lines: readonly string[]) => {
  const reply = readReply(lines);

  assert.ok(Buffer.byteLength(reply.output.summary ?? "") <= SUMMARY_MAX_BYTES);

  return reply;
};

export type CallPorts = Partial<StubDeps>;

/** Runs exactly `args` as the command line does, for a test of a call that names no session. */
export const callBare = async (deps: StubDeps, args: readonly string[]) => {
  const { exit, lines } = await printed(
    deps,
    async (sinkDeps) => await mainWith([...args], sinkDeps)
  );

  return { exit, ...boundedReply(lines) };
};

/** Records the host that `args` name, as `session reactivate` does before a run on that platform. */
const declareHost = (f: CallScope, args: readonly string[]) => {
  const raw = args[args.indexOf("--host") + 1];

  if (!args.includes("--host") || raw === undefined) {
    return;
  }

  const host = toPlatform(raw);

  // The call reports an unknown name itself.
  if (host === undefined) {
    return;
  }

  try {
    recordHost(f.session, host);
  } catch {
    // The call reports the fault itself.
  }
};

/** A missing `--host` stays missing: see `withHost`. */
export const callTool = async (
  f: CallScope,
  args: readonly string[],
  ports: CallPorts = {}
) => {
  declareHost(f, args);

  const observer = f.caller?.observer;

  return await callBare(
    { ...(observer && { observer }), ...f.deps, ...ports },
    args.includes("--session") ? args : [...args, "--session", f.session]
  );
};

export type ToolReply = Awaited<ReturnType<typeof callTool>>;

export const expectCall = async (
  f: CallScope,
  exit: number,
  args: readonly string[],
  ports?: CallPorts
) => {
  const reply = await callTool(f, args, ports);

  assert.equal(
    reply.exit,
    exit,
    `${args.join(" ")}: ${JSON.stringify(reply.output)}`
  );

  return reply;
};

/** A hook that stops the run at the `nth` pass of `point`, as a killed process would. */
export const crashAt = (point: string, nth = 1) => {
  let seen = 0;

  return (at: string) => {
    if (at === point) {
      seen += 1;

      if (seen === nth) {
        throw new Error("simulated crash");
      }
    }
  };
};
