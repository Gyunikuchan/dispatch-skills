import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { JsonObject } from "../../skills/dispatch/scripts/lib/json.ts";
import { createSessionDb } from "../../skills/dispatch/scripts/lib/session-db.ts";
import type { SeedRow } from "../../skills/dispatch/scripts/lib/session-db.ts";
import { SESSION_ROOT } from "../../skills/dispatch/scripts/lib/session-paths.ts";
import { canonicalRepositoryRoot } from "../../skills/dispatch/scripts/lib/session.ts";
import type { RunOutcome } from "../../skills/dispatch/scripts/platforms/types.ts";
import type { Caller } from "./call-context.ts";
import { stubDeps } from "./cli-deps.ts";
import { writeFile } from "./files.ts";
import { memoryFs } from "./memory-fs.ts";
import { onRelease } from "./release.ts";
import { okReply, scriptDelegate } from "./reporting-delegate.ts";
import type { Launch } from "./reporting-delegate.ts";
import { readReply } from "./session-call.ts";
import { useMemorySessionDb } from "./session-db.ts";

export const SESSION_FOLDER = "20261023T0000Z-test";

/** A manifest that the session readers accept for the folder `folderName` of the repository `root`; `fields` replace or add its fields. */
export const sessionManifest = (
  root: string,
  folderName = SESSION_FOLDER,
  { sessionId = "test", ...fields }: { sessionId?: string } & JsonObject = {}
) => ({
  schemaVersion: 1,
  folderName,
  sessionId,
  safeSessionId: sessionId,
  repositoryRoot: canonicalRepositoryRoot(root),
  ...fields,
});

export const createSession = (
  root: string,
  folderName = SESSION_FOLDER,
  fields: Parameters<typeof sessionManifest>[2] = {},
  records: readonly SeedRow[] = []
) => {
  const session = path.join(root, SESSION_ROOT, folderName);

  fs.mkdirSync(session, { recursive: true });
  createSessionDb(session, {
    manifest: sessionManifest(root, folderName, fields),
    records,
  });

  return session;
};

/** One bound-to-nothing session of a throwaway repository with scripted ports, released when the test ends; `memory` keeps the repository off the disk, under a shallow root so ancestor probes stay cheap; `prefix` starts its folder name. */
export const sessionFixture = ({
  memory = false,
  prefix = "toolkit-",
} = {}) => {
  const root = memory
    ? path.join(path.parse(os.tmpdir()).root, `${prefix}${randomUUID()}`)
    : fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  onRelease(
    memory
      ? memoryFs(root)
      : () => {
          fs.rmSync(root, { recursive: true, force: true });
        }
  );
  onRelease(useMemorySessionDb(root));

  const session = createSession(root);
  const lines: string[] = [];
  const sleeps: number[] = [];
  const replies = new Map<string, RunOutcome>();

  const launches: Launch[] = [];

  const deps = stubDeps({
    stdout: (line) => {
      lines.push(line);
    },
    sleep: async (ms) => {
      await Promise.resolve();
      sleeps.push(ms);
    },
  });

  scriptDelegate({ deps, launches }, (platform, request) => {
    const outcome = replies.get(`${platform}:${request.model}`);

    if (!outcome) {
      throw new Error(`Unscripted delegate ${platform}:${request.model}`);
    }

    return outcome;
  });

  const caller: Caller = { host: null };

  const artifact = (name: string, source: string) => {
    const file = path.join(root, name);
    writeFile(file, source);

    return file;
  };

  const script = (platform: string, model: string, text: string | RunOutcome) =>
    replies.set(
      `${platform}:${model}`,
      typeof text === "string" ? okReply(text) : text
    );

  return {
    root,
    session,
    lines,
    sleeps,
    deps,
    caller,
    artifact,
    script,
    launches,
    /** The one reply printed since the test last emptied `lines`; `callTool` reads its own. */
    output: () => readReply(lines).output,
  };
};
