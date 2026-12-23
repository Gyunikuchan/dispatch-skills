import fs from "node:fs";
import path from "node:path";

import type { Phases } from "../../../../skills/dispatch/scripts/lib/config-types.ts";
import type { JsonObject } from "../../../../skills/dispatch/scripts/lib/json.ts";
import type { QuotaKey } from "../../../../skills/dispatch/scripts/lib/quota-record.ts";
import { quotaStore } from "../../../../skills/dispatch/scripts/lib/quota-store.ts";
import {
  listDocs,
  putDoc,
  readDb,
  writeDb,
  writeManifestBody,
} from "../../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../../skills/dispatch/scripts/lib/session.ts";
import { cliHealth } from "../../../../skills/dispatch/scripts/toolkit/cli-health.ts";
import { fanOut } from "../../../../skills/dispatch/scripts/toolkit/fanout.ts";
import type {
  FanOutInput,
  ReviewLaunch,
} from "../../../../skills/dispatch/scripts/toolkit/fanout/store.ts";
import type { CliDeps } from "../../../../skills/dispatch/scripts/toolkit/handler.ts";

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
