import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { appendOne } from "../../helpers/append-one.ts";
import {
  defined,
  jsonObject,
  listOf,
  narrow,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { CLEAN, fixture, report } from "../../helpers/review-fixture.ts";
import {
  readRound,
  readFindings,
  promptsOf,
  rangeGit,
  replyOf,
  script,
  roomy,
  bytes,
} from "./helpers/review-rounds.ts";
import type { RoundFixture } from "./helpers/review-rounds.ts";

// SECTION: Inter-round information

const SINCE = "### Since the previous round";

const DIFF = "diff --git a/x b/x\n-Original body.\n+Changed body.\n";

const UNCHANGED_TARGET =
  "none; the target is unchanged since the previous round.";

const UNCHANGED_TEXT =
  "none; the governed text is unchanged since the previous round.";

const NO_ACCEPTED = "No accepted findings since the previous round.";

const FIX_HEADER =
  "Fixes that differ from the proposal, accepted since the previous review:";

const diffGit = (f: RoundFixture, result: { exit: number; stdout: string }) => {
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.run = (argv) =>
    Promise.resolve(
      argv.includes("--no-index")
        ? { ...result, stderr: "" }
        : { exit: 0, stdout: "", stderr: "" }
    );
};

const blockBody = (lines: string[]) => lines.join("\n");

const since = (diff: string, accepted: readonly string[]) =>
  blockBody([
    SINCE,
    `Inter-round diff: ${diff}`,
    ...(accepted.length
      ? [
          "Check these accepted-finding loci and their interactions first:",
          ...accepted.map((entry) => `- ${entry}`),
        ]
      : [NO_ACCEPTED]),
  ]);

const sinceStandard = (diff: string) =>
  blockBody([SINCE, `Inter-round diff: ${diff}`]);

test("inter-round diff, rerun labels and unavailable inputs carry the accepted list", async () => {
  const f = await fixture();

  try {
    diffGit(f, { exit: 1, stdout: DIFF });
    const callResult20 = await f.call();

    assert.equal(callResult20.exit, 0);
    assert.ok(promptsOf(f).every((prompt) => !prompt.includes(SINCE)));
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    const before = f.launches.length;
    const callResult21 = await f.call();

    assert.equal(callResult21.exit, 0);
    const file = path.join(f.directory, "round-2", "inter-round.diff");
    const diff = `\`${file}\` (unified diff of the governed text)`;
    const later = promptsOf(f).slice(before);
    assert.ok(later.length > 0);

    for (const prompt of later) {
      assert.ok(prompt.includes(`${sinceStandard(diff)}\n`), prompt);
      assert.doesNotMatch(prompt, /Check these accepted-finding loci/u);
      assert.doesNotMatch(
        prompt,
        /No accepted findings since the previous round/u
      );
      // NOTE: rendered re-review text; the reviewer must learn which accepted rows are new this round.
      assert.ok(
        prompt.includes(
          "Rows marked `(new)` were accepted since the previous round; inspect their loci and interactions first."
        ),
        prompt
      );
      assert.match(
        prompt,
        /^- R1-F001 § Work: [^\n]+ — accepted \(new\): [^\n]+$/mu
      );
    }

    assert.equal(fs.readFileSync(file, "utf-8"), DIFF);
    assert.deepEqual(readRound(f, 2).interRound, {
      diff,
      accepted: [{ id: "R1-F001", locus: "§ Work" }],
    });
    assert.equal(readRound(f, 1).interRound, undefined);
  } finally {
    f.cleanup();
  }

  // a code round names the head range and equal heads state no change
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      roomy(f);
      const state = { feature: "feature-1" };
      rangeGit(f, state, {
        "main-id..feature-1": ["src/a.ts"],
        "main-id..feature-2": ["src/b.ts"],
        "feature-1..feature-2": ["src/b.ts"],
      });
      script(f, () => report("src/a.ts:L3", "Retries never stop", "SHOULD"));
      const first = await f.call("code", "main..feature", "low");
      assert.equal(first.exit, 0, JSON.stringify(first.output));
      await f.add("ruling", {
        subject: `review:${narrow(first.value, withFields({ review: text })).review}:R1-F001`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      });
      state.feature = "feature-2";
      const launched = f.launches.length;
      const second = await f.call("code", "main..feature", "low");
      assert.equal(second.exit, 0, JSON.stringify(second.output));

      const roundOf = (round: number) =>
        readJson(
          path.join(
            path.dirname(
              path.dirname(
                narrow(second.value, withFields({ path: text })).path
              )
            ),
            `round-${round}`,
            "round.json"
          ),
          withFields({ interRound: optional(jsonObject) })
        );

      assert.deepEqual(roundOf(2).interRound, {
        diff: "`git diff feature-1 feature-2`",
        accepted: [{ id: "R1-F001", locus: "src/a.ts:L3" }],
      });

      for (const prompt of promptsOf(f).slice(launched)) {
        assert.ok(
          prompt.includes(
            `${sinceStandard("`git diff feature-1 feature-2`")}\n`
          ) && prompt.includes("— accepted (new)"),
          prompt
        );
      }

      const third = await f.call("code", "main..feature", "low");
      assert.equal(third.exit, 0, JSON.stringify(third.output));
      assert.equal(roundOf(3).interRound?.["diff"], UNCHANGED_TARGET);
    } finally {
      f.cleanup();
    }
  }

  // the confirmation-only prompt keeps the accepted list and the window moves on review
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      roomy(f);
      diffGit(f, { exit: 1, stdout: DIFF });
      let phase = "finding";
      script(f, (platform, prompt) => {
        const ids = [...prompt.matchAll(/Request ID: `(?<g3>[^`]+)`/gu)].map(
          (match) => defined(match[1])
        );

        if (phase === "finding" && platform === "agy") {
          return replyOf(
            ["§ Work", "Concurrent writes overwrite captured results", "MUST"],
            ["§ Notes", "Naming could be clearer today", "CONSIDER"]
          );
        }

        return JSON.stringify({
          status: "CLEAN",
          findings: [],
          confirmations: ids.map((requestId) => ({
            requestId,
            decision: "agree",
            rationale: "Checked the captured isolation",
          })),
        });
      });
      const callResult22 = await f.call();

      assert.equal(callResult22.exit, 0);
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "rejected",
        rationale: "The captured implementation prevents this",
      });
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F002",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Renamed",
      });
      phase = "later";
      // Round 2: unchanged target with a pending rejection.
      let before = f.launches.length;
      const callResult23 = await f.call();

      assert.equal(callResult23.exit, 0);
      assert.match(readRound(f, 2).scope, /\(confirmation-only\)/u);
      assert.equal(readFindings(f, 2).cause?.primary, "confirmation");
      assert.deepEqual(readRound(f, 2).interRound, {
        diff: UNCHANGED_TARGET,
        accepted: [{ id: "R1-F002", locus: "§ Notes" }],
      });

      for (const prompt of promptsOf(f).slice(before)) {
        assert.ok(
          prompt.includes(
            `\n${since(UNCHANGED_TARGET, ["R1-F002 § Notes"])}\n\nRequest ID: `
          ),
          prompt
        );
      }

      // Round 3: the confirmation-only round did not move the window.
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      before = f.launches.length;
      const callResult24 = await f.call();

      assert.equal(callResult24.exit, 0);
      assert.deepEqual(readRound(f, 3).interRound?.accepted, [
        { id: "R1-F002", locus: "§ Notes" },
      ]);
      assert.ok(
        promptsOf(f)
          .slice(before)
          .every((prompt) =>
            /^- R1-F002 § Notes: [^\n]+ — accepted \(new\): [^\n]+$/mu.test(
              prompt
            )
          )
      );
      // Round 4: round 3 reviewed the target; only a findings-section refresh changed the plan.
      before = f.launches.length;
      const callResult25 = await f.call();

      assert.equal(callResult25.exit, 0, JSON.stringify(callResult25.output));
      assert.doesNotMatch(readRound(f, 4).scope, /confirmation-only/u);
      assert.deepEqual(readRound(f, 4).interRound, {
        diff: UNCHANGED_TEXT,
        accepted: [],
      });
      assert.ok(
        promptsOf(f)
          .slice(before)
          .every((prompt) => prompt.includes(sinceStandard(UNCHANGED_TEXT)))
      );
    } finally {
      f.cleanup();
    }
  }

  // a rerun round keeps its label and receives the block
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      script(f, () => CLEAN);
      const callResult26 = await f.call();

      assert.equal(callResult26.exit, 0);
      fs.mkdirSync(path.join(f.directory, "round-1/gen-1"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(f.directory, "round-1/gen-1/checkout-report.json"),
        JSON.stringify({
          repositoryCheck: { state: "unavailable", reason: "test" },
          asOfSeq: 0,
        })
      );
      await appendRecords(
        f.session,
        {
          kind: "note",
          by: "user",
          quote: "Rerun after inspection",
          key: "repository-rerun:plan-work.plan:1:0",
          data: { text: "rerun" },
        },
        f.deps
      );
      const before = f.launches.length;
      const callResult27 = await f.call();

      assert.equal(callResult27.exit, 0, JSON.stringify(callResult27.output));
      const round = readRound(f, 2);
      assert.match(round.scope, /^Full review/u);
      assert.doesNotMatch(round.scope, /Re-review/u);
      assert.deepEqual(round.interRound, {
        diff: UNCHANGED_TEXT,
        accepted: [],
      });

      for (const prompt of promptsOf(f).slice(before)) {
        assert.ok(
          prompt.includes(round.scope) &&
            prompt.includes(sinceStandard(UNCHANGED_TEXT)),
          prompt
        );
      }
    } finally {
      f.cleanup();
    }
  }

  // a rerun after an all-failed round diffs against that round
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      diffGit(f, { exit: 1, stdout: DIFF });
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: {
            status: "ok",
            text: JSON.stringify({
              status: "BLOCKED",
              reason: "cannot read the artifact",
            }),
            sessionId: null,
          },
          invocations: [],
        });
      const callResult28 = await f.call();

      assert.equal(callResult28.output.reason, "review-failed");
      assert.equal(
        fs.existsSync(path.join(f.directory, "round-1", "findings.json")),
        false
      );
      fs.mkdirSync(path.join(f.directory, "round-1/gen-1"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(f.directory, "round-1/gen-1/checkout-report.json"),
        JSON.stringify({
          repositoryCheck: { state: "unavailable", reason: "test" },
          asOfSeq: 0,
        })
      );
      await appendRecords(
        f.session,
        {
          kind: "note",
          by: "user",
          quote: "Rerun after inspection",
          key: "repository-rerun:plan-work.plan:1:0",
          data: { text: "rerun" },
        },
        f.deps
      );
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      script(f, () => CLEAN);
      const callResult29 = await f.call();

      assert.equal(callResult29.exit, 0, JSON.stringify(callResult29.output));
      const file = path.join(f.directory, "round-2", "inter-round.diff");
      assert.deepEqual(readRound(f, 2).interRound, {
        diff: `\`${file}\` (unified diff of the governed text)`,
        accepted: [],
      });
      assert.equal(fs.readFileSync(file, "utf-8"), DIFF);
    } finally {
      f.cleanup();
    }
  }

  // a failed diff or missing input leaves the round unavailable
  {
    const cases: [string, (f: RoundFixture) => void][] = [
      ["spawn failure", () => {}],
      [
        "git error",
        // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
        (f) => {
          diffGit(f, { exit: 128, stdout: "" });
        },
      ],
      [
        "exit 1 with no output",
        // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
        (f) => {
          diffGit(f, { exit: 1, stdout: "" });
        },
      ],
      [
        "missing governed input",
        // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
        (f) => {
          diffGit(f, { exit: 1, stdout: DIFF });
          fs.rmSync(path.join(f.directory, "round-1.input.md"));
        },
      ],
    ];

    for (const [name, arrange] of cases) {
      // oxlint-disable-next-line eslint/no-shadow, eslint/no-await-in-loop -- local fixture binding intentionally mirrors shared name; sequential awaits build and observe fixture state
      const f = await fixture();

      try {
        script(f, () => CLEAN);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const callResult30 = await f.call();

        assert.equal(callResult30.exit, 0);
        fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
        arrange(f);
        const before = f.launches.length;
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const callResult31 = await f.call();

        assert.equal(callResult31.exit, 0, name);
        assert.equal(readRound(f, 2).interRound?.diff, "unavailable.", name);
        assert.equal(
          fs.existsSync(path.join(f.directory, "round-2", "inter-round.diff")),
          false,
          name
        );

        for (const prompt of promptsOf(f).slice(before)) {
          assert.ok(prompt.includes("Inter-round diff: unavailable."), name);
        }
      } finally {
        f.cleanup();
      }
    }
  }
});

// SECTION: Round-2+ packet

/** Git stub for packet rounds: the inter-round diff text, the file listing (or its failure) and every call made. */
const packetGit = (
  f: RoundFixture,
  diff: string,
  listing: readonly string[] | Error
) => {
  const calls: string[][] = [];

  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.run = (argv) => {
    calls.push(argv);

    if (argv.includes("--no-index")) {
      return Promise.resolve({ exit: 1, stdout: diff, stderr: "" });
    }

    if (argv.includes("ls-files")) {
      return listing instanceof Error
        ? Promise.reject(listing)
        : Promise.resolve({
            exit: 0,
            stdout: listing.map((name) => `${name}\0`).join(""),
            stderr: "",
          });
    }

    return Promise.resolve({ exit: 0, stdout: "", stderr: "" });
  };

  return calls;
};

const putFiles = (f: RoundFixture, names: readonly string[]) => {
  for (const name of names) {
    const file = path.join(f.root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "content\n");
  }
};

const findingsOf = (
  ...items: readonly { defect: string; fix: string; locus?: string }[]
) =>
  JSON.stringify({
    status: "FINDINGS",
    findings: items.map((item) => ({
      impact: "degrades",
      trigger: "realistic",
      tag: "reliability",
      locus: item.locus ?? "§ Work",
      defect: item.defect,
      proposedFix: item.fix,
    })),
  });

/** Round 1 with one reviewer reporting `body`; every later reply is clean. */
const reviewOnce = async (f: RoundFixture, body: string) => {
  let first = true;
  script(f, (platform) => (first && platform === "agy" ? body : CLEAN));
  const result = await f.call();
  first = false;
  assert.equal(result.exit, 0, JSON.stringify(result.output));
};

const acceptWith = async (f: RoundFixture, id: string, fix: string) => {
  await f.add("ruling", {
    subject: `review:plan-work.plan:${id}`,
    ruling: "accepted",
    fix,
    rationale: "Fixed",
  });
};

const savedFindings = (f: RoundFixture, round: number) =>
  narrow(
    f.read(round, "findings.json"),
    withFields({
      findings: listOf(
        withFields({
          id: text,
          defect: text,
          proposedFix: text,
          alternateFixes: optional(listOf(text)),
        })
      ),
    })
  ).findings;

const numbered = (prefix: string, suffix: string, count = 13) =>
  Array.from(
    { length: count },
    (_unused, index) =>
      `${prefix}${String(index + 1).padStart(2, "0")}${suffix}`
  );

/** The lines a full review prompt renders after its `Inter-round diff:` line, up to the next section. */
const renderedPacket = (prompt: string) => {
  const from = prompt.slice(prompt.indexOf(SINCE));

  const section = from
    .slice(0, from.indexOf("\n### ", 1))
    .trimEnd()
    .split("\n");

  assert.match(section[1] ?? "", /^Inter-round diff: /u);

  return section.slice(2);
};

const changeInput = (f: RoundFixture) => {
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
};

const interDiffText = (f: RoundFixture) =>
  `\`${path.join(f.directory, "round-2", "inter-round.diff")}\` (unified diff of the governed text)`;

test("packet: a plan round 2 prompt lists changed citations, the check and accepted fix choices after the diff line", async () => {
  const f = await fixture();

  try {
    putFiles(f, ["src/git.ts", ".env"]);

    const calls = packetGit(
      f,
      "+Cites `src/git.ts:14-30`, `nowhere.ts` and `.env`.\n",
      ["src/git.ts", ".env"]
    );

    await reviewOnce(
      f,
      findingsOf(
        { defect: "Writes overwrite results", fix: "Isolate writes" },
        { defect: "Writes overwrite results", fix: "Queue the writes" },
        { defect: "Names drift", fix: "Rename them", locus: "§ Notes" }
      )
    );

    const saved = savedFindings(f, 1);

    const front = defined(
      saved.find((finding) => finding.defect === "Writes overwrite results")
    );

    const back = defined(
      saved.find((finding) => finding.defect === "Names drift")
    );

    assert.equal((front.alternateFixes ?? []).length, 1);
    await acceptWith(f, front.id, "alternative: use X");
    await acceptWith(f, back.id, "proposed");
    changeInput(f);
    const before = f.launches.length;
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));
    assert.ok(calls.some((argv) => argv.includes("ls-files")));

    const citations = [
      "Changed citations (readable and listed):",
      "- `src/git.ts:14-30`",
      "Citation check: 1 resolved, 1 unresolved, 1 withheld.",
      "- `nowhere.ts`: no match",
      "- `.env`: sensitive",
    ];

    // The proposed `back` choice has no entry, and Settled shows the whole defect of `front`.
    const expected = [
      ...citations,
      FIX_HEADER,
      [
        `- ${front.id}`,
        "  - Fix choice: alternative: use X",
        `  - Alternate fix: ${defined(front.alternateFixes?.[0])}`,
      ].join("\n"),
    ];

    assert.deepEqual(readRound(f, 2).interRound, {
      diff: interDiffText(f),
      accepted: [
        { id: front.id, locus: "§ Work" },
        { id: back.id, locus: "§ Notes" },
      ],
      citations,
      fixes: [
        {
          id: front.id,
          choice: "alternative: use X",
          defect: front.defect,
          alternates: front.alternateFixes,
        },
      ],
    });

    const delivered = promptsOf(f).slice(before);
    assert.ok(delivered.length > 0);

    for (const prompt of delivered) {
      assert.deepEqual(renderedPacket(prompt), expected.join("\n").split("\n"));
      assert.ok(
        prompt.includes(
          `${sinceStandard(interDiffText(f))}\n${expected.join("\n")}\n`
        )
      );
    }
  } finally {
    f.cleanup();
  }
});

test("packet: a plan round 2 neither lists nor counts a cited path the plan declares [NEW] and still reports an unplanned missing path", async () => {
  const f = await fixture();

  try {
    packetGit(f, "+Creates `src/work.ts:3`; cites `nowhere.ts`.\n", []);
    script(f, () => CLEAN);
    const firstRun = await f.call();
    assert.equal(firstRun.exit, 0);
    changeInput(f);
    const before = f.launches.length;
    const second = await f.call();
    assert.equal(second.exit, 0, JSON.stringify(second.output));

    const expected = [
      "Citation check: 0 resolved, 1 unresolved, 0 withheld.",
      "- `nowhere.ts`: no match",
    ];

    assert.deepEqual(readRound(f, 2).interRound?.citations, expected);

    for (const prompt of promptsOf(f).slice(before)) {
      assert.deepEqual(renderedPacket(prompt), expected);
      assert.doesNotMatch(prompt, /src\/work\.ts:3/u);
    }
  } finally {
    f.cleanup();
  }
});

test("a code round names both paths of a renamed file", async () => {
  const f = await fixture();

  try {
    roomy(f);
    const state = { feature: "feature-1" };

    rangeGit(f, state, {
      "main-id..feature-1": ["src/new.ts", "src/old.ts"],
      "main-id..feature-2": ["src/new.ts", "src/old.ts"],
      "feature-1..feature-2": ["src/new.ts", "src/old.ts"],
    });

    const { run } = f.deps;

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (argv, options) =>
      argv.includes("--name-only") && !argv.includes("--no-renames")
        ? Promise.resolve({ exit: 0, stdout: "src/new.ts\0", stderr: "" })
        : run(argv, options);

    script(f, () => report("src/new.ts:L3", "Retries never stop", "SHOULD"));

    for (const feature of ["feature-1", "feature-2"]) {
      state.feature = feature;
      const launched = f.launches.length;
      // oxlint-disable-next-line eslint/no-await-in-loop -- the second round needs the first
      const result = await f.call("code", "main..feature", "low");

      assert.equal(result.exit, 0, JSON.stringify(result.output));

      for (const prompt of promptsOf(f).slice(launched)) {
        assert.match(prompt, /changed paths: src\/new\.ts, src\/old\.ts/u);
      }
    }
  } finally {
    f.cleanup();
  }
});

test("packet: a code round 2 lists no files and no entry for a proposed fix choice", async () => {
  const f = await fixture();

  try {
    roomy(f);
    const state = { feature: "feature-1" };

    rangeGit(f, state, {
      "main-id..feature-1": ["src/a.ts"],
      "main-id..feature-2": ["src/b.ts"],
      "feature-1..feature-2": ["src/b.ts"],
    });

    const { run } = f.deps;
    const calls: string[][] = [];

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (argv, options) => {
      calls.push(argv);

      return run(argv, options);
    };

    script(f, () => report("src/a.ts:L3", "Retries never stop", "SHOULD"));
    const first = await f.call("code", "main..feature", "low");
    assert.equal(first.exit, 0, JSON.stringify(first.output));
    await f.add("ruling", {
      subject: `review:${narrow(first.value, withFields({ review: text })).review}:R1-F001`,
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
    state.feature = "feature-2";
    const before = f.launches.length;
    const second = await f.call("code", "main..feature", "low");
    assert.equal(second.exit, 0, JSON.stringify(second.output));

    const range = "`git diff feature-1 feature-2`";
    const delivered = promptsOf(f).slice(before);
    assert.ok(delivered.length > 0);

    for (const prompt of delivered) {
      assert.ok(prompt.includes(`${sinceStandard(range)}\n`), prompt);
      assert.doesNotMatch(prompt, /Changed citations|Citation check/u);
      assert.doesNotMatch(prompt, /Fixes that differ|Fix choice:/u);
    }

    assert.equal(
      calls.some((argv) => argv.includes("ls-files")),
      false
    );
  } finally {
    f.cleanup();
  }
});

// Git folds a rename into its new path unless the call turns renames off.
const renamed = (argv: string[], old: string, now: string) =>
  argv.includes("--no-renames") ? `${old}\0${now}\0` : `${now}\0`;

test("a code round lists both paths of a rename in its range and since the previous round", async () => {
  const f = await fixture();

  try {
    const state = { feature: "feature-1" };

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (argv) => {
      let stdout = "";

      if (argv[1] === "rev-parse") {
        stdout = argv.at(-1) === "feature^{commit}" ? state.feature : "main-id";
      } else if (argv[1] === "diff" && argv.includes("--name-only")) {
        stdout = argv.includes("main-id")
          ? renamed(argv, "src/old.ts", "src/new.ts")
          : renamed(argv, "src/new.ts", "src/newer.ts");
      }

      return Promise.resolve({ exit: 0, stdout, stderr: "" });
    };

    const scopeOf = async () => {
      const result = await f.call("code", "main..feature", "low");

      assert.equal(result.exit, 0, JSON.stringify(result.output));

      const { path: file } = narrow(result.value, withFields({ path: text }));

      return readJson(
        path.join(path.dirname(file), "round.json"),
        withFields({ scope: text })
      ).scope;
    };

    script(f, () => CLEAN);
    assert.match(
      await scopeOf(),
      /changed paths: src\/old\.ts, src\/new\.ts;/u
    );

    state.feature = "feature-2";
    assert.match(await scopeOf(), /src\/new\.ts, src\/newer\.ts/u);
  } finally {
    f.cleanup();
  }
});

test("packet: round 1 and a confirmation-only round store and render none", async () => {
  const f = await fixture();

  try {
    roomy(f);
    packetGit(f, DIFF, []);
    let phase = "finding";

    script(f, (platform, prompt) => {
      if (phase === "finding" && platform === "agy") {
        return replyOf(
          ["§ Work", "Concurrent writes overwrite captured results", "MUST"],
          ["§ Notes", "Naming could be clearer today", "CONSIDER"]
        );
      }

      const ids = [...prompt.matchAll(/Request ID: `(?<g3>[^`]+)`/gu)].map(
        (match) => defined(match[1])
      );

      return JSON.stringify({
        status: "CLEAN",
        findings: [],
        confirmations: ids.map((requestId) => ({
          requestId,
          decision: "agree",
          rationale: "Checked the captured isolation",
        })),
      });
    });
    const firstRun = await f.call();
    assert.equal(firstRun.exit, 0);
    assert.equal(readRound(f, 1).interRound, undefined);
    assert.ok(promptsOf(f).every((prompt) => !prompt.includes(SINCE)));
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "The captured implementation prevents this",
    });
    await acceptWith(f, "R1-F002", "proposed");
    phase = "later";
    const before = f.launches.length;
    const second = await f.call();
    assert.equal(second.exit, 0);
    assert.match(readRound(f, 2).scope, /\(confirmation-only\)/u);
    assert.equal(readRound(f, 2).mode, "confirmation");
    assert.deepEqual(Object.keys(readRound(f, 2).interRound ?? {}), [
      "diff",
      "accepted",
    ]);

    const delivered = promptsOf(f).slice(before);
    assert.ok(delivered.length > 0);

    for (const prompt of delivered) {
      assert.ok(prompt.includes(SINCE), prompt);
      assert.doesNotMatch(prompt, /Fixes that differ|Fix choice:/u);
    }
  } finally {
    f.cleanup();
  }
});

test("packet: a file listing failure omits the packet while the round completes", async () => {
  const f = await fixture();

  try {
    putFiles(f, ["src/git.ts"]);
    packetGit(f, "+Cites `src/git.ts:1`.\n", new Error("ls-files failed"));
    await reviewOnce(
      f,
      findingsOf({ defect: "Writes overwrite", fix: "Isolate" })
    );
    await acceptWith(f, "R1-F001", "proposed");
    changeInput(f);
    const before = f.launches.length;
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));

    assert.deepEqual(readRound(f, 2).interRound, {
      diff: interDiffText(f),
      accepted: [{ id: "R1-F001", locus: "§ Work" }],
    });

    const delivered = promptsOf(f).slice(before);
    assert.ok(delivered.length > 0);

    for (const prompt of delivered) {
      assert.deepEqual(renderedPacket(prompt), []);
    }
  } finally {
    f.cleanup();
  }
});

test("packet: a cited untracked env file is withheld by name and never resolved", async () => {
  const f = await fixture();

  try {
    putFiles(f, [".env"]);
    packetGit(f, "+Reads `.env`.\n", [".env"]);
    script(f, () => CLEAN);
    const firstRun = await f.call();
    assert.equal(firstRun.exit, 0);
    changeInput(f);
    const before = f.launches.length;
    const second = await f.call();
    assert.equal(second.exit, 0, JSON.stringify(second.output));

    const expected = [
      "Citation check: 0 resolved, 0 unresolved, 1 withheld.",
      "- `.env`: sensitive",
    ];

    assert.deepEqual(readRound(f, 2).interRound?.citations, expected);

    for (const prompt of promptsOf(f).slice(before)) {
      assert.deepEqual(renderedPacket(prompt), expected);
    }
  } finally {
    f.cleanup();
  }
});

test("packet bounds: each list shows 12 entries then a count and every line and entry stays within its byte cap", async () => {
  const f = await fixture();

  try {
    const resolved = numbered("src/r", ".ts");
    const sensitive = numbered("keys/k", ".pem");
    const longName = `lib/${"x".repeat(450)}.ts`;
    const missing = [longName, ...numbered("missing/m", ".ts", 12)];
    putFiles(f, [...resolved, ...sensitive]);

    const diff = [...resolved, ...missing, ...sensitive]
      .map((name) => `+See \`${name}:1\`.\n`)
      .join("");

    packetGit(f, diff, [...resolved, ...sensitive]);

    const longDefect = `${"A".repeat(600)}\n${"B".repeat(600)}`;

    const body = findingsOf(
      { defect: longDefect, fix: "Base fix" },
      ...["1", "2", "3", "4"].map((mark) => ({
        defect: longDefect,
        fix: `${mark.repeat(399)}z`,
      })),
      { defect: "Choice is blank", fix: "Blank base" },
      { defect: "Choice is blank", fix: "Blank alternate" },
      ...numbered("", "", 11).map((mark) => ({
        defect: `Plain defect ${mark}`,
        fix: `Plain fix ${mark}`,
        locus: `§ Part ${mark}`,
      }))
    );

    await reviewOnce(f, body);
    const saved = savedFindings(f, 1);

    const withAlternates = (defect: string) =>
      defined(
        saved.find(
          (finding) =>
            finding.defect.startsWith(defect) &&
            (finding.alternateFixes ?? []).length > 0
        )
      );

    const heavy = withAlternates("A");
    const blank = withAlternates("Choice is blank");
    const plain = saved.filter((finding) => finding.defect.startsWith("Plain"));
    assert.equal(plain.length, 11);
    assert.equal(defined(heavy.alternateFixes).length, 4);
    await acceptWith(f, heavy.id, "alternative: use the long form");
    await acceptWith(f, blank.id, "proposed");

    for (const finding of plain) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await acceptWith(f, finding.id, "alternative: plain form");
    }

    changeInput(f);
    const before = f.launches.length;
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));
    const prompt = defined(promptsOf(f).slice(before)[0]);
    const lines = renderedPacket(prompt);

    const count = (pattern: RegExp) =>
      lines.filter((line) => pattern.test(line)).length;

    assert.ok(
      lines.includes("Citation check: 13 resolved, 13 unresolved, 13 withheld.")
    );
    assert.equal(count(/^- `src\/r\d\d\.ts:1`$/u), 12);
    assert.equal(count(/^- `keys\/k\d\d\.pem`: sensitive$/u), 12);
    assert.equal(count(/^- `(?:lib|missing)\//u), 12);
    assert.equal(count(/^- \+1 more$/u), 4);

    // A citation line over 400 B renders clipped.
    const clipped = defined(lines.find((line) => line.startsWith("- `lib/")));
    assert.equal(bytes(clipped), 400);
    assert.ok(clipped.endsWith("…"));
    assert.ok(bytes(lines.join("\n")) < 40_000);

    const entries = lines
      .slice(lines.indexOf(FIX_HEADER) + 1)
      .join("\n")
      .split(/\n(?=- )/u);

    assert.equal(entries.length, 13);
    assert.equal(entries.at(-1), "- +1 more");
    assert.ok(entries.every((entry) => bytes(entry) <= 2048));

    const entryOf = (id: string) =>
      defined(entries.find((entry) => entry.startsWith(`- ${id}\n`)));

    // A proposed choice with an alternate renders the alternate only: no choice line, no defect.
    const blankLines = entryOf(blank.id).split("\n");
    assert.deepEqual(blankLines, [
      `- ${blank.id}`,
      "  - Alternate fix: Blank alternate",
    ]);

    // An alternative choice adds its one-line defect before the alternates, and the 2,048 B clip cuts only the tail.
    const heavyLines = entryOf(heavy.id).split("\n");
    assert.equal(
      heavyLines[1],
      "  - Fix choice: alternative: use the long form"
    );
    assert.ok(
      defined(heavyLines[2]).startsWith(`  - Defect: ${"A".repeat(600)} B`)
    );
    assert.ok(bytes(defined(heavyLines[2])) <= 1024);
    assert.ok(defined(heavyLines[2]).endsWith("…"));
    assert.match(defined(heavyLines[3]), /^ {2}- Alternate fix: /u);
    assert.ok(entryOf(heavy.id).endsWith("…"));
  } finally {
    f.cleanup();
  }
});

// SECTION: User decisions

let decisionKey = 0;

const escalate = async (
  f: RoundFixture,
  id: string,
  state: "open" | "resolved",
  summary: string,
  by: "user" | "orchestrator" | "tool",
  quote?: string
) =>
  await appendOne(
    f.session,
    {
      kind: "escalation",
      by,
      ...(!(quote === undefined) && { quote }),
      key: `decision-${(decisionKey += 1) - 1}`,
      data: { id, state, summary },
    },
    f.deps
  );

const decisionLine = (id: string, summary: string, quote: string) =>
  `- ${id} — user decision: ${summary} — quote: "${quote}"`;

const decisionLines = (prompt: string) =>
  prompt.split("\n").filter((line) => line.includes(" — user decision: "));

// NOTE: rendered rule text; a closed user decision must reach every re-review prompt.
const DECISION_CLOSED =
  "Listed user decisions are closed; re-raise one only with evidence that was not available when the user decided.";

test("accepted findings and user decisions persist across rounds", async () => {
  const f = await fixture();

  try {
    script(f, () => report());
    const callResult32 = await f.call();

    assert.equal(callResult32.exit, 0);
    await escalate(
      f,
      "ceiling:plan-work.plan:4",
      "resolved",
      "re-author: Keep the compact stdout line",
      "user",
      "approve"
    );
    await escalate(
      f,
      "ceiling:plan-other.plan:4",
      "resolved",
      "re-author: Other review",
      "user",
      "approve"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F001:g1",
      "resolved",
      "Keep the recurrence closed",
      "user",
      "keep"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F002:g1",
      "open",
      "Still open",
      "tool"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F003:g1",
      "resolved",
      "Orchestrator closed",
      "orchestrator"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F004:g1",
      "resolved",
      "Kept closed",
      "user",
      "keep"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F004:g1",
      "open",
      "Reopened",
      "tool"
    );
    await escalate(
      f,
      "coverage:plan-work.plan:claude",
      "resolved",
      "accept: claude[0]",
      "user",
      "accept"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F006:g1",
      "resolved",
      "Keep the superseded decision",
      "user",
      "yes"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F006:g1",
      "resolved",
      "superseded: target moved",
      "tool"
    );
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    const before = f.launches.length;
    const callResult33 = await f.call();

    assert.equal(callResult33.exit, 0);

    const expected = [
      decisionLine(
        "ceiling:plan-work.plan:4",
        "re-author: Keep the compact stdout line",
        "approve"
      ),
      decisionLine(
        "recurrence:plan-work.plan:R1-F001:g1",
        "Keep the recurrence closed",
        "keep"
      ),
      decisionLine(
        "coverage:plan-work.plan:claude",
        "accept: claude[0]",
        "accept"
      ),
      decisionLine(
        "recurrence:plan-work.plan:R1-F006:g1",
        "Keep the superseded decision",
        "yes"
      ),
    ];

    const prompts = promptsOf(f).slice(before);
    assert.ok(prompts.length > 0);

    for (const prompt of prompts) {
      assert.deepEqual(decisionLines(prompt), expected);
    }
  } finally {
    f.cleanup();
  }

  // a confirmation-only round lists the decisions with the closed sentence
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      let phase = "finding";
      script(f, (platform, prompt) => {
        const ids = [...prompt.matchAll(/Request ID: `(?<g4>[^`]+)`/gu)].map(
          (match) => defined(match[1])
        );

        if (phase === "finding" && platform === "agy") {
          return report(
            "§ Work",
            "Concurrent writes overwrite captured results",
            "MUST"
          );
        }

        return JSON.stringify({
          status: "CLEAN",
          findings: [],
          confirmations: ids.map((requestId) => ({
            requestId,
            decision: "agree",
            rationale: "Checked the captured isolation",
          })),
        });
      });
      const callResult34 = await f.call();

      assert.equal(callResult34.exit, 0);
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "rejected",
        rationale: "The captured implementation prevents this",
      });
      await escalate(
        f,
        "recurrence:plan-work.plan:R1-F002:g1",
        "resolved",
        "Keep the recurrence closed",
        "user",
        "keep"
      );
      phase = "confirmation";
      const before = f.launches.length;
      const callResult35 = await f.call();

      assert.equal(callResult35.exit, 0);
      assert.match(readRound(f, 2).scope, /\(confirmation-only\)/u);
      const prompts = promptsOf(f).slice(before);
      assert.ok(prompts.length > 0);

      for (const prompt of prompts) {
        assert.deepEqual(decisionLines(prompt), [
          decisionLine(
            "recurrence:plan-work.plan:R1-F002:g1",
            "Keep the recurrence closed",
            "keep"
          ),
        ]);
        assert.ok(prompt.includes(DECISION_CLOSED), prompt);
      }
    } finally {
      f.cleanup();
    }
  }

  // a re-entered round keeps the decisions recorded before its start
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      script(f, () => report());
      const callResult36 = await f.call();

      assert.equal(callResult36.exit, 0);
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      });
      await escalate(
        f,
        "recurrence:plan-work.plan:R1-F002:g1",
        "resolved",
        "Keep the recurrence closed",
        "user",
        "keep"
      );
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      script(f, () =>
        JSON.stringify({
          status: "BLOCKED",
          reason: "cannot read the artifact",
        })
      );
      const callResult37 = await f.call();

      assert.equal(callResult37.output.reason, "review-failed");
      const { startSeq } = readRound(f, 2);
      await escalate(
        f,
        "recurrence:plan-work.plan:R1-F003:g1",
        "resolved",
        "Recorded after the round started",
        "user",
        "late"
      );
      script(f, () => report());
      const before = f.launches.length;
      const callResult38 = await f.call();

      assert.equal(callResult38.exit, 0);
      assert.equal(readRound(f, 2).startSeq, startSeq);
      const prompts = promptsOf(f).slice(before);
      assert.ok(prompts.length > 0);

      for (const prompt of prompts) {
        assert.deepEqual(decisionLines(prompt), [
          decisionLine(
            "recurrence:plan-work.plan:R1-F002:g1",
            "Keep the recurrence closed",
            "keep"
          ),
        ]);
      }
    } finally {
      f.cleanup();
    }
  }
});
