import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { isPhase } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { sessionFixture } from "./helpers/session.ts";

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
  const integration = path.join(f.session, ".state/worktrees/integration");

  fs.mkdirSync(integration, { recursive: true });
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      data: {
        phase: "opened",
        path: ".state/worktrees/integration",
        branch: "dispatch/test/integration",
        base: BASE,
        dest: { path: f.root, branch: "main" },
      },
    },
    f.deps
  );

  const calls: string[][] = [];

  // Scripts only the Git reads that precede a sync merge; any other call fails the test.
  const script = (caller: Caller, held = UNHELD) => {
    const parents = graphOf(caller, held);

    // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
    f.deps.run = async (argv, options) => {
      calls.push(argv);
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

        // A dirty integration ends the sync before its first record.
        if (command === "diff") {
          return out("dirty.txt\0");
        }

        if (command === "ls-files") {
          return out();
        }
      }

      throw new Error(`Unscripted Git argv: ${JSON.stringify(argv)}`);
    };
  };

  const deliver = async () => {
    f.lines.length = 0;

    const exit = await main(
      [
        "worktree",
        "deliver",
        "--message",
        "deliver work",
        "--session",
        f.session,
      ],
      f.deps
    );

    return { exit, output: f.output() };
  };

  const phases = () =>
    foldLedger(f.session).records.map(({ data }) =>
      "phase" in data ? data.phase : undefined
    );

  return { f, calls, script, deliver, phases };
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
      // oxlint-disable-next-line eslint/no-await-in-loop -- each case builds its own session
      const s = await opened();

      try {
        if (write) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- the write precedes the observed call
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

        // oxlint-disable-next-line eslint/no-await-in-loop -- each case observes one output line
        const refused = await s.deliver();

        assert.equal(refused.exit, 4, label);
        assert.equal(refused.output.reason, "caller-moved", label);
        assert.ok(
          refused.output.summary.endsWith(tail),
          refused.output.summary
        );
        assert.deepEqual(s.phases(), before, label);
        assert.deepEqual(
          new Set(s.calls.map((argv) => argv[1])),
          new Set(caller.related ? ["rev-parse"] : ["rev-parse", "merge-base"]),
          label
        );
      } finally {
        s.f.cleanup();
      }
    }
  }
});

test("deliver records the caller HEAD without a merge or a version probe when integration already holds it", async () => {
  const s = await opened();

  try {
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
    assert.deepEqual(
      new Set(s.calls.map((argv) => argv[1])),
      new Set(["rev-parse", "merge-base"])
    );
  } finally {
    s.f.cleanup();
  }
});

test("deliver goes on to the sync checks when only the caller holds the integration HEAD", async () => {
  const s = await opened();

  try {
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
  } finally {
    s.f.cleanup();
  }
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
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case builds its own session
    const s = await opened();

    try {
      s.script(
        { branch: "main", head: CALLER, related: true },
        { holds: false, version: { stdout, exit } }
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- each case observes one output line
      const refused = await s.deliver();

      assert.equal(refused.output.reason, reason, stdout);
      assert.equal(refused.exit, reason === "fault" ? 2 : 4, stdout);

      if (reason === "recovery-blocked") {
        assert.match(refused.output.summary, /Git 2\.38 or later/u, stdout);
      }

      assert.deepEqual(s.phases(), ["opened"], stdout);
      assert.ok(
        s.calls.every((argv) => argv[1] !== "merge"),
        JSON.stringify(s.calls)
      );
    } finally {
      s.f.cleanup();
    }
  }
});
