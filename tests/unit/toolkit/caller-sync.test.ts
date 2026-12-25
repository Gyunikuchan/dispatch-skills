import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { isPhase } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { recordOpened, integrationDir } from "../../helpers/ledger-setup.ts";
import { callTool } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";

const BASE = "a".repeat(40);
const SOURCE = "b".repeat(40);
const CALLER = "c".repeat(40);
const ORPHAN = "d".repeat(40);

const out = (stdout = "", exit = 0) => ({ exit, stdout, stderr: "" });

interface Caller {
  /** The caller branch; null for a detached HEAD. */
  branch: string | null;
  head: string;
  /** Whether the recorded base is an ancestor of the caller HEAD. */
  related: boolean;
}

interface Integration {
  /** Whether the integration HEAD already holds the caller HEAD. */
  holds: boolean;
  /** Whether the caller HEAD already holds the integration HEAD. */
  heldByCaller?: boolean;
  version?: { stdout: string; exit: number };
  /** The commits from BASE to the caller HEAD. */
  synced?: string[];
}

const UNHELD: Integration = { holds: false };

// The parent links of the modelled commit graph: SOURCE and a related caller HEAD descend from BASE; an unrelated caller HEAD has no parent.
const graphOf = (caller: Caller, held: Integration) => {
  const parents = new Map([
    [SOURCE, held.holds ? [BASE, caller.head] : [BASE]],
  ]);

  if (caller.related) {
    parents.set(caller.head, held.heldByCaller === true ? [SOURCE] : [BASE]);
  }

  return parents;
};

// Whether `ancestor` is reachable from `descendant` along the parent links; a commit is its own ancestor.
const reaches = (
  parents: ReadonlyMap<string, readonly string[]>,
  ancestor: string,
  descendant: string
) => {
  const seen = new Set<string>();
  const queue = [descendant];

  for (let commit = queue.pop(); commit !== undefined; commit = queue.pop()) {
    if (commit === ancestor) {
      return true;
    }

    if (!seen.has(commit)) {
      seen.add(commit);
      queue.push(...(parents.get(commit) ?? []));
    }
  }

  return false;
};

// Answers `git merge-base --is-ancestor <ancestor> <descendant>` from the parent links, or undefined for any other call.
const ancestryOf = (
  parents: ReadonlyMap<string, readonly string[]>,
  [command, ...args]: readonly string[]
) =>
  command === "merge-base" && args[0] === "--is-ancestor"
    ? out("", reaches(parents, args[1] ?? "", args[2] ?? "") ? 0 : 1)
    : undefined;

// An opened integration at BASE whose worktree is at SOURCE, delivering into branch main of the fixture root.
const opened = async () => {
  const f = sessionFixture({ memory: true });
  const integration = integrationDir(f.session);

  fs.mkdirSync(integration, { recursive: true });
  await recordOpened(f, BASE);

  // Scripts only the Git reads that precede a sync merge; any other call fails the test.
  const script = (caller: Caller, held = UNHELD) => {
    const parents = graphOf(caller, held);

    f.deps.run = async (argv, options) => {
      const [, command, ...args] = argv;
      const where = path.resolve(options.cwd ?? "");
      const ancestry = ancestryOf(parents, argv.slice(1));

      if (where === path.resolve(f.root)) {
        if (
          command === "rev-parse" &&
          args.join(" ") === "HEAD --abbrev-ref=loose HEAD"
        ) {
          return out(`${caller.head}\n${caller.branch ?? "HEAD"}\n`);
        }

        if (ancestry) {
          return ancestry;
        }
      }

      if (where === path.resolve(integration)) {
        if (command === "rev-parse" && args.join(" ") === "HEAD") {
          return out(`${SOURCE}\n`);
        }

        if (ancestry) {
          return ancestry;
        }

        if (command === "--version" && held.version) {
          return out(held.version.stdout, held.version.exit);
        }

        if (
          held.synced &&
          argv.slice(1).join(" ") ===
            `rev-list --reverse ${BASE}..${caller.head}`
        ) {
          return out(`${held.synced.join("\n")}\n`);
        }

        // A dirty integration ends the sync before its first record.
        if (command === "status") {
          return out(" M dirty.txt\n");
        }
      }

      throw new Error(`Unscripted Git argv: ${JSON.stringify(argv)}`);
    };
  };

  const deliver = async () =>
    await callTool(f, ["worktree", "deliver", "--message", "deliver work"]);

  const phases = () =>
    foldLedger(f.session).records.map(({ data }) =>
      "phase" in data ? data.phase : undefined
    );

  return { f, script, deliver, phases };
};

test("deliver refuses caller-moved without a write when the caller is on another branch, detached or unrelated", async () => {
  const cases = [
    {
      mode: "other-branch",
      caller: { branch: "other", head: CALLER, related: true },
      tail: "; ask the user to run git switch main, then rerun worktree deliver",
    },
    {
      mode: "detached",
      caller: { branch: null, head: CALLER, related: true },
      tail: "; ask the user to run git switch main, then rerun worktree deliver",
    },
    {
      mode: "unrelated",
      caller: { branch: "main", head: ORPHAN, related: false },
      tail: "; ask the user how to continue",
    },
  ] as const;

  for (const write of [false, true]) {
    for (const { mode, caller, tail } of cases) {
      const label = `${mode}${write ? " with an unlanded write" : ""}`;
      const s = await opened();

      if (write) {
        await appendRecords(
          s.f.session,
          {
            kind: "integrate",
            by: "tool",
            data: {
              phase: "deliver-started",
              dest: { path: s.f.root, branch: "main" },
              from: BASE,
              source: SOURCE,
            },
          },
          s.f.deps
        );
      }

      const before = s.phases();

      s.script(caller);

      const refused = await s.deliver();

      assert.equal(refused.exit, 4, label);
      assert.equal(refused.output.reason, "caller-moved", label);
      assert.ok(refused.output.summary.endsWith(tail), refused.output.summary);
      assert.deepEqual(s.phases(), before, label);
    }
  }
});

test("deliver records the caller HEAD without a merge or a version probe when integration already holds it", async () => {
  const s = await opened();

  s.script({ branch: "main", head: CALLER, related: true }, { holds: true });

  const refused = await s.deliver();

  assert.equal(refused.exit, 4);
  assert.equal(refused.output.reason, "checks-required");
  assert.deepEqual(
    foldLedger(s.f.session)
      .records.filter((row) => !isPhase(row, "integrate", "opened"))
      .map((row) => row.data),
    [
      {
        phase: "synced",
        from: BASE,
        to: CALLER,
        head: SOURCE,
        merge: SOURCE,
      },
    ]
  );
});

test("a sync lists the commits that a hook changed in a delivery, without one that the user took back", async () => {
  const s = await opened();
  const undone = "e".repeat(40);
  const kept = "f".repeat(40);

  for (const commit of [undone, kept]) {
    await appendRecords(
      s.f.session,
      {
        kind: "integrate",
        by: "tool",
        data: { phase: "commit-differs", commits: [commit] },
      },
      s.f.deps
    );
  }

  s.script(
    { branch: "main", head: CALLER, related: true },
    { holds: true, synced: [kept, CALLER] }
  );

  const refused = await s.deliver();
  const row = foldLedger(s.f.session).records.at(-1);

  assert.equal(refused.output.reason, "checks-required");
  assert.ok(row && isPhase(row, "integrate", "synced"));
  assert.deepEqual(row.data.own, [kept]);
});

test("deliver goes on to the sync checks when only the caller holds the integration HEAD", async () => {
  const s = await opened();

  s.script(
    { branch: "main", head: CALLER, related: true },
    {
      holds: false,
      heldByCaller: true,
      version: { stdout: "git version 2.38.0", exit: 0 },
    }
  );

  const refused = await s.deliver();

  assert.equal(refused.exit, 4);
  assert.equal(refused.output.reason, "integration-dirty");
  assert.deepEqual(s.phases(), ["opened"]);
});

test("deliver refuses a Git older than 2.38 or without a version number before any sync record and accepts 2.38 and a platform suffix", async () => {
  const cases = [
    ["git version 2.37.9", 0, "recovery-blocked"],
    ["git version unknown", 0, "recovery-blocked"],
    ["", 1, "fault"],
    // The version gate passes; the dirty integration is the next refusal.
    ["git version 2.38.0", 0, "integration-dirty"],
    ["git version 2.55.0.windows.4", 0, "integration-dirty"],
  ] as const;

  for (const [stdout, exit, reason] of cases) {
    const s = await opened();

    s.script(
      { branch: "main", head: CALLER, related: true },
      { holds: false, version: { stdout, exit } }
    );

    const refused = await s.deliver();

    assert.equal(refused.output.reason, reason, stdout);
    assert.equal(refused.exit, reason === "fault" ? 2 : 4, stdout);

    if (reason === "recovery-blocked") {
      assert.match(refused.output.summary, /Git 2\.38 or later/u, stdout);
    }

    assert.deepEqual(s.phases(), ["opened"], stdout);
  }
});
