import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import type {
  Fold,
  LedgerRecord,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  integrationTerminal,
  terminalWorktrees,
} from "../../../skills/dispatch/scripts/toolkit/worktree-cleanup.ts";
import {
  isStale,
  launches,
  writerLaunches,
  writerStates,
} from "../../../skills/dispatch/scripts/toolkit/writers.ts";
import { defined, flag, narrow, withFields } from "../../helpers/guards.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";
import { sessionFixture } from "./helpers/session.ts";

const row = (seq: number, kind: string, data: JsonObject) =>
  ledgerRow({ seq, kind, data, key: String(seq), at: "now", by: "tool" });

const launch = row(2, "writer", {
  phase: "launched",
  task: "T1",
  path: ".state/worktrees/T1-1",
  base: { commit: "base", taskSection: "section", seq: 1 },
});

const fold = (...records: LedgerRecord[]) => ({
  records,
  lastSeq: records.at(-1)?.seq ?? 0,
});

type Seen = ReturnType<Parameters<typeof writerStates>[2]>;

const seenAs = (over: Partial<Seen> = {}): Seen => ({
  exists: true,
  dirty: false,
  head: "base",
  reported: false,
  ...over,
});

const observe = () => seenAs();

describe("writer records", () => {
  it("detects task edits after the launch boundary only", () => {
    const { record } = defined(launches(fold(launch), "T1")[0]);
    assert.equal(isStale(fold(launch), record, "changed"), true);

    for (const [seq, affects, expected] of [
      [3, ["T1"], true],
      [3, ["T2"], false],
      [3, [], false],
      [1, ["T1"], false],
    ] as const) {
      assert.equal(
        isStale(
          fold(row(seq, "edit", { affects: [...affects] }), launch),
          record,
          "section"
        ),
        expected
      );
    }
  });

  it("marks only an open launch with a clean worktree at base and no report as untouched", () => {
    const asked: [string, string, number][] = [];

    const view = (f: Fold, over: Partial<Seen> = {}) =>
      defined(
        writerStates(f, ["T1"], (dir, task, number) => {
          asked.push([dir, task, number]);

          return seenAs(over);
        }).at(-1)
      );

    const open = narrow(view(fold(launch)), withFields({ untouched: flag }));

    assert.equal(open.untouched, true);
    assert.deepEqual(asked, [[".state/worktrees/T1-1", "T1", 1]]);

    for (const over of [
      { dirty: true },
      { head: "commit" },
      { reported: true },
      { exists: false },
    ]) {
      assert.equal(
        "untouched" in view(fold(launch), over),
        false,
        JSON.stringify(over)
      );
    }

    const finished = fold(
      launch,
      ledgerRow({
        seq: 3,
        kind: "writer",
        data: { phase: "finished", task: "T1", launch: 1, candidate: "commit" },
        key: "3",
        at: "now",
        by: "tool",
      })
    );

    assert.equal("untouched" in view(finished), false);
  });

  it("derives every writer state and retains superseded launches", () => {
    const state = (f: Fold, o = observe) =>
      defined(writerStates(f, ["T1"], o).at(-1)).state;

    assert.equal(state(fold()), "unlaunched");
    assert.equal(state(fold(launch)), "no-progress");
    assert.equal(
      state(fold(launch), () => seenAs({ dirty: true })),
      "ready-to-submit"
    );
    assert.equal(
      state(fold(launch), () => seenAs({ head: "commit" })),
      "ready-to-submit"
    );
    assert.equal(
      state(fold(launch), () => seenAs({ exists: false, head: "" })),
      "missing-worktree"
    );
    assert.equal(
      state(
        fold(
          launch,
          row(3, "writer", { phase: "abandoned", task: "T1", launch: 1 })
        )
      ),
      "launch-abandoned"
    );
    const again = row(3, "writer", { ...launch.data });
    assert.equal(
      defined(launches(fold(launch, again), "T1")[0]).state,
      "superseded"
    );
    assert.equal(
      defined(writerStates(fold(launch, again), ["T1"], observe)[0]).state,
      "launch-abandoned"
    );

    const finished = row(3, "writer", {
      phase: "finished",
      task: "T1",
      launch: 1,
      candidate: "commit",
    });

    assert.equal(state(fold(launch, finished)), "candidate-unintegrated");
    assert.equal(
      state(
        fold(
          launch,
          finished,
          row(4, "integrate", { phase: "done", task: "T1", commit: "picked" })
        )
      ),
      "integrated"
    );
    assert.equal(
      state(
        fold(
          launch,
          finished,
          row(4, "integrate", {
            phase: "abandoned",
            task: "T1",
            candidate: "commit",
          })
        )
      ),
      "integration-abandoned"
    );
  });

  it("keeps an abandoned candidate abandoned after a later launch of the task integrates", () => {
    const candidateOf = (seq: number, number: number) =>
      row(seq, "writer", {
        phase: "finished",
        task: "T1",
        launch: number,
        candidate: `candidate-${number}`,
      });

    const relaunched = fold(
      launch,
      candidateOf(3, 1),
      row(4, "integrate", {
        phase: "abandoned",
        task: "T1",
        candidate: "candidate-1",
      }),
      row(5, "writer", { ...launch.data }),
      candidateOf(6, 2),
      row(7, "integrate", { phase: "done", task: "T1", commit: "picked" })
    );

    assert.deepEqual(
      writerStates(relaunched, ["T1"], observe).map((status) => status.state),
      ["integration-abandoned", "integrated"]
    );
  });

  it("cleanup retains unfinished writer work after delivery", () => {
    const opened = row(1, "integrate", {
      phase: "opened",
      path: "integration",
    });

    const delivered = row(5, "integrate", {
      phase: "delivered",
      from: "head",
      source: "head",
      noop: true,
    });

    const observed = { integration: { head: "head" } };
    assert.deepEqual(
      terminalWorktrees(fold(opened, launch, delivered), observed),
      []
    );

    const abandoned = row(3, "writer", {
      phase: "abandoned",
      task: "T1",
      launch: 1,
    });

    assert.deepEqual(
      terminalWorktrees(
        fold(opened, launch, abandoned, delivered),
        observed
      ).toSorted(),
      [".state/worktrees/T1-1", "integration"]
    );
    assert.deepEqual(
      terminalWorktrees(
        fold(opened, row(2, "integrate", { phase: "closed" })),
        observed
      ),
      ["integration"]
    );

    const finished = row(3, "writer", {
      phase: "finished",
      task: "T1",
      launch: 1,
      candidate: "commit",
    });

    assert.deepEqual(
      terminalWorktrees(fold(opened, launch, finished, delivered), observed),
      []
    );
    assert.deepEqual(
      terminalWorktrees(
        fold(
          opened,
          launch,
          finished,
          row(4, "integrate", { phase: "done", task: "T1", commit: "picked" }),
          delivered
        ),
        observed
      ).toSorted(),
      [".state/worktrees/T1-1", "integration"]
    );
    assert.deepEqual(
      terminalWorktrees(fold(opened, delivered), {
        integration: { head: "other" },
      }),
      []
    );

    // A finished launch whose integration abandoned its own candidate is settled; an abandoned older candidate is not.
    const abandonedIntegration = (candidate: string) =>
      fold(
        opened,
        launch,
        finished,
        row(4, "integrate", {
          phase: "abandoned",
          task: "T1",
          candidate,
          reason: "drop",
        }),
        delivered
      );

    const settled = abandonedIntegration("commit");

    assert.deepEqual(integrationTerminal(settled, writerLaunches(settled)), {
      source: "head",
    });
    assert.deepEqual(terminalWorktrees(settled, observed).toSorted(), [
      ".state/worktrees/T1-1",
      "integration",
    ]);

    const stale = abandonedIntegration("older");

    assert.equal(integrationTerminal(stale, writerLaunches(stale)), undefined);
    assert.deepEqual(terminalWorktrees(stale, observed), []);
  });
});

const PLAN = [
  "# Work",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements behavior.",
  "## Success Criteria",
  "",
  "- [SC1] File works (REQ-1 · check)",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Checks & Seams",
  '- `node -e "process.exit(0)"`',
  "",
  "</details>",
  "",
].join("\n");

describe("worktree create --brief gates", () => {
  it("refuses a failing launch-independent gate before any worktree or launch record", async () => {
    const f = sessionFixture({ memory: true });

    try {
      f.artifact(
        "work.spec.md",
        "# Spec\n\n> **Status:** draft\n\n## Requirements\n### REQ-1 — Work\n"
      );
      f.artifact("work.plan.md", PLAN);
      await appendRecords(
        f.session,
        {
          kind: "bind",
          by: "orchestrator",
          key: "bind",
          data: { spec: "work.spec.md", plan: "work.plan.md" },
        },
        f.deps
      );

      const attempt = async (task: string) => {
        f.lines.length = 0;

        const exit = await main(
          [
            "worktree",
            "create",
            task,
            "--brief",
            "--host",
            "codex",
            "--session",
            f.session,
          ],
          f.deps
        );

        return { exit, output: f.output() };
      };

      const unapproved = await attempt("T1");

      assert.equal(unapproved.exit, 4);
      assert.equal(unapproved.output.reason, "missing-confirmation");

      await appendRecords(
        f.session,
        {
          kind: "level",
          by: "orchestrator",
          key: "level",
          data: { level: "low" },
        },
        f.deps
      );

      const unknown = await attempt("T9");

      assert.equal(unknown.exit, 1);
      assert.equal(unknown.output.reason, "invalid-input");

      f.artifact("work.plan.md", "# Work\nNo task map.\n");

      const broken = await attempt("T1");

      assert.equal(broken.exit, 4);
      assert.equal(broken.output.reason, "lint-errors");

      const writers = foldLedger(f.session).records.filter(
        (record) => record.kind === "writer"
      );

      assert.deepEqual(writers, []);
      assert.equal(
        fs.existsSync(path.join(f.session, ".state", "worktrees")),
        false
      );
      assert.equal(
        fs.existsSync(path.join(f.session, ".state", "briefs")),
        false
      );
    } finally {
      f.cleanup();
    }
  });

  it("refuses an invalid host config before any worktree or launch record", async () => {
    const f = sessionFixture({ memory: true });

    try {
      f.artifact(
        "work.spec.md",
        "# Spec\n\n> **Status:** draft\n\n## Requirements\n### REQ-1 — Work\n"
      );
      f.artifact("work.plan.md", PLAN);

      for (const [kind, by, data] of [
        [
          "bind",
          "orchestrator",
          { spec: "work.spec.md", plan: "work.plan.md" },
        ],
        [
          "confirm",
          "user",
          { spec: currentHashes(f.root, { spec: "work.spec.md" }).spec },
        ],
        ["level", "orchestrator", { level: "low" }],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends share one session
        await appendRecords(
          f.session,
          {
            kind,
            by,
            key: kind,
            data,
            ...(by === "user" && { quote: "Approved" }),
          },
          f.deps
        );
      }

      const skillRoot = path.join(f.root, "invalid-skill");
      fs.mkdirSync(skillRoot, { recursive: true });
      fs.writeFileSync(path.join(skillRoot, "config.jsonc"), "{");
      f.deps.skillRoot = skillRoot;
      f.deps.configRoot = skillRoot;

      const exit = await main(
        [
          "worktree",
          "create",
          "T1",
          "--brief",
          "--host",
          "codex",
          "--session",
          f.session,
        ],
        f.deps
      );

      assert.equal(exit, 2, JSON.stringify(f.lines));
      assert.equal(f.output().reason, "config-invalid");
      assert.deepEqual(
        foldLedger(f.session).records.filter(
          (record) => record.kind === "writer"
        ),
        []
      );

      for (const dir of ["worktrees", "briefs"]) {
        assert.equal(
          fs.existsSync(path.join(f.session, ".state", dir)),
          false,
          dir
        );
      }
    } finally {
      f.cleanup();
    }
  });
});

const launchedAt = (worktree: string) => ({
  phase: "launched",
  task: "T1",
  path: worktree,
  base: {
    commit: "a".repeat(40),
    taskSection: `sha256:${"b".repeat(64)}`,
    seq: 1,
  },
});

describe("worktree create --relaunch", () => {
  it("refuses a launch that is no longer open and names plain worktree create", async () => {
    const cases = [
      [
        "finished",
        [
          {
            phase: "finished",
            task: "T1",
            launch: 1,
            candidate: "c".repeat(40),
          },
        ],
      ],
      [
        "abandoned",
        [{ phase: "abandoned", task: "T1", launch: 1, reason: "stopped" }],
      ],
      [
        "superseded earlier launch",
        [
          launchedAt(".state/worktrees/T1-2"),
          { phase: "abandoned", task: "T1", launch: 2, reason: "stopped" },
        ],
      ],
    ] as const;

    for (const [label, later] of cases) {
      const f = sessionFixture({ memory: true });

      try {
        f.artifact(
          "work.spec.md",
          "# Spec\n\n> **Status:** draft\n\n## Requirements\n### REQ-1 — Work\n"
        );
        f.artifact("work.plan.md", PLAN);

        const appends = [
          {
            kind: "bind",
            by: "orchestrator",
            data: { spec: "work.spec.md", plan: "work.plan.md" },
          },
          {
            kind: "writer",
            by: "tool",
            data: launchedAt(".state/worktrees/T1-1"),
          },
          ...later.map((data) => ({ kind: "writer", by: "tool", data })),
        ];

        for (const [index, append] of appends.entries()) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends share one session
          await appendRecords(
            f.session,
            { ...append, key: `${append.kind}-${index}` },
            f.deps
          );
        }

        // oxlint-disable-next-line eslint/no-await-in-loop -- each launch history gets its own session fixture
        const exit = await main(
          ["worktree", "create", "T1", "--relaunch", "--session", f.session],
          f.deps
        );

        const { reason, summary } = f.output();

        assert.equal(exit, 4, `${label}: ${JSON.stringify(f.lines)}`);
        assert.equal(reason, "no-open-launch", label);
        assert.match(summary, /worktree create T1(?! --relaunch)/u, label);
      } finally {
        f.cleanup();
      }
    }
  });
});

describe("writer commands without an open launch", () => {
  it("refuses relaunch and abandon before any Git call or record", async () => {
    const f = sessionFixture({ memory: true });

    try {
      f.artifact(
        "work.spec.md",
        "# Spec\n\n> **Status:** draft\n\n## Requirements\n### REQ-1 — Work\n"
      );
      f.artifact("work.plan.md", PLAN);
      await appendRecords(
        f.session,
        {
          kind: "bind",
          by: "orchestrator",
          key: "bind",
          data: { spec: "work.spec.md", plan: "work.plan.md" },
        },
        f.deps
      );

      const before = foldLedger(f.session).records.length;

      for (const args of [
        ["create", "T1", "--relaunch"],
        ["abandon", "T1", "--reason", "stop"],
      ]) {
        f.lines.length = 0;

        // The fixture's Git throws, so only a refusal that precedes every Git call exits with this reason.
        // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed alone
        const exit = await main(
          ["worktree", ...args, "--session", f.session],
          f.deps
        );

        assert.equal(exit, 4, args.join(" "));
        assert.equal(f.output().reason, "no-open-launch", args.join(" "));
      }

      assert.equal(foldLedger(f.session).records.length, before);
      assert.equal(
        fs.existsSync(path.join(f.session, ".state", "worktrees")),
        false
      );
    } finally {
      f.cleanup();
    }
  });
});
