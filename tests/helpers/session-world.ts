import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isRecord } from "../../skills/dispatch/scripts/lib/json.ts";
import type { JsonObject } from "../../skills/dispatch/scripts/lib/json.ts";
import type { PlatformId } from "../../skills/dispatch/scripts/lib/platform-registry.ts";
import { createSessionDb } from "../../skills/dispatch/scripts/lib/session-db.ts";
import type { SeedRow } from "../../skills/dispatch/scripts/lib/session-db.ts";
import { canonicalRepositoryRoot } from "../../skills/dispatch/scripts/lib/session.ts";
import type {
  ModeId,
  RunOutcome,
} from "../../skills/dispatch/scripts/platforms/types.ts";
import type { SlotRequest } from "../../skills/dispatch/scripts/toolkit/handler.ts";
import { stubDeps } from "./cli-deps.ts";
import { memoryFs } from "./memory-fs.ts";
import { useMemorySessionDb } from "./session-db.ts";

/** The folder name of the session that `createSession` opens by default. */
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

/** Creates a session folder of the repository `root` and its database, which holds the manifest and `records`; returns the folder. */
export const createSession = (
  root: string,
  folderName = SESSION_FOLDER,
  fields: Parameters<typeof sessionManifest>[2] = {},
  records: readonly SeedRow[] = []
) => {
  const session = path.join(root, ".scratch", "dispatch-skills", folderName);

  fs.mkdirSync(session, { recursive: true });
  createSessionDb(session, {
    manifest: sessionManifest(root, folderName, fields),
    records,
  });

  return session;
};

/** One bound-to-nothing session of a throwaway repository with scripted ports; `memory` keeps the repository off the disk, under a shallow root so ancestor probes stay cheap; `prefix` starts its folder name. */
export const sessionFixture = ({
  memory = false,
  prefix = "toolkit-",
} = {}) => {
  const root = memory
    ? path.join(path.parse(os.tmpdir()).root, `${prefix}${randomUUID()}`)
    : fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  const restore = memory ? memoryFs(root) : null;

  const restoreDb = useMemorySessionDb(root);
  const session = createSession(root);
  const lines: string[] = [];
  const sleeps: number[] = [];
  const replies = new Map<string, RunOutcome>();

  const launches: {
    platform: PlatformId;
    request: SlotRequest;
    mode: ModeId;
  }[] = [];

  const deps = stubDeps({
    delegate: async (platform, request, mode) => {
      await Promise.resolve();
      launches.push({ platform, request, mode });
      const outcome = replies.get(`${platform}:${request.model}`);

      if (!outcome) {
        throw new Error(`Unscripted delegate ${platform}:${request.model}`);
      }

      return { outcome, invocations: [] };
    },
    stdout: (line) => {
      lines.push(line);
    },
    sleep: async (ms) => {
      await Promise.resolve();
      sleeps.push(ms);
    },
    // A test that needs a gate skip writes `config.local.jsonc` here; the developer's own config never reaches the gates.
    configRoot: root,
  });

  const artifact = (name: string, source: string) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, source);

    return file;
  };

  const script = (platform: string, model: string, text: string | RunOutcome) =>
    replies.set(
      `${platform}:${model}`,
      typeof text === "string" ? { status: "ok", text, sessionId: null } : text
    );

  return {
    root,
    session,
    lines,
    sleeps,
    deps,
    artifact,
    script,
    launches,
    output: () => {
      const [line] = lines;

      if (lines.length !== 1 || line === undefined) {
        throw new Error("Expected one output line");
      }

      const output: unknown = JSON.parse(line);

      if (!isRecord(output)) {
        throw new Error("Expected a toolkit response");
      }

      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      const { ok, summary, path, reason, hint } = output;

      if (
        typeof ok !== "boolean" ||
        typeof summary !== "string" ||
        (path !== null && typeof path !== "string") ||
        (reason !== undefined && typeof reason !== "string") ||
        (hint !== undefined && typeof hint !== "string")
      ) {
        throw new Error("Invalid toolkit response");
      }

      return {
        ...output,
        ok,
        summary,
        path,
        ...(reason !== undefined && { reason }),
        ...(hint !== undefined && { hint }),
      };
    },
    cleanup: () => {
      restoreDb();

      if (restore) {
        restore();
      } else {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  };
};
