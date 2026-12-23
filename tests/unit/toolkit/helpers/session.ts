import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Phases } from "../../../../skills/dispatch/scripts/lib/config-types.ts";
import { isRecord } from "../../../../skills/dispatch/scripts/lib/json.ts";
import type { JsonObject } from "../../../../skills/dispatch/scripts/lib/json.ts";
import type { PlatformId } from "../../../../skills/dispatch/scripts/lib/platform-registry.ts";
import type { QuotaKey } from "../../../../skills/dispatch/scripts/lib/quota-record.ts";
import { quotaStore } from "../../../../skills/dispatch/scripts/lib/quota-store.ts";
import {
  createSessionDb,
  listDocs,
  putDoc,
  readDb,
  writeDb,
  writeManifestBody,
} from "../../../../skills/dispatch/scripts/lib/session-db.ts";
import {
  canonicalRepositoryRoot,
  readManifest,
} from "../../../../skills/dispatch/scripts/lib/session.ts";
import type {
  ModeId,
  RunOutcome,
} from "../../../../skills/dispatch/scripts/platforms/types.ts";
import { cliHealth } from "../../../../skills/dispatch/scripts/toolkit/cli-health.ts";
import { fanOut } from "../../../../skills/dispatch/scripts/toolkit/fanout.ts";
import type {
  FanOutInput,
  ReviewLaunch,
} from "../../../../skills/dispatch/scripts/toolkit/fanout/store.ts";
import type {
  CliDeps,
  SlotRequest,
} from "../../../../skills/dispatch/scripts/toolkit/handler.ts";
import { memoryFs } from "../../../helpers/memory-fs.ts";
import { useMemorySessionDb } from "../../../helpers/session-db.ts";

/** Writes `value` as one JSON line, creating its directory. */
export const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
};

/** Records a quota failure of `key` now, so its next launch is skipped for cooldown. */
export const coolQuota = (
  f: { session: string; deps: Pick<CliDeps, "clock"> },
  key: QuotaKey
) => {
  cliHealth(
    quotaStore(f.session, readManifest(f.session).repositoryRoot)
  ).quotaFailed(key, f.deps.clock());
};

/** The review group of a fan-out call: round 1 of `code`, unpinned, with no session to resume. */
export const reviewLaunch = (
  f: { session: string },
  extra: Partial<ReviewLaunch> = {}
): ReviewLaunch => ({
  round: { review: "code", round: 1 },
  wholeTarget: true,
  spillDir: path.join(f.session, "spill"),
  pinned: false,
  ...extra,
});

export type FixtureFanOut = Omit<FanOutInput, "cwd" | "sessionRoot"> &
  Partial<Pick<FanOutInput, "cwd" | "sessionRoot">>;

type FanOutArgs = [input: FixtureFanOut, f: { session: string; deps: CliDeps }];

/** Runs a fan-out in the fixture's session, from its repository root unless the input names another directory. */
export const fanOutIn = async (...[input, f]: FanOutArgs) =>
  await fanOut(
    {
      cwd: readManifest(f.session).repositoryRoot,
      sessionRoot: f.session,
      ...input,
    },
    f.deps
  );

export const fanOutcomes = async (...args: FanOutArgs) => {
  const { outcomes } = await fanOutIn(...args);

  return outcomes;
};

const CAPTURE_PREFIX = ".state/diagnostics/";

/** Stores one capture row named like its former file (`<ref>.json` or `<ref>.json.failure.json`). */
export const writeCapture = (session: string, name: string, body: unknown) => {
  writeDb(session, (tx) => {
    putDoc(tx, "diagnostics", `${CAPTURE_PREFIX}${name}`, body);
  });
};

/** The stored body of one toolkit call `tool-action[-kind]`; without `end` the call was killed. */
export const captureBody = <T>(
  call: string,
  { start, end, ...fields }: { start: number; end?: number | undefined } & T
) => {
  const [tool, action, kind] = call.split("-");

  return {
    tool,
    action,
    ...(kind !== undefined && { kind }),
    start,
    ...(end !== undefined && { result: { end, outcome: "ok" } }),
    invocations: [],
    ...fields,
  };
};

/** The capture rows of `session` as file-style names and bodies, in name order. */
export const listCaptures = (session: string) =>
  readDb(session, (db) => listDocs(db, "diagnostics", CAPTURE_PREFIX)).map(
    ({ key, body }) => ({ name: key.slice(CAPTURE_PREFIX.length), body })
  );

/** Removes every capture row of `session`. */
export const clearCaptures = (session: string) => {
  writeDb(session, (tx) => {
    tx.prepare(
      "DELETE FROM docs WHERE store = 'diagnostics' AND substr(key, 1, length(?)) = ?"
    ).run(CAPTURE_PREFIX, CAPTURE_PREFIX);
  });
};

/** Drops the `docs` table, so every later capture, cache or quota read and write of `session` fails while the manifest and ledger stay readable. */
export const dropDocs = (session: string) => {
  writeDb(session, (tx) => {
    tx.exec("DROP TABLE docs");
  });
};

/** Makes every capture write fail, though not the storage-failure marker write; the returned function restores capture writes. */
export const failCaptureWrites = (session: string) => {
  writeDb(session, (tx) => {
    tx.exec(
      "CREATE TRIGGER fail_capture_writes BEFORE INSERT ON docs WHEN NEW.store = 'diagnostics' AND NEW.key NOT LIKE '%.failure.json' BEGIN SELECT RAISE(ABORT, 'storage failure'); END"
    );
  });

  return () => {
    writeDb(session, (tx) => {
      tx.exec("DROP TRIGGER fail_capture_writes");
    });
  };
};

/** Stores one completed diagnostics run that holds `invocations`. */
export const captureRuns = (session: string, invocations: unknown[]) => {
  writeCapture(
    session,
    "run-1.json",
    captureBody("delegate-run", { start: 0, end: 1, invocations })
  );
};

/** Copies the files a dispatch-rules render reads, and the files its links name, into a test skill root. */
export const copyDispatchRulesSources = (skill: string, skillRoot: string) => {
  const references = path.join(skill, "references");
  fs.copyFileSync(
    path.join(skillRoot, "SKILL.md"),
    path.join(skill, "SKILL.md")
  );
  fs.mkdirSync(path.join(references, "hosts"), { recursive: true });
  fs.mkdirSync(path.join(references, "templates"), { recursive: true });

  for (const file of [
    "templates/dispatch-rules.md",
    "templates/quality-bar.md",
    "quality-bar.md",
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

/** Writes the fixture's `config.local.jsonc`, which the gates read as `configRoot`: a minimal valid `reasoning` table and the given `phases`. */
export const writePhasesConfig = (f: { root: string }, phases: Phases) => {
  fs.writeFileSync(
    path.join(f.root, "config.local.jsonc"),
    JSON.stringify({
      reasoning: { claude: { targets: [{ low: { model: "fake" } }] } },
      phases,
    })
  );
};

/** Zero `plan-review` targets at `low`: a `low` fixture session then needs no plan approval. */
export const skipLowApproval = (f: { root: string }) => {
  writePhasesConfig(f, {
    "plan-review": { targets: { low: 0 }, rounds: { low: 1 } },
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
    request: SlotRequest;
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
    // A test that needs a gate skip writes `config.local.jsonc` here; the developer's own config never reaches the gates.
    configRoot: root,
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
