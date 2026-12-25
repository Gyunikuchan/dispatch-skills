import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";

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
import { REPORT_REQUEST } from "../../../../skills/dispatch/scripts/toolkit/prompts.ts";
import { observerField } from "../../../helpers/call-context.ts";
import type { Caller } from "../../../helpers/call-context.ts";
import { copySkill, minimalConfig } from "../../../helpers/skill-copy.ts";

export { writeJson } from "../../../helpers/files.ts";

/** Records a quota failure of `key` now, so its next launch is skipped for cooldown. */
export const coolQuota = (
  f: { session: string; deps: Pick<CliDeps, "clock"> },
  key: QuotaKey
) => {
  cliHealth(quotaStore(f.session)).quotaFailed(key, f.deps.clock());
};

/** The first voice of `platform` in a roster. */
export const slot = (
  platform: string,
  model: string | string[] = "good",
  reserve = false,
  native = false
) => ({
  slot: `${platform}[0]`,
  platform,
  index: 0,
  model,
  reserve,
  native,
});

/** The review group of a fan-out call: round 1 of `code`, unpinned, with no session to resume. */
export const reviewLaunch = (
  f: { session: string },
  extra: Partial<ReviewLaunch> = {}
): ReviewLaunch => ({
  round: { review: "code", round: 1 },
  wholeTarget: true,
  spillDir: path.join(f.session, "spill"),
  reportRequest: REPORT_REQUEST,
  pinned: false,
  ...extra,
});

export type FixtureFanOut = Omit<FanOutInput, "cwd" | "sessionRoot"> &
  Partial<Pick<FanOutInput, "cwd" | "sessionRoot">>;

type FanOutArgs = [
  input: FixtureFanOut,
  f: { session: string; deps: CliDeps; caller: Caller },
];

/** Runs a fan-out in the fixture's session, from its repository root unless the input names another directory. */
export const fanOutIn = async (...[input, f]: FanOutArgs) =>
  await fanOut(
    {
      cwd: readManifest(f.session).repositoryRoot,
      sessionRoot: f.session,
      ...input,
    },
    {
      deps: f.deps,
      host: f.caller.host,
      ...observerField(f.caller.observer),
    }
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

/** Makes each rename onto `target` fail with `code`. */
export const failRename = (t: TestContext, target: string, code?: "EACCES") => {
  const rename = fs.renameSync;

  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === target) {
      throw Object.assign(
        new Error("rename failure"),
        code !== undefined && { code }
      );
    }

    rename(from, to);
  });
  // NOTE: Windows retries EACCES renames with real ~5 s of waits; skip the waits, keep the retries.
  t.mock.method(Atomics, "wait", () => "timed-out");
};

/** Stores one completed diagnostics run that holds `invocations`. */
export const captureRuns = (session: string, invocations: unknown[]) => {
  writeCapture(
    session,
    "run-1.json",
    captureBody("delegate-run", { start: 0, end: 1, invocations })
  );
};

export const leaseNames = (session: string) =>
  readDb(session, (db) =>
    db
      .prepare("SELECT name FROM leases ORDER BY name")
      .all()
      .map(({ name }) => name)
  );

export const patchManifest = (session: string, patch: JsonObject) => {
  const manifest = { ...readManifest(session), ...patch };

  writeDb(session, (tx) => {
    writeManifestBody(tx, manifest);
  });
};

const SHIPPED_SKILL = path.resolve("skills/dispatch");

/** Writes the config of the fixture's skill, which becomes a copy of the shipped one: a minimal valid `reasoning` table and the given `phases`. */
export const writePhasesConfig = (
  f: { root: string; deps: Pick<CliDeps, "skillRoot"> },
  phases: Phases
) => {
  if (f.deps.skillRoot === SHIPPED_SKILL) {
    f.deps.skillRoot = copySkill(path.join(f.root, "skill"));
  }

  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.local.jsonc"),
    JSON.stringify({ ...minimalConfig(), phases })
  );
};

/** Zero `plan-review` targets at `low`: a `low` fixture session then needs no plan approval. */
export const skipLowApproval = (f: Parameters<typeof writePhasesConfig>[0]) => {
  writePhasesConfig(f, {
    "plan-review": { targets: { low: 0 }, rounds: { low: 1 } },
  });
};
