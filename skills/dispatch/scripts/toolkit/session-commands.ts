// Session-scoped commands that read or write several sessions: `session seed-increment` and `session list`.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { UsageError } from "../lib/cli.ts";
import { renameRetrying } from "../lib/node-fs-ext.ts";
import {
  FOLDER_NAME,
  canonicalRepositoryRoot,
  folderName,
  reactivateSession,
  readManifest,
  safePathId,
  safeTitle,
  sessionRootPath,
  withSessionClaim,
  workspaceSessionRoot,
} from "../lib/session.ts";
import type { Manifest } from "../lib/session.ts";
import type { CliDeps } from "./cli.ts";
import { parseDesign } from "./domain/design.ts";
import { stableValue } from "./domain/stable-value.ts";
import {
  appendRecord,
  confirmGate,
  currentSnapshot,
  designApprovalCurrent,
  foldLedger,
  latest,
  levelGate,
  stampRecords,
} from "./ledger.ts";
import { ToolError } from "./output.ts";
import type { RecordInput } from "./records.ts";
import {
  incompatibleIncrements,
  incrementStates,
  resumeStatus,
} from "./status.ts";

const SESSION_ROOT = ".scratch/dispatch-skills";
const CLAIM_WAIT_MS = 5000;

interface SeedOptions {
  repositoryRoot: string;
  designSession: string;
  increment: string;
  host: string;
  now: Date;
  deps: CliDeps;
}

const mismatch = (detail: string) =>
  new ToolError(2, "fault", `session-mismatch: ${detail}`);

/** The first record of each seed kind must equal the design ledger's value; later child records never count. */
const verifySeededSession = (
  dir: string,
  expected: { increment: string; objective: string; seeds: RecordInput[] }
) => {
  const manifest = readManifest(dir);

  if (
    manifest.increment !== expected.increment ||
    manifest.objective !== expected.objective
  ) {
    throw mismatch(`${dir} belongs to another increment or objective`);
  }

  let records;

  try {
    ({ records } = foldLedger(dir));
  } catch (error) {
    throw mismatch(error instanceof Error ? error.message : String(error));
  }

  for (const seed of expected.seeds) {
    const found = records.find((row) => row.kind === seed.kind);

    if (
      found === undefined ||
      stableValue([found.by, found.quote, found.data]) !==
        stableValue([seed.by, seed.quote, seed.data])
    ) {
      throw mismatch(`${dir} holds a different ${seed.kind} record`);
    }
  }
};

const stageSession = (
  root: string,
  manifest: Omit<Manifest, "folderName">,
  title: string,
  now: Date,
  seeds: RecordInput[]
) => {
  const base = folderName(now, title);
  let name = base;

  for (let n = 1; fs.existsSync(path.join(root, name)); n += 1) {
    name = `${base}-${n}`;
  }

  const stage = path.join(root, `.seed-${crypto.randomUUID()}`);

  try {
    fs.mkdirSync(stage, { mode: 0o700 });
    fs.writeFileSync(
      path.join(stage, "manifest.json"),
      `${JSON.stringify({ ...manifest, folderName: name }, null, 2)}\n`
    );
    fs.writeFileSync(
      path.join(stage, "ledger.jsonl"),
      stampRecords(seeds, 1, now.toISOString())
        .map((record) => `${JSON.stringify(record)}\n`)
        .join("")
    );

    const dir = path.join(root, name);
    renameRetrying(stage, dir);

    return dir;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
};

interface SeedSource {
  design: string;
  repositoryRoot: string;
  sessionId: string;
  designPath: string;
  seeds: RecordInput[];
  admit: (increment: string) => void;
}

/** Refuses a design session that lacks a user-confirmed spec, a current design approval, or a valid level; returns what a child session copies. */
const readSeedSource = (designSession: string, repositoryRoot: string) => {
  const design = reactivateSession(path.resolve(designSession), repositoryRoot);
  const designManifest = readManifest(design);
  const fold = foldLedger(design);
  const bind = latest(fold, "bind");
  const level = latest(fold, "level");
  const confirm = latest(fold, "confirm");
  const spec = bind?.data["spec"];
  const designPath = bind?.data["design"];

  if (
    bind === undefined ||
    typeof spec !== "string" ||
    typeof designPath !== "string" ||
    level === undefined ||
    !levelGate(fold).allowed
  ) {
    throw new UsageError(
      "session seed-increment needs a design session with a spec and design bind and a valid level"
    );
  }

  const { hashes, bytes } = currentSnapshot(
    designManifest.repositoryRoot,
    bind
  );

  if (confirm?.by !== "user" || !confirmGate(fold, hashes.spec).allowed) {
    throw new UsageError(
      "session seed-increment needs a user confirmation of the current spec"
    );
  }

  if (!designApprovalCurrent(fold, hashes.spec, hashes.design)) {
    throw new ToolError(
      1,
      "design-approval-pending",
      "the design session holds no current design approval"
    );
  }

  const parsed =
    typeof bytes.design === "string" ? parseDesign(bytes.design) : null;

  const admit = (increment: string) => {
    const row =
      parsed !== null && parsed.ok
        ? parsed.design.increments.find((item) => item.id === increment)
        : undefined;

    if (parsed === null || !parsed.ok || row === undefined) {
      throw new UsageError(`${increment} is not an increment of ${designPath}`);
    }

    const states = incrementStates(
      parsed.design,
      fold,
      designManifest.repositoryRoot
    );

    const notCompleted = row.prerequisites.filter(
      (id) => states.get(id) !== "completed"
    );

    if (notCompleted.length > 0) {
      throw new ToolError(
        1,
        "increment-not-ready",
        `${increment} waits for ${notCompleted.join(", ")}`
      );
    }

    const active = parsed.design.increments
      .map((item) => item.id)
      .filter((id) => ["seeded", "launched"].includes(states.get(id) ?? ""));

    const clashes = incompatibleIncrements(parsed.design, increment, active);

    if (clashes.length > 0) {
      throw new ToolError(
        1,
        "increment-unsafe",
        `${increment} is unsafe beside ${clashes.join(", ")}; rerun status show --resume after they complete or block`
      );
    }
  };

  const seeds: RecordInput[] = [
    {
      kind: "bind",
      key: bind.key,
      by: bind.by,
      data: { spec, design: designPath },
    },
    {
      kind: "level",
      key: level.key,
      by: level.by,
      ...(level.quote !== undefined && { quote: level.quote }),
      data: { level: level.data["level"] ?? null },
    },
    {
      kind: "confirm",
      key: confirm.key,
      by: confirm.by,
      ...(confirm.quote !== undefined && { quote: confirm.quote }),
      data: { spec: confirm.data["spec"] ?? null },
    },
  ];

  return {
    design,
    repositoryRoot: designManifest.repositoryRoot,
    sessionId: designManifest.sessionId,
    designPath,
    seeds,
    admit,
  } satisfies SeedSource;
};

/** Seeds or reuses the session of one increment of a design session, then records `increment:seeded` once. */
export const seedIncrement = async ({
  repositoryRoot,
  designSession,
  increment,
  host,
  now,
  deps,
}: SeedOptions) => {
  const source = readSeedSource(designSession, repositoryRoot);
  const { design, designPath, seeds } = source;

  source.admit(increment);

  const repo = canonicalRepositoryRoot(repositoryRoot);
  const root = workspaceSessionRoot(repositoryRoot);
  const sessionId = `${source.sessionId}-${increment}`;
  const slug = path.posix.basename(designPath).replace(/\.design\.md$/u, "");
  const objective = `Design increment ${increment} of ${designPath}`;

  const located = withSessionClaim(
    root,
    sessionId,
    repo,
    CLAIM_WAIT_MS,
    (existing) => {
      if (existing !== undefined) {
        verifySeededSession(existing, { increment, objective, seeds });

        return { dir: fs.realpathSync(existing), reused: true };
      }

      const title = `${increment}-${slug}`;
      const instant = now.toISOString();

      const dir = stageSession(
        root,
        {
          schemaVersion: 1,
          sessionId,
          safeSessionId: safePathId(sessionId),
          repositoryRoot: repo,
          sessionTitle: safeTitle(title),
          createdAt: instant,
          lastUsedAt: instant,
          location: "workspace",
          host,
          increment,
          objective,
        },
        title,
        now,
        seeds
      );

      return { dir: fs.realpathSync(dir), reused: false };
    }
  );

  // A crash after the rename lands here on the next run, so the record is appended once.
  const sessionDir = `${SESSION_ROOT}/${path.basename(located.dir)}`;

  const recorded = foldLedger(design).records.some(
    (item) =>
      item.kind === "increment" &&
      item.data["phase"] === "seeded" &&
      item.data["sessionDir"] === sessionDir
  );

  if (!recorded) {
    await appendRecord(
      design,
      {
        kind: "increment",
        by: "tool",
        data: { phase: "seeded", increment, sessionDir },
      },
      deps
    );
  }

  return { path: located.dir, reused: located.reused, increment };
};

interface SessionRow {
  folderName: string;
  objective: string | null;
  host?: string;
  lastUsedAt: string | null;
  status: { next: string; reason: string; action?: string } | null;
  unreadable?: true;
  error?: string;
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** One listing row from a session folder; `manifest` is set only when the row can still ask for its resume status. */
const describeSession = (dir: string) => {
  const name = path.basename(dir);
  let manifest: Manifest;

  try {
    manifest = readManifest(dir);
  } catch (error) {
    const row: SessionRow = {
      folderName: name,
      objective: null,
      lastUsedAt: null,
      status: null,
      unreadable: true,
      error: messageOf(error),
    };

    return { row, manifest: undefined };
  }

  const row: SessionRow = {
    folderName: name,
    objective: manifest.objective ?? manifest.sessionTitle,
    ...(manifest.host !== undefined && { host: manifest.host }),
    lastUsedAt: manifest.lastUsedAt,
    status: null,
  };

  try {
    const lastAt = foldLedger(dir).records.at(-1)?.at;

    return {
      row: { ...row, lastUsedAt: lastAt ?? row.lastUsedAt },
      manifest,
    };
  } catch (error) {
    return {
      row: { ...row, unreadable: true as const, error: messageOf(error) },
      manifest: undefined,
    };
  }
};

/** Retained sessions, newest first by last ledger time else manifest time; a bad row is reported, never fatal. */
export const listSessions = async ({
  repositoryRoot,
  limit,
  deps,
}: {
  repositoryRoot: string;
  limit: number;
  deps: CliDeps;
}) => {
  const root = sessionRootPath(repositoryRoot);
  let names: string[];

  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }

  const rows = names
    .filter((name) => FOLDER_NAME.test(name))
    .map((name) => describeSession(path.join(root, name)))
    .toSorted(
      (a, b) =>
        (b.row.lastUsedAt ?? "").localeCompare(a.row.lastUsedAt ?? "") ||
        b.row.folderName.localeCompare(a.row.folderName)
    )
    .slice(0, limit);

  // Rows resolve in parallel; Promise.all keeps the sorted order.
  return await Promise.all(
    rows.map(async ({ row, manifest }): Promise<SessionRow> => {
      if (manifest === undefined) {
        return row;
      }

      try {
        const { value } = await resumeStatus({
          session: path.join(root, row.folderName),
          manifest,
          args: [],
          values: {},
          deps,
        });

        return {
          ...row,
          status: {
            next: value.next,
            reason: value.reason,
            ...("action" in value &&
              value.action !== undefined && { action: value.action }),
          },
        };
      } catch (error) {
        return { ...row, unreadable: true, error: messageOf(error) };
      }
    })
  );
};
