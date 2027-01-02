import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { appendOne } from "../../helpers/append-one.ts";
import { gitId } from "../../helpers/git-id.ts";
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
import { scriptDelegate } from "../../helpers/reporting-delegate.ts";
import {
  CLEAN,
  fixture,
  report,
  requestIds,
  confirmReply,
  reviewConfig,
} from "../../helpers/review-fixture.ts";
import type { ReviewFixture } from "../../helpers/review-fixture.ts";
import { findingsJsonOf } from "../../helpers/session-results.ts";
import {
  readRound,
  readFindings,
  promptsOf,
  rangeGit,
  replyOf,
  bytes,
} from "./helpers/review-rounds.ts";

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

const diffGit = (
  f: ReviewFixture,
  result: { exit: number; stdout: string }
) => {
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

test("a plan round omits the inter-round diff pointer when the inline packet is complete and keeps the file on disk", async () => {
  const f = await fixture();

  const patch = [
    "diff --git a/x b/x",
    "--- a/x",
    "+++ b/x",
    "@@ -1 +1 @@",
    "-Original body.",
    "+Changed body.",
    "",
  ].join("\n");

  diffGit(f, { exit: 1, stdout: patch });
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
  const later = promptsOf(f).slice(before);
  assert.ok(later.length > 0);

  for (const prompt of later) {
    assert.ok(!prompt.includes(SINCE), prompt);
    assert.ok(!prompt.includes("inter-round.diff"), prompt);
    assert.ok(!prompt.includes("read omitted parts"), prompt);
    assert.ok(prompt.includes("+Changed body."), prompt);
    assert.doesNotMatch(prompt, /Check these accepted-finding loci/u);
    assert.doesNotMatch(
      prompt,
      /No accepted findings since the previous round/u
    );
    assert.match(
      prompt,
      /^- R1-F001 § Work: [^\n]+ — accepted \(new\): [^\n]+$/mu
    );
  }

  assert.equal(fs.readFileSync(file, "utf-8"), patch);
  assert.deepEqual(readRound(f, 2).interRound, {
    accepted: [{ id: "R1-F001", locus: "§ Work" }],
  });
  assert.equal(readRound(f, 1).interRound, undefined);
});

test("a truncated plan round 2 prompt keeps both the truncated diff packet and the inter-round diff pointer", async () => {
  const f = await fixture();

  const patch = [
    "diff --git a/x b/x",
    "--- a/x",
    "+++ b/x",
    "@@ -1 +1 @@",
    "-old",
    `+${"x".repeat(7000)}`,
    "@@ -20 +20 @@",
    "-old",
    `+${"y".repeat(7000)}`,
    "",
  ].join("\n");

  diffGit(f, { exit: 1, stdout: patch });
  const firstCall = await f.call();
  assert.equal(firstCall.exit, 0);
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    fix: "proposed",
    rationale: "Fixed",
  });
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  const before = f.launches.length;
  const secondCall = await f.call();
  assert.equal(secondCall.exit, 0);

  const file = path.join(f.directory, "round-2", "inter-round.diff");
  const diff = `\`${file}\` (unified diff of the governed text)`;
  assert.equal(fs.readFileSync(file, "utf-8"), patch);
  assert.equal(readRound(f, 2).interRound?.diff, diff);

  for (const prompt of promptsOf(f).slice(before)) {
    assert.ok(prompt.includes(`${sinceStandard(diff)}\n`), prompt);
    assert.match(prompt, /read omitted parts in the inter-round diff/u);
    assert.match(prompt, /omitted by the size cap/u);
  }
});

test("a sensitive-named document round 2 prompt retains the inter-round diff pointer", async () => {
  const f = await fixture(false);

  const plan = f.artifact(".env.plan.md", fs.readFileSync(f.plan, "utf-8"));
  f.artifact(
    ".env.plan.context.md",
    fs.readFileSync(path.join(f.root, "work.plan.context.md"), "utf-8")
  );
  await f.add("bind", { spec: "mission.spec.md", plan: ".env.plan.md" });

  const patch = [
    "diff --git a/x b/x",
    "--- a/x",
    "+++ b/x",
    "@@ -1 +1 @@",
    "-secret-old",
    "+secret-new",
    "",
  ].join("\n");

  diffGit(f, { exit: 1, stdout: patch });
  const firstCall = await f.call("plan", plan);
  assert.equal(firstCall.exit, 0);
  await f.add("ruling", {
    subject: "review:plan-.env.plan:R1-F001",
    ruling: "accepted",
    fix: "proposed",
    rationale: "Fixed",
  });
  fs.appendFileSync(plan, "\n## Fix\nChanged.\n");
  const before = f.launches.length;
  const secondCall = await f.call("plan", plan);
  assert.equal(secondCall.exit, 0);

  const reviewDir = path.join(f.session, ".state", "reviews", "plan-.env.plan");
  const file = path.join(reviewDir, "round-2", "inter-round.diff");
  const diff = `\`${file}\` (unified diff of the governed text)`;
  assert.equal(fs.readFileSync(file, "utf-8"), patch);

  const round2 = readJson(
    path.join(reviewDir, "round-2", "round.json"),
    withFields({ interRound: optional(withFields({ diff: optional(text) })) })
  );

  assert.equal(round2.interRound?.diff, diff);

  for (const prompt of promptsOf(f).slice(before)) {
    assert.ok(prompt.includes(`${sinceStandard(diff)}\n`), prompt);
    assert.match(prompt, /1 sensitive path\(s\) omitted/u);
    assert.ok(!prompt.includes("secret-new"), prompt);
  }
});

test("a code round names the head range and equal heads state no change", async () => {
  const f = await fixture();

  reviewConfig(f, { code: { rounds: 6 } });
  const state = { feature: gitId("feature-1") };
  rangeGit(f, state, {
    [`${gitId("main-id")}..${gitId("feature-1")}`]: ["src/a.ts"],
    [`${gitId("main-id")}..${gitId("feature-2")}`]: ["src/b.ts"],
    [`${gitId("feature-1")}..${gitId("feature-2")}`]: ["src/b.ts"],
  });
  scriptDelegate(f, () =>
    report("src/a.ts:L3", "Retries never stop", "SHOULD")
  );
  const first = await f.call("code", "main..feature", "low");
  assert.equal(first.exit, 0, JSON.stringify(first.output));
  await f.add("ruling", {
    subject: `review:${narrow(first.value, withFields({ review: text })).review}:R1-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Fixed",
  });
  state.feature = gitId("feature-2");
  const launched = f.launches.length;
  const second = await f.call("code", "main..feature", "low");
  assert.equal(second.exit, 0, JSON.stringify(second.output));

  const roundOf = (round: number) =>
    readJson(
      path.join(
        path.dirname(path.dirname(findingsJsonOf(f.session, second.value))),
        `round-${round}`,
        "round.json"
      ),
      withFields({ interRound: optional(jsonObject) })
    );

  assert.deepEqual(roundOf(2).interRound, {
    diff: `\`git diff ${gitId("feature-1")} ${gitId("feature-2")}\``,
    accepted: [{ id: "R1-F001", locus: "src/a.ts:L3" }],
  });

  const delivered = promptsOf(f).slice(launched);

  assert.ok(delivered.length > 0);

  for (const prompt of delivered) {
    assert.doesNotMatch(prompt, /Changed citations|Citation check/u);
    assert.doesNotMatch(prompt, /Fixes that differ|Fix choice:/u);
    assert.ok(
      prompt.includes(
        `${sinceStandard(`\`git diff ${gitId("feature-1")} ${gitId("feature-2")}\``)}\n`
      ) && prompt.includes("— accepted (new)"),
      prompt
    );
  }

  await f.add("ruling", {
    subject: `review:${narrow(first.value, withFields({ review: text })).review}:R2-F001`,
    ruling: "deferred",
    rationale: "Later",
  });
  const third = await f.call("code", "main..feature", "low");
  assert.equal(third.exit, 0, JSON.stringify(third.output));
  assert.equal(roundOf(3).interRound?.["diff"], UNCHANGED_TARGET);
});

test("a confirmation-only prompt keeps the accepted list and leaves the review window where it was", async () => {
  const f = await fixture();

  reviewConfig(f, { plan: { rounds: 6 } });
  diffGit(f, { exit: 1, stdout: DIFF });
  let phase = "finding";
  scriptDelegate(f, (platform, request) => {
    if (phase === "finding" && platform === "agy") {
      return replyOf(
        ["§ Work", "Concurrent writes overwrite captured results", "MUST"],
        ["§ Notes", "Naming could be clearer today", "CONSIDER"]
      );
    }

    return confirmReply(requestIds(request));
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
        /^- R1-F002 § Notes: [^\n]+ — accepted \(new\): [^\n]+$/mu.test(prompt)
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
});

test("a rerun round keeps its label and receives the inter-round block", async () => {
  const f = await fixture();

  scriptDelegate(f, () => CLEAN);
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
});

test("a rerun after an all-failed round diffs against that round", async () => {
  const f = await fixture();

  diffGit(f, { exit: 1, stdout: DIFF });
  scriptDelegate(f, () =>
    JSON.stringify({
      status: "BLOCKED",
      reason: "cannot read the artifact",
    })
  );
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
  scriptDelegate(f, () => CLEAN);
  const callResult29 = await f.call();

  assert.equal(callResult29.exit, 0, JSON.stringify(callResult29.output));
  const file = path.join(f.directory, "round-2", "inter-round.diff");
  assert.deepEqual(readRound(f, 2).interRound, {
    accepted: [],
  });
  assert.equal(fs.readFileSync(file, "utf-8"), DIFF);
});

test("a failed diff or a missing input leaves the inter-round diff unavailable", async () => {
  const cases: [string, (f: ReviewFixture) => void][] = [
    ["spawn failure", () => {}],
    [
      "git error",
      (f) => {
        diffGit(f, { exit: 128, stdout: "" });
      },
    ],
    [
      "exit 1 with no output",
      (f) => {
        diffGit(f, { exit: 1, stdout: "" });
      },
    ],
    [
      "missing governed input",
      (f) => {
        diffGit(f, { exit: 1, stdout: DIFF });
        fs.rmSync(path.join(f.directory, "round-1.input.md"));
      },
    ],
  ];

  for (const [name, arrange] of cases) {
    const f = await fixture();

    scriptDelegate(f, () => CLEAN);
    const callResult30 = await f.call();

    assert.equal(callResult30.exit, 0);
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    arrange(f);
    const before = f.launches.length;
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
  }
});

// SECTION: Round-2+ packet

const packetGit = (
  f: ReviewFixture,
  diff: string,
  listing: readonly string[] | Error
) => {
  f.deps.run = (argv) => {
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
};

const putFiles = (f: ReviewFixture, names: readonly string[]) => {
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

const reviewOnce = async (f: ReviewFixture, body: string) => {
  let first = true;
  scriptDelegate(f, (platform) => (first && platform === "agy" ? body : CLEAN));
  const result = await f.call();
  first = false;
  assert.equal(result.exit, 0, JSON.stringify(result.output));
};

const acceptWith = async (f: ReviewFixture, id: string, fix: string) => {
  await f.add("ruling", {
    subject: `review:plan-work.plan:${id}`,
    ruling: "accepted",
    fix,
    rationale: "Fixed",
  });
};

const savedFindings = (f: ReviewFixture, round: number) =>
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

/** The lines a full review prompt renders inside its `### Since the previous round` block, omitting an optional `Inter-round diff:` line. */
const renderedPacket = (prompt: string) => {
  const at = prompt.indexOf(SINCE);

  if (at === -1) {
    return [];
  }

  const from = prompt.slice(at);

  const section = from
    .slice(0, from.indexOf("\n### ", 1))
    .trimEnd()
    .split("\n");

  const start = (section[1] ?? "").startsWith("Inter-round diff: ") ? 2 : 1;

  return section.slice(start);
};

const changeInput = (f: ReviewFixture) => {
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
};

test("packet: a plan round 2 prompt lists changed citations, the check and accepted fix choices after the diff line", async () => {
  const f = await fixture();

  putFiles(f, ["src/git.ts", ".env"]);

  packetGit(f, "+Cites `src/git.ts:14-30`, `nowhere.ts` and `.env`.\n", [
    "src/git.ts",
    ".env",
  ]);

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
    assert.ok(prompt.includes(`${SINCE}\n${expected.join("\n")}\n`));
    assert.doesNotMatch(prompt, /Inter-round diff:/u);
  }
});

test("packet: a plan round 2 neither lists nor counts a cited path the plan declares [NEW] and still reports an unplanned missing path", async () => {
  const f = await fixture();

  packetGit(f, "+Creates `src/work.ts:3`; cites `nowhere.ts`.\n", []);
  scriptDelegate(f, () => CLEAN);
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
});

// Git folds a rename into its new path unless the call turns renames off.
const renamed = (argv: string[], old: string, now: string) =>
  argv.includes("--no-renames") ? `${old}\0${now}\0` : `${now}\0`;

test("a code round lists both paths of a rename in its range and since the previous round", async () => {
  const f = await fixture();

  const state = { feature: gitId("feature-1") };

  f.deps.run = (argv) => {
    let stdout = "";

    if (argv[1] === "rev-parse") {
      stdout =
        argv.at(-1) === "feature^{commit}" ? state.feature : gitId("main-id");
    } else if (argv[1] === "diff" && argv.includes("--name-only")) {
      stdout = argv.includes(gitId("main-id"))
        ? renamed(argv, "src/old.ts", "src/new.ts")
        : renamed(argv, "src/new.ts", "src/newer.ts");
    }

    return Promise.resolve({ exit: 0, stdout, stderr: "" });
  };

  const scopeOf = async () => {
    const result = await f.call("code", "main..feature", "low");

    assert.equal(result.exit, 0, JSON.stringify(result.output));

    const file = findingsJsonOf(f.session, result.value);

    return readJson(
      path.join(path.dirname(file), "round.json"),
      withFields({ scope: text })
    ).scope;
  };

  scriptDelegate(f, () => CLEAN);
  assert.match(await scopeOf(), /changed paths: src\/old\.ts, src\/new\.ts;/u);

  state.feature = gitId("feature-2");
  assert.match(await scopeOf(), /src\/new\.ts, src\/newer\.ts/u);
});

test("packet: a file listing failure omits the packet while the round completes", async () => {
  const f = await fixture();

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
    accepted: [{ id: "R1-F001", locus: "§ Work" }],
  });

  const delivered = promptsOf(f).slice(before);
  assert.ok(delivered.length > 0);

  for (const prompt of delivered) {
    assert.deepEqual(renderedPacket(prompt), []);
    assert.ok(!prompt.includes(SINCE), prompt);
  }
});

test("packet bounds: each list shows 12 entries then a count and every line and entry stays within its byte cap", async () => {
  const f = await fixture();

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

  const blankLines = entryOf(blank.id).split("\n");
  assert.deepEqual(blankLines, [
    `- ${blank.id}`,
    "  - Alternate fix: Blank alternate",
  ]);

  // The entry clip cuts only the tail.
  const heavyLines = entryOf(heavy.id).split("\n");
  assert.equal(heavyLines[1], "  - Fix choice: alternative: use the long form");
  assert.ok(
    defined(heavyLines[2]).startsWith(`  - Defect: ${"A".repeat(600)} B`)
  );
  assert.ok(bytes(defined(heavyLines[2])) <= 1024);
  assert.ok(defined(heavyLines[2]).endsWith("…"));
  assert.match(defined(heavyLines[3]), /^ {2}- Alternate fix: /u);
  assert.ok(entryOf(heavy.id).endsWith("…"));
});

// SECTION: User decisions

let decisionKey = 0;

const escalate = async (
  f: ReviewFixture,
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

test("accepted findings and user decisions persist across rounds", async () => {
  const f = await fixture();

  scriptDelegate(f, () => report());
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
});

test("a confirmation-only round lists the decisions with the closed sentence", async () => {
  const f = await fixture();

  let phase = "finding";
  scriptDelegate(f, (platform, request) => {
    if (phase === "finding" && platform === "agy") {
      return report(
        "§ Work",
        "Concurrent writes overwrite captured results",
        "MUST"
      );
    }

    return confirmReply(requestIds(request));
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
  }
});

test("a re-entered round keeps the decisions recorded before its start", async () => {
  const f = await fixture();

  scriptDelegate(f, () => report());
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
  scriptDelegate(f, () =>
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
  scriptDelegate(f, () => report());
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
});
