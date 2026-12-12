import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import {
  isRecord,
  parseJson,
} from "../../../skills/dispatch/scripts/lib/json.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  defined,
  listOf,
  narrow,
  nullable,
  numeric,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { checkRepo, planSource, rendezvous } from "./helpers/check-fixture.ts";

const isCommand = withFields({
  mode: text,
  execId: nullable(text),
  cacheHex: nullable(text),
  logPath: text,
});

const indexFiles = (session: string) => {
  const dir = path.join(session, ".state/evidence/commands/index");

  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

const evidenceJson = (session: string, evidencePath: string) => {
  const parsed = parseJson(
    fs.readFileSync(path.join(session, evidencePath), "utf-8")
  );

  assert.ok(isRecord(parsed));

  return parsed;
};

const isCriterion = withFields({ criterion: text });

const append = (word: string) =>
  `node -e "require('fs').appendFileSync('ignored','${word},')"`;

const echo = (word: string) => `node -e "process.stdout.write('${word}')"`;

describe("toolkit check parallel wave", () => {
  interface Spec {
    id: string;
    command: string;
    parallel?: "yes" | "no";
  }

  const wavePlan = (specs: Spec[]) =>
    planSource
      .replace("| SC1 |", `| ${specs.map((spec) => spec.id).join(", ")} |`)
      .replace(
        /- \[SC1\][\s\S]*?(?=\n## Verification Plan)/u,
        `${specs
          .map((spec) =>
            [
              `- [${spec.id}] ${spec.id} works`,
              "  - Changes: src/file.ts",
              `  - Check: \`${spec.command}\``,
              "  - Evidence: check",
              ...(spec.parallel ? [`  - Parallel: ${spec.parallel}`] : []),
            ].join("\n")
          )
          .join("\n")}\n`
      );

  const SC1_SC2 = ["check", "run", "--criteria", "SC1,SC2"];

  const isIds = listOf(text);

  const isRun = withFields({
    executed: numeric,
    reused: numeric,
    failed: listOf(text),
    checks: listOf(withFields({ criterion: text, path: text })),
  });

  test("a clean wave records the sequential evidence plus parallelWave and runs its criteria concurrently", async () => {
    const sync = rendezvous();

    const specs = (parallel: "yes" | undefined): Spec[] => [
      {
        id: "SC1",
        command: parallel ? sync.wait("a", "b") : echo("a"),
        ...(parallel && { parallel }),
      },
      {
        id: "SC2",
        command: parallel ? sync.wait("b", "a") : echo("b"),
        ...(parallel && { parallel }),
      },
    ];

    const fSeq = await checkRepo(wavePlan(specs(undefined)));
    const fWave = await checkRepo(wavePlan(specs("yes")));

    sync.attach(fWave);

    try {
      const shape = async (f: Awaited<ReturnType<typeof checkRepo>>) => {
        const run = await f.run(SC1_SC2);

        assert.equal(run.exit, 0, JSON.stringify(run));
        assert.equal(run.output.ok, true, JSON.stringify(run));
        assert.doesNotMatch(run.output.summary, /wave rerun/u);
        assert.equal(Object.hasOwn(narrow(run.value, isRun), "rerun"), false);

        const head = await f.gitOut(
          ["rev-parse", "HEAD^{tree}"],
          f.integration
        );

        return narrow(run.value, isRun).checks.map((check) => {
          const json = evidenceJson(f.session, check.path);
          const { commands } = json;

          assert.ok(listOf(isCommand)(commands));
          assert.equal(json["tree"], head);
          assert.equal(json["before"], head);
          assert.equal(json["after"], head);

          return {
            criterion: json["criterion"],
            clean: json["clean"],
            exit: json["exit"],
            modes: commands.map((command) => [
              command.mode,
              command.execId !== null,
              command.cacheHex !== null,
            ]),
            parallelWave:
              "parallelWave" in json ? json["parallelWave"] : "absent",
          };
        });
      };

      const sequential = await shape(fSeq);
      const wave = await shape(fWave);

      assert.ok(sequential.every((row) => row.parallelWave === "absent"));
      assert.ok(
        wave.every(
          (row) =>
            isIds(row.parallelWave) && row.parallelWave.join(",") === "SC1,SC2"
        )
      );
      assert.deepEqual(
        wave.map(({ parallelWave, ...row }) => row),
        sequential.map(({ parallelWave, ...row }) => row)
      );
      assert.equal(indexFiles(fWave.session).length, 2);

      const again = await fWave.run([...SC1_SC2, "--reuse"]);
      const reused = narrow(again.value, isRun);

      assert.equal(reused.executed, 0, JSON.stringify(again));
      assert.equal(reused.reused, 2);

      for (const check of reused.checks) {
        const json = evidenceJson(fWave.session, check.path);
        const { commands } = json;

        assert.deepEqual(json["parallelWave"], ["SC1", "SC2"]);
        assert.ok(listOf(isCommand)(commands));
        assert.ok(commands.every((command) => command.mode === "reused"));
      }

      const before = foldLedger(fWave.session).records.filter(
        (row) => row.kind === "evidence"
      ).length;

      const evidenceSeen: number[] = [];

      const full = await fWave.run(["check", "run"], (point) => {
        if (point === "check:after-evidence") {
          evidenceSeen.push(
            foldLedger(fWave.session).records.filter(
              (row) => row.kind === "evidence"
            ).length
          );
        }
      });

      assert.equal(full.exit, 0, JSON.stringify(full));

      // One hook per criterion; the wave's two records reach the ledger only after both hooks ran.
      assert.deepEqual(evidenceSeen, [before, before, before + 2]);

      const [first, second, contract] = foldLedger(fWave.session)
        .records.filter((row) => row.kind === "evidence")
        .slice(-3);

      assert.deepEqual(
        [first, second, contract].map(
          (row) => narrow(defined(row?.data, "data"), isCriterion).criterion
        ),
        ["SC1", "SC2", "contract"]
      );
      // The wave commits as one batch, so its two records take adjacent seqs.
      assert.equal(
        defined(second, "second").seq,
        defined(first, "first").seq + 1
      );
    } finally {
      fSeq.cleanup();
      fWave.cleanup();
    }
  });

  const waveRows = async (f: Awaited<ReturnType<typeof checkRepo>>) => {
    const run = await f.run(["check", "run"]);

    assert.equal(run.exit, 0, JSON.stringify(run));
    assert.equal(run.output.ok, true, JSON.stringify(run));
    assert.deepEqual(
      foldLedger(f.session)
        .records.filter((row) => row.kind === "evidence")
        .map((row) => row.data["criterion"]),
      narrow(run.value, isRun).checks.map((check) => check.criterion)
    );

    return narrow(run.value, isRun).checks.map((check) => ({
      criterion: check.criterion,
      wave: evidenceJson(f.session, check.path)["parallelWave"],
    }));
  };

  test("a Parallel: no criterion between two declared criteria runs all three sequentially in plan order", async () => {
    const f = await checkRepo(
      wavePlan([
        { id: "SC1", command: append("SC1"), parallel: "yes" },
        { id: "SC2", command: append("SC2"), parallel: "no" },
        { id: "SC3", command: append("SC3"), parallel: "yes" },
      ])
    );

    try {
      assert.deepEqual(await waveRows(f), [
        { criterion: "SC1", wave: undefined },
        { criterion: "SC2", wave: undefined },
        { criterion: "SC3", wave: undefined },
        { criterion: "contract", wave: undefined },
      ]);
      assert.equal(
        fs.readFileSync(path.join(f.integration, "ignored"), "utf-8"),
        "SC1,SC2,SC3,"
      );
    } finally {
      f.cleanup();
    }
  });

  test("two declared runs split by a sequential criterion form two waves in plan order", async () => {
    const sync = rendezvous();

    const f = await checkRepo(
      wavePlan([
        { id: "SC1", command: sync.wait("a", "b"), parallel: "yes" },
        { id: "SC2", command: sync.wait("b", "a"), parallel: "yes" },
        { id: "SC3", command: echo("mid") },
        { id: "SC4", command: sync.wait("c", "d"), parallel: "yes" },
        { id: "SC5", command: sync.wait("d", "c"), parallel: "yes" },
      ])
    );

    sync.attach(f);

    try {
      assert.deepEqual(await waveRows(f), [
        { criterion: "SC1", wave: ["SC1", "SC2"] },
        { criterion: "SC2", wave: ["SC1", "SC2"] },
        { criterion: "SC3", wave: undefined },
        { criterion: "SC4", wave: ["SC4", "SC5"] },
        { criterion: "SC5", wave: ["SC4", "SC5"] },
        { criterion: "contract", wave: undefined },
      ]);
    } finally {
      f.cleanup();
    }
  });

  test("a wave that mutates the worktree reruns sequentially, names its members and caches nothing from the wave", async () => {
    const f = await checkRepo(
      wavePlan([
        { id: "SC1", command: echo("a"), parallel: "yes" },
        {
          id: "SC2",
          command: `node -e "require('fs').writeFileSync('src/file.ts','mutated')"`,
          parallel: "yes",
        },
      ])
    );

    try {
      const run = await f.run(SC1_SC2);

      assert.equal(run.exit, 0, JSON.stringify(run));
      assert.equal(run.output.ok, false);
      assert.deepEqual(indexFiles(f.session), []);
      assert.match(
        run.output.summary,
        /; wave rerun one by one \(tree changed\) SC1,SC2(?:;|$)/u
      );
      assert.deepEqual(narrow(run.value, withFields({ rerun: isIds })).rerun, [
        "SC1",
        "SC2",
      ]);

      const { checks } = narrow(run.value, isRun);

      assert.deepEqual(
        checks.map((check) => check.criterion),
        ["SC1", "SC2"]
      );

      for (const check of checks) {
        assert.equal(
          "parallelWave" in evidenceJson(f.session, check.path),
          false
        );
      }
    } finally {
      f.cleanup();
    }
  });

  test("one failing wave criterion still records evidence for every criterion and caches only the passing command", async () => {
    const f = await checkRepo(
      wavePlan([
        { id: "SC1", command: echo("a"), parallel: "yes" },
        {
          id: "SC2",
          command: `node -e "process.exit(3)"`,
          parallel: "yes",
        },
      ])
    );

    try {
      const run = await f.run(SC1_SC2);

      assert.equal(run.output.reason, "checks-failed");
      assert.match(
        run.output.summary,
        /^2 checks \(2 commands\); failed SC2(?:;|$)/u
      );

      const value = narrow(run.value, isRun);

      assert.deepEqual(value.failed, ["SC2"]);
      assert.deepEqual(
        foldLedger(f.session)
          .records.filter((row) => row.kind === "evidence")
          .map((row) => [row.data["criterion"], row.data["exit"]]),
        [
          ["SC1", 0],
          ["SC2", 3],
        ]
      );
      assert.equal(indexFiles(f.session).length, 1);

      for (const check of value.checks) {
        assert.deepEqual(evidenceJson(f.session, check.path)["parallelWave"], [
          "SC1",
          "SC2",
        ]);
      }
    } finally {
      f.cleanup();
    }
  });

  test("the summary joins every member of a failed and a dirty segment", async () => {
    const f = await checkRepo(
      wavePlan([
        { id: "SC1", command: `node -e "process.exit(3)"` },
        { id: "SC2", command: `node -e "process.exit(4)"` },
      ])
    );

    try {
      const failed = await f.run(SC1_SC2);

      assert.equal(failed.output.reason, "checks-failed");
      assert.match(
        failed.output.summary,
        /^2 checks \(2 commands\); failed SC1,SC2(?:;|$)/u
      );

      fs.writeFileSync(path.join(f.integration, "dirty.txt"), "dirty");

      const dirty = await f.run(SC1_SC2);

      assert.match(
        dirty.output.summary,
        /^2 checks \(2 commands\); failed SC1,SC2; dirty SC1,SC2(?:;|$)/u
      );
    } finally {
      f.cleanup();
    }
  });

  test("a command shared with another selected criterion keeps sequential dedup instead of joining the wave", async () => {
    const f = await checkRepo(
      wavePlan([
        { id: "SC1", command: echo("a"), parallel: "yes" },
        { id: "SC2", command: echo("a"), parallel: "yes" },
      ])
    );

    try {
      const run = await f.run(SC1_SC2);
      const value = narrow(run.value, isRun);

      assert.equal(value.executed, 1);

      for (const check of value.checks) {
        assert.equal(
          "parallelWave" in evidenceJson(f.session, check.path),
          false
        );
      }
    } finally {
      f.cleanup();
    }
  });
});
