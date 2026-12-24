import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { appendOne } from "../../helpers/append-one.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  numeric,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { recordLevel } from "../../helpers/ledger-setup.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";

const OpenChangeCheck = withFields({
  review: text,
  round: numeric,
  reportSeq: numeric,
  rerunPending: optional(flag),
  repositoryChanges: optional(
    listOf(withFields({ cwd: text, paths: listOf(text) }))
  ),
  repositoryCheck: optional(withFields({ state: text })),
});

const putJson = (file: string, value: JsonObject) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};

// The sorted changed paths across one open entry's repository changes.
const changedPaths = (entry: {
  repositoryChanges?: { paths: string[] }[] | undefined;
}) =>
  (entry.repositoryChanges ?? [])
    .flatMap((change) => change.paths)
    .toSorted((left, right) => left.localeCompare(right));

const reportSession = async () => {
  const f = sessionFixture({ memory: true });

  const level = async () => await recordLevel(f, "low");

  // Identity 0 is the fallback for a report without asOfSeq, so seeded
  // reports start past it.
  await level();
  await level();

  const roundDir = (review: string, round = 1) =>
    path.join(f.session, ".state/reviews", review, `round-${round}`);

  const report = (
    review: string,
    file: string,
    asOfSeq: number,
    paths: string[]
  ) => {
    putJson(path.join(roundDir(review), file), {
      repositoryChanges: [{ cwd: "c", paths }],
      asOfSeq,
    });
  };

  const note = async (key: string, user = false) =>
    await appendOne(
      f.session,
      {
        kind: "note",
        by: user ? "user" : "orchestrator",
        key,
        data: { text: key },
        ...(user && { quote: "Rerun after inspection" }),
      },
      f.deps
    );

  const open = async () => {
    const { value } = await expectCall(f, 0, ["status", "show"]);

    return (
      narrow(
        value,
        withFields({ openRepositoryChanges: optional(listOf(OpenChangeCheck)) })
      ).openRepositoryChanges ?? []
    );
  };

  const seq = () => foldLedger(f.session).lastSeq;

  return {
    f,
    level,
    roundDir,
    put: putJson,
    report,
    note,
    open,
    paths: changedPaths,
    seq,
  };
};

test("checkout reports gate sequences on content and order generations numerically", async () => {
  const s = await reportSession();

  try {
    const review = "demo-review";

    s.report(review, "gen-1/checkout-report.json", 1, ["old-path"]);
    s.report(review, "gen-2/checkout-report.json", 2, ["mid-path"]);
    await s.note(`repository-changes:${review}:1:1`);
    await s.note(`repository-changes:${review}:1:2`);
    assert.deepEqual(
      await s.open(),
      [],
      "the acknowledged report stays closed"
    );

    // A clean later generation must not inflate the sequence past the note.
    s.put(path.join(s.roundDir(review), "gen-10/checkout-report.json"), {
      asOfSeq: 999,
    });
    assert.deepEqual(
      await s.open(),
      [],
      "a clean generation keeps the report closed"
    );

    // A newer content report under a reused number reopens; attempts merge.
    s.report(review, "gen-10/checkout-report-2.json", 1000, ["new-path"]);
    s.report(review, "gen-10/checkout-report-10.json", 1001, ["late-path"]);

    const open = await s.open();

    assert.equal(open.length, 1, JSON.stringify(open));
    assert.deepEqual(s.paths(defined(open[0])), ["late-path", "new-path"]);
    assert.equal(defined(open[0]).reportSeq, 1001);
  } finally {
    s.f.cleanup();
  }
});

test("open repository changes list reviews by code unit and rounds by number", async () => {
  const s = await reportSession();

  try {
    for (const [review, round] of [
      ["plan-a_b", 1],
      ["plan-a-b", 10],
      ["plan-a-b", 2],
      ["plan-Work", 1],
    ] as const) {
      s.put(
        path.join(s.roundDir(review, round), "gen-1/checkout-report.json"),
        {
          repositoryChanges: [{ cwd: "c", paths: ["p"] }],
          asOfSeq: 1,
        }
      );
    }

    const open = await s.open();

    assert.deepEqual(
      open.map(({ review, round }) => [review, round]),
      [
        ["plan-Work", 1],
        ["plan-a-b", 2],
        ["plan-a-b", 10],
        ["plan-a_b", 1],
      ]
    );
  } finally {
    s.f.cleanup();
  }
});

test("two separately closed reports in one reused round stay closed", async () => {
  const s = await reportSession();

  try {
    const review = "demo-report-close2";
    const seqA = s.seq();

    s.report(review, "gen-1/checkout-report.json", seqA, ["a-path"]);

    let open = await s.open();

    assert.equal(open.length, 1, JSON.stringify(open));
    assert.equal(defined(open[0]).reportSeq, seqA);
    await s.note(`repository-changes:${review}:1:${seqA}`);
    assert.deepEqual(await s.open(), [], "the first per-report close holds");

    const seqB = s.seq();

    s.report(review, "gen-2/checkout-report.json", seqB, ["b-path"]);
    open = await s.open();
    assert.equal(open.length, 1, JSON.stringify(open));
    assert.deepEqual(s.paths(defined(open[0])), ["b-path"]);
    await s.note(`repository-changes:${review}:1:${seqB}`);
    assert.deepEqual(
      await s.open(),
      [],
      "the second per-report close holds while the first stays closed"
    );
  } finally {
    s.f.cleanup();
  }
});

test("later changed paths merge with the finalized findings report", async () => {
  const s = await reportSession();

  try {
    const review = "demo-merge-paths";
    const seqA = s.seq();

    s.report(review, "gen-1/checkout-report.json", seqA, ["a-path"]);
    saveRound(s.f.session, review, 1, {
      findings: [],
      result: {
        repositoryChanges: [{ cwd: "c", paths: ["b-path"] }],
        asOfSeq: seqA + 1,
      },
    });

    const open = await s.open();

    assert.equal(open.length, 1, JSON.stringify(open));
    assert.deepEqual(s.paths(defined(open[0])), ["a-path", "b-path"]);
  } finally {
    s.f.cleanup();
  }
});

test("later unavailable checks merge with earlier changed paths", async () => {
  const s = await reportSession();

  try {
    const entry = async (review: string) => {
      const rows = await s.open();

      return defined(
        rows.find((row) => row.review === review),
        `open ${review}`
      );
    };

    // A finalized unavailable check keeps the earlier attempt paths.
    const first = "demo-merge-check";
    const seqA = s.seq();

    s.report(first, "gen-1/checkout-report.json", seqA, ["a-path"]);
    saveRound(s.f.session, first, 1, {
      findings: [],
      result: {
        repositoryCheck: { state: "unavailable", reason: "compare failed" },
        asOfSeq: seqA + 1,
      },
    });

    const firstOpen = await entry(first);

    assert.deepEqual(s.paths(firstOpen), ["a-path"]);
    assert.equal(firstOpen.repositoryCheck?.state, "unavailable");

    // An earlier unavailable attempt survives a later finalized path report.
    const second = "demo-merge-check2";
    const seqC = s.seq();

    s.put(path.join(s.roundDir(second), "gen-1/checkout-report.json"), {
      repositoryCheck: { state: "unavailable", reason: "capture failed" },
      asOfSeq: seqC,
    });
    saveRound(s.f.session, second, 1, {
      findings: [],
      result: {
        repositoryChanges: [{ cwd: "c", paths: ["b-path"] }],
        asOfSeq: seqC + 1,
      },
    });

    const secondOpen = await entry(second);

    assert.deepEqual(s.paths(secondOpen), ["b-path"]);
    assert.equal(secondOpen.repositoryCheck?.state, "unavailable");
  } finally {
    s.f.cleanup();
  }
});

test("two failed generations with different paths both stay open", async () => {
  const s = await reportSession();

  try {
    const review = "demo-merge-gens";
    const seq = s.seq();

    s.report(review, "gen-1/checkout-report.json", seq, ["a-path"]);
    s.report(review, "gen-2/checkout-report.json", seq + 1, ["b-path"]);

    const open = await s.open();

    assert.equal(open.length, 1, JSON.stringify(open));
    assert.deepEqual(s.paths(defined(open[0])), ["a-path", "b-path"]);
  } finally {
    s.f.cleanup();
  }
});

// Two reports in round 1, then a finalized round 2 in `mode`.
const siblings = async (
  review: string,
  rerunFor: "A" | "B",
  mode: "full" | "rereview"
) => {
  const s = await reportSession();
  const roster = [{ slot: "claude[0]", provider: "claude", index: 0 }];

  saveRound(s.f.session, review, 1, {
    metadata: { cap: 1, startSeq: s.seq(), roster, scope: "Full review" },
  });

  const seqA = s.seq();

  s.report(review, "gen-1/checkout-report.json", seqA, ["a-path"]);
  await s.level();

  const seqB = s.seq();

  s.report(review, "gen-2/checkout-report.json", seqB, ["b-path"]);
  assert.ok(seqB > seqA, "the two reports carry distinct identities");
  await s.note(
    `repository-rerun:${review}:1:${rerunFor === "A" ? seqA : seqB}`,
    true
  );
  saveRound(s.f.session, review, 2, {
    metadata: { cap: 1, startSeq: s.seq(), roster, mode },
    findings: [],
  });

  const roundOne = async () => {
    const rows = await s.open();

    return rows.filter((entry) => entry.review === review && entry.round === 1);
  };

  return { s, seqA, seqB, roundOne };
};

test("sibling reports stay open with correct rerun bindings", async () => {
  // A rerun for the earlier report, then round 2 as a re-review.
  {
    const review = "demo-sibling-close";

    const { s, seqA, seqB, roundOne } = await siblings(review, "A", "rereview");

    try {
      await s.note(`repository-changes:${review}:1:${seqB}`);

      const [open] = await roundOne();

      assert.equal(defined(open).reportSeq, seqA, "binds the remaining report");
      assert.equal(
        defined(open).rerunPending,
        undefined,
        "a finalized round 2 leaves no rerun binding"
      );
      await s.note(`repository-changes:${review}:1:${seqA}`);
      assert.deepEqual(
        await roundOne(),
        [],
        "a changes note closes the remaining report"
      );
    } finally {
      s.f.cleanup();
    }
  }

  // A rerun for the later report finalizes round 2 at whole-target scope.
  {
    const review = "demo-sibling-final-window";

    const { s, seqA, roundOne } = await siblings(review, "B", "full");

    try {
      const [open] = await roundOne();

      assert.equal(defined(open).reportSeq, seqA, "binds the earlier report");
      assert.equal(
        defined(open).rerunPending,
        undefined,
        "the remaining sibling carries no rerun binding"
      );

      // A rerun decision recorded after round 2 finalized cannot execute.
      await s.note(`repository-rerun:${review}:1:${seqA}`, true);

      const [late] = await roundOne();

      assert.equal(
        defined(late).rerunPending,
        undefined,
        "a late rerun note offers only the changes-note close"
      );
      await s.note(`repository-changes:${review}:1:${seqA}`);
      assert.deepEqual(
        await roundOne(),
        [],
        "a changes note closes the remaining report"
      );
    } finally {
      s.f.cleanup();
    }
  }
});
