import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";

import { isRecord } from "../../../../skills/dispatch/scripts/lib/json.ts";
import type { JsonObject } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { nodeLinkFs } from "../../../../skills/dispatch/scripts/lib/node-fs-ext.ts";
import type { PlatformId } from "../../../../skills/dispatch/scripts/lib/platform-registry.ts";
import {
  createSessionDb,
  readDb,
  writeDb,
  writeManifestBody,
} from "../../../../skills/dispatch/scripts/lib/session-db.ts";
import {
  canonicalRepositoryRoot,
  readManifest,
} from "../../../../skills/dispatch/scripts/lib/session.ts";
import type {
  DelegateRequest,
  ModeId,
  RunOutcome,
} from "../../../../skills/dispatch/scripts/platforms/types.ts";
import type { CliDeps } from "../../../../skills/dispatch/scripts/toolkit/handler.ts";
import { memoryFs } from "../../../helpers/memory-fs.ts";
import { useMemorySessionDb } from "../../../helpers/session-db.ts";

/** Writes `value` as one JSON line, creating its directory. */
export const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
};

/** Stores one completed diagnostics run that holds `invocations`. */
export const captureRuns = (session: string, invocations: unknown[]) => {
  writeJson(path.join(session, ".state", "diagnostics", "run-1.json"), {
    capture: { state: "completed", start: 0, end: 1 },
    phases: [],
    invocations,
    reviews: [],
  });
};

/** Copies the files a dispatch-rules render reads, and the files its links name, into a test skill root. */
export const copyDispatchRulesSources = (skill: string, skillRoot: string) => {
  const references = path.join(skill, "references");
  fs.mkdirSync(path.join(references, "hosts"), { recursive: true });
  fs.mkdirSync(path.join(references, "templates"), { recursive: true });

  for (const file of [
    "templates/dispatch-rules.md",
    "templates/quality-bar.md",
    "diagnostics.md",
    ...fs
      .readdirSync(path.join(skillRoot, "references", "hosts"))
      .map((name) => `hosts/${name}`),
  ]) {
    fs.copyFileSync(
      path.join(skillRoot, "references", file),
      path.join(references, file)
    );
  }
};

export const useMemoryAtomicWrite = () => {
  // Route artifact updates through the active in-memory filesystem.
  const write = mock.method(
    nodeLinkFs,
    "writeAtomic",
    (file: string, text: string) => {
      fs.writeFileSync(file, text);
    }
  );

  return () => {
    write.mock.restore();
  };
};

/** The names of the lease rows a session holds. */
export const leaseNames = (session: string) =>
  readDb(session, (db) =>
    db
      .prepare("SELECT name FROM leases ORDER BY name")
      .all()
      .map(({ name }) => name)
  );

/** Merges `patch` into the manifest row of `session`. */
export const patchManifest = (session: string, patch: JsonObject) => {
  const manifest = { ...readManifest(session), ...patch };

  writeDb(session, (tx) => {
    writeManifestBody(tx, manifest);
  });
};

export const sessionFixture = (options: { memory?: boolean } = {}) => {
  const root =
    options.memory === true
      ? path.join(os.tmpdir(), `toolkit-${randomUUID()}`)
      : fs.mkdtempSync(path.join(os.tmpdir(), "toolkit-"));

  const restore = options.memory === true ? memoryFs(root) : null;

  const session = path.join(
    root,
    ".scratch",
    "dispatch-skills",
    "20261023T0000Z-test"
  );

  fs.mkdirSync(session, { recursive: true });

  const restoreDb = useMemorySessionDb(root);

  createSessionDb(session, {
    manifest: {
      schemaVersion: 1,
      folderName: path.basename(session),
      sessionId: "test",
      safeSessionId: "test",
      repositoryRoot: canonicalRepositoryRoot(root),
    },
  });
  const lines: string[] = [];
  const sleeps: number[] = [];
  const replies = new Map<string, RunOutcome>();

  const launches: {
    platform: PlatformId;
    request: DelegateRequest;
    mode: ModeId;
  }[] = [];

  const deps: CliDeps = {
    run: async () => {
      await Promise.resolve();
      throw new Error("Unit tests must not spawn processes");
    },
    delegate: async (platform, request, mode) => {
      await Promise.resolve();
      launches.push({ platform, request, mode });
      const outcome = replies.get(`${platform}:${request.model}`);

      if (!outcome) {
        throw new Error(`Unscripted delegate ${platform}:${request.model}`);
      }

      return { outcome, invocations: [] };
    },
    modes: () => ["cli"],
    orchestrator: null,
    liveness: {
      claude: true,
      agy: true,
      codex: true,
      copilot: true,
      opencode: true,
    },
    stdout: (line) => {
      lines.push(line);
    },
    env: {},
    clock: () => 0,
    sleep: async (ms) => {
      await Promise.resolve();
      sleeps.push(ms);
    },
    pid: 42,
    host: "test-host",
    isAlive: () => false,
    skillRoot: path.resolve("skills/dispatch"),
  };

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
