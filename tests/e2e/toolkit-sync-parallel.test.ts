import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { FILE_PLAN } from "../helpers/artifacts.ts";
import { defined, narrow } from "../helpers/guards.ts";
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
} from "./helpers/sync-fixture.ts";
import type { Repo } from "./helpers/sync-fixture.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

const parallelPlan = FILE_PLAN.replace(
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

// The two sessions of a case play symmetric roles, so each case lands in one order and the cases split the orders between them.
const cases = {
  "different paths and different hunks of one file": {
    first: "a",
    a: { "src/file.ts": "a\n", "src/multi.txt": lines({ 1: "first" }) },
    b: { "src/other.ts": "b\n", "src/multi.txt": lines({ 12: "last" }) },
  },
  "the same lines": {
    first: "b",
    a: { "src/file.ts": "a\n" },
    b: { "src/file.ts": "b\n" },
  },
  "equal changes": {
    first: "a",
    a: { "src/file.ts": "same\n" },
    b: { "src/file.ts": "same\n" },
  },
} satisfies Record<
  string,
  {
    first: "a" | "b";
    a: Record<string, string>;
    b: Record<string, string>;
  }
>;

const names: (keyof typeof cases)[] = [
  "different paths and different hunks of one file",
  "the same lines",
  "equal changes",
];

describe("parallel sessions delivering into one caller branch", () => {
  it("sessions changing different paths or hunks land with one caller commit each, the same lines land after a resolved conflict, and equal changes add no second commit", async () => {
    await each(names, async (mode) => {
      const name = defined(
        names.find((candidate) => candidate === mode),
        "case"
      );

      const increments = cases[name];
      const r = await toolkitRepo(parallelPlan, parallelFiles);

      try {
        const twin = await r.second("20261023T0002Z-twin");
        const start = head(r);

        await incrementOf(r, increments.a);
        await incrementOf(twin, increments.b);

        const [first, second] =
          increments.first === "a" ? [r, twin] : [twin, r];

        const landedFirst = await deliver(first);

        assert.equal(landedFirst.exit, 0, JSON.stringify(landedFirst));

        const firstCommit = head(r);

        if (name === "the same lines") {
          refused(await deliver(second), "sync-conflict");
          resolveInIntegration(
            { ...r, integration: second.integration },
            { "src/file.ts": "resolved\n" }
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
  });
});
