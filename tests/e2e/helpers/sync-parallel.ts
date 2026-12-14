import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { defined, narrow } from "../../helpers/guards.ts";
import { snapshot } from "./repo-snapshot.ts";
import {
  base,
  createdGuard,
  deliveredGuard,
  each,
  head,
  tree,
  deliver,
  refused,
  resolveInIntegration,
  checked,
  noteSyncReview,
} from "./sync-fixture.ts";
import type { Repo } from "./sync-fixture.ts";
import { planSource, toolkitRepo } from "./toolkit-repo.ts";

const parallelPlan = planSource.replace(
  "- Purpose: implements behavior.\n",
  [
    "- Purpose: implements behavior.",
    "#### [MODIFY] src/other.ts",
    "- Purpose: second file.",
    "#### [MODIFY] src/multi.txt",
    "- Purpose: many lines.",
    "",
  ].join("\n")
);

const lines = (edit: Record<number, string> = {}) =>
  Array.from(
    { length: 12 },
    (_, index) => `${edit[index + 1] ?? `line ${index + 1}`}\n`
  ).join("");

const parallelFiles = {
  ...base,
  "src/other.ts": "other\n",
  "src/multi.txt": lines(),
};

type Session = Pick<Repo, "level" | "run" | "session" | "integration">;

// One integrated increment of a session: its writer changes the given files.
const incrementOf = async (s: Session, files: Record<string, string>) => {
  await s.level();

  const made = await s.run(["worktree", "create", "T1"]);
  const writer = path.join(s.session, narrow(made.value, createdGuard).path);

  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(writer, name)), { recursive: true });
    fs.writeFileSync(path.join(writer, name), content);
  }

  const landed = await s.run(["worktree", "land", "T1"]);

  assert.equal(landed.exit, 0, JSON.stringify(landed));
};

const cases = {
  "different paths": {
    a: { "src/file.ts": "a\n" },
    b: { "src/other.ts": "b\n" },
  },
  "different hunks of one file": {
    a: { "src/multi.txt": lines({ 1: "first" }) },
    b: { "src/multi.txt": lines({ 12: "last" }) },
  },
  "the same lines": {
    a: { "src/file.ts": "a\n" },
    b: { "src/file.ts": "b\n" },
  },
  "equal changes": {
    a: { "src/file.ts": "same\n" },
    b: { "src/file.ts": "same\n" },
  },
} satisfies Record<
  string,
  { a: Record<string, string>; b: Record<string, string> }
>;

export type ParallelCase = keyof typeof cases;

// Two sessions that each integrated one increment of `name`; both orders of one case get their own copy of one build.
const integratedPair = snapshot(
  "sync-parallel-pair",
  async (name: ParallelCase) => {
    const increments = cases[name];
    const r = await toolkitRepo(parallelPlan, parallelFiles);
    const twin = await r.second("20261023T0002Z-twin");
    const start = head(r);

    await incrementOf(r, increments.a);
    await incrementOf(twin, increments.b);

    return { r, start, twin: path.relative(r.root, twin.session) };
  }
);

/** Lands two parallel sessions in both orders for each of `names`; each e2e file takes some cases so no file passes the 60s budget. */
export const landInEitherOrder = async (names: readonly ParallelCase[]) => {
  const modes = names.flatMap((name) => [`${name}/a-first`, `${name}/b-first`]);

  await each(modes, async (mode) => {
    const [name = "", order] = mode.split("/");

    const {
      r,
      start,
      twin: folder,
    } = await integratedPair(
      defined(
        names.find((candidate) => candidate === name),
        "case"
      )
    );

    try {
      const twin = await r.reopen(folder);

      const [first, second] = order === "a-first" ? [r, twin] : [twin, r];
      const landedFirst = await deliver(first);

      assert.equal(landedFirst.exit, 0, JSON.stringify(landedFirst));

      const firstCommit = head(r);

      if (name === "the same lines") {
        refused(await deliver(second), "sync-conflict");
        resolveInIntegration(
          { ...r, integration: second.integration },
          {
            "src/file.ts": "resolved\n",
          }
        );
        refused(await deliver(second), "checks-required");
        await checked(second);
        refused(await deliver(second), "sync-review-required");
        await noteSyncReview(
          r,
          second.session,
          r.git(["rev-parse", "HEAD"], second.integration)
        );
      } else {
        refused(await deliver(second), "checks-required");
        await checked(second);
      }

      const landedSecond = await deliver(second);

      assert.equal(landedSecond.exit, 0, JSON.stringify(landedSecond));

      const val = narrow(landedSecond.value, deliveredGuard);

      if (name === "equal changes") {
        assert.deepEqual(
          { committed: val.committed, noop: val.noop, commit: val.commit },
          { committed: false, noop: true, commit: firstCommit }
        );
        assert.equal(r.git(["rev-list", "--count", `${start}..HEAD`]), "1");

        return;
      }

      assert.equal(val.committed, true);
      assert.equal(r.git(["rev-list", "--count", `${start}..HEAD`]), "2");
      assert.equal(r.git(["rev-parse", "HEAD^"]), firstCommit);
      assert.equal(
        tree(r, "HEAD"),
        r.git(["rev-parse", "HEAD^{tree}"], second.integration)
      );
    } finally {
      r.cleanup();
    }
  });
};
