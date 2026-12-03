import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { criterionStatuses } from "../../../skills/dispatch/scripts/toolkit/evidence.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { defined } from "../../helpers/guards.ts";
import {
  flag,
  jsonObject,
  listOf,
  narrow,
  optional,
  readJson,
  text,
  withFields,
} from "./helpers/json.ts";
import type { JsonObject } from "./helpers/json.ts";
import { sessionFixture, useMemoryAtomicWrite } from "./helpers/session.ts";

describe("toolkit CLI rulings contract", () => {
  test("plan and design ruling appends update only the matching findings section", async () => {
    const f = sessionFixture({ memory: true });
    const restoreAtomicWrite = useMemoryAtomicWrite();

    try {
      const spec = f.artifact(
        "mission.spec.md",
        "# Mission\n## Intent & Problem\nKeep work recoverable.\n"
      );

      const plan = f.artifact(
        "work.plan.md",
        "# Work\n\n## Review Findings & Resolutions\nPlan driver note.\n\n## Next\nPlan stays intact.\n"
      );

      const design = f.artifact(
        "strategy.design.md",
        "# Strategy\n\n## Review Findings & Resolutions\nDesign driver note.\n\n## Next\nDesign stays intact.\n"
      );

      const append = async (name: string, record: JsonObject) => {
        const file = path.join(f.root, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify(record));
        f.lines.length = 0;

        const exit = await main(
          ["ledger", "append", file, "--session", f.session],
          f.deps
        );

        const output = f.output();

        return {
          exit,
          output,
          value: readJson(defined(output.path), jsonObject),
        };
      };

      const relative = (file: string) =>
        path.relative(f.root, file).split(path.sep).join("/");

      await append("bind", {
        kind: "bind",
        by: "orchestrator",
        key: "bind",
        data: {
          spec: relative(spec),
          plan: relative(plan),
          design: relative(design),
        },
      });

      const seedRound = (review: string) => {
        const directory = path.join(
          f.session,
          ".state",
          "reviews",
          review,
          "round-1"
        );

        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(
          path.join(directory, "round.json"),
          JSON.stringify({ round: 1, generation: 1, cap: 2, roster: [] })
        );
        fs.writeFileSync(
          path.join(directory, "findings.json"),
          JSON.stringify({
            review,
            round: 1,
            findings: [{ id: "R1-F001", severity: "SHOULD" }],
          })
        );
      };

      const planReview = "plan-work.plan";
      seedRound(planReview);
      const designBefore = fs.readFileSync(design, "utf-8");

      const planResult = await append("plan-ruling", {
        kind: "ruling",
        by: "orchestrator",
        key: "plan-ruling",
        data: {
          subject: `review:${planReview}:R1-F001`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "Plan fix applied",
        },
      });

      assert.equal(planResult.exit, 0);
      assert.equal(
        planResult.value["findingsSection"],
        "updated",
        JSON.stringify(planResult.value)
      );
      assert.match(
        fs.readFileSync(plan, "utf-8"),
        /Round 1 \(plan-work\.plan\): 1 findings/u
      );
      assert.equal(fs.readFileSync(design, "utf-8"), designBefore);

      const planAfter = fs.readFileSync(plan, "utf-8");
      const designReview = "design-strategy.design";
      seedRound(designReview);

      const designResult = await append("design-ruling", {
        kind: "ruling",
        by: "orchestrator",
        key: "design-ruling",
        data: {
          subject: `review:${designReview}:R1-F001`,
          ruling: "deferred",
          rationale: "Design needs follow-up",
        },
      });

      assert.equal(designResult.exit, 0);
      assert.equal(designResult.value["findingsSection"], "updated");
      assert.match(
        fs.readFileSync(design, "utf-8"),
        /Round 1 \(design-strategy\.design\): 1 findings/u
      );
      assert.equal(fs.readFileSync(plan, "utf-8"), planAfter);
    } finally {
      restoreAtomicWrite();
      f.cleanup();
    }
  });

  test("deduped ruling retry refreshes a skipped findings section", async () => {
    const f = sessionFixture({ memory: true });
    const restoreAtomicWrite = useMemoryAtomicWrite();

    try {
      const spec = f.artifact(
        "mission.spec.md",
        "# Mission\n## Intent & Problem\nKeep work recoverable.\n"
      );

      const plan = f.artifact(
        "work.plan.md",
        "# Work\n\n## Review Findings & Resolutions\nDriver note.\n"
      );

      const append = async (record: JsonObject) => {
        const file = path.join(f.root, "ruling.json");
        fs.writeFileSync(file, JSON.stringify(record));
        f.lines.length = 0;

        const exit = await main(
          ["ledger", "append", file, "--session", f.session],
          f.deps
        );

        const output = f.output();

        return {
          exit,
          output,
          value: readJson(defined(output.path), jsonObject),
        };
      };

      const relative = (file: string) =>
        path.relative(f.root, file).split(path.sep).join("/");

      await append({
        kind: "bind",
        by: "orchestrator",
        key: "bind",
        data: { spec: relative(spec), plan: relative(plan) },
      });
      const review = "plan-work.plan";

      const directory = path.join(
        f.session,
        ".state",
        "reviews",
        review,
        "round-1"
      );

      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, "round.json"),
        JSON.stringify({ round: 1, generation: 1, cap: 2, roster: [] })
      );
      fs.writeFileSync(
        path.join(directory, "findings.json"),
        JSON.stringify({
          review,
          round: 1,
          findings: [{ id: "R1-F001", severity: "SHOULD" }],
        })
      );

      const ruling = {
        kind: "ruling",
        by: "orchestrator",
        key: "retry-ruling",
        data: {
          subject: `review:${review}:R1-F001`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "Repair completed",
        },
      };

      fs.rmSync(plan);
      const skipped = await append(ruling);
      assert.equal(skipped.exit, 0);
      assert.equal(skipped.value["findingsSection"], "skipped");
      assert.match(
        narrow(skipped.value["findingsSectionReason"], text),
        /read|missing|bound|ENOENT/iu
      );

      fs.writeFileSync(
        plan,
        "# Work\n\n## Review Findings & Resolutions\nDriver note.\n"
      );
      const retried = await append(ruling);
      assert.equal(retried.exit, 0);
      assert.equal(retried.value["deduped"], true);
      assert.equal(retried.value["findingsSection"], "updated");
      assert.match(
        fs.readFileSync(plan, "utf-8"),
        /Round 1 \(plan-work\.plan\): 1 findings/u
      );
    } finally {
      restoreAtomicWrite();
      f.cleanup();
    }
  });

  test("bind renders findings only after a completed review", async () => {
    // bind after a completed review renders its findings section
    {
      const f = sessionFixture({ memory: true });
      const restoreAtomicWrite = useMemoryAtomicWrite();

      try {
        f.artifact("mission.spec.md", "# Mission\n");

        const plan = f.artifact(
          "work.plan.md",
          "# Work\n\n## Review Findings & Resolutions\n*No reviews conducted yet.*\n"
        );

        const directory = path.join(
          f.session,
          ".state",
          "reviews",
          "plan-work.plan",
          "round-1"
        );

        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(
          path.join(directory, "round.json"),
          JSON.stringify({ round: 1, generation: 1, cap: 2, roster: [] })
        );
        fs.writeFileSync(
          path.join(directory, "findings.json"),
          JSON.stringify({
            review: "plan-work.plan",
            round: 1,
            findings: [{ id: "R1-F001", severity: "SHOULD" }],
          })
        );
        const file = path.join(f.root, "bind.json");
        fs.writeFileSync(
          file,
          JSON.stringify({
            kind: "bind",
            by: "orchestrator",
            key: "bind",
            data: { spec: "mission.spec.md", plan: "work.plan.md" },
          })
        );
        assert.equal(
          await main(
            ["ledger", "append", file, "--session", f.session],
            f.deps
          ),
          0
        );
        const value = readJson(defined(f.output().path), jsonObject);
        assert.equal(
          value["findingsSection"],
          "updated",
          JSON.stringify(value)
        );
        assert.match(
          fs.readFileSync(plan, "utf-8"),
          /Round 1 \(plan-work\.plan\): 1 findings/u
        );
      } finally {
        restoreAtomicWrite();
        f.cleanup();
      }
    }

    // bind before any review leaves the artifact unchanged
    {
      const f = sessionFixture({ memory: true });

      try {
        f.artifact("mission.spec.md", "# Mission\n");
        const source = "# Work\n\nNo findings section yet.\n";
        const plan = f.artifact("work.plan.md", source);
        const file = path.join(f.root, "bind.json");
        fs.writeFileSync(
          file,
          JSON.stringify({
            kind: "bind",
            by: "orchestrator",
            key: "bind",
            data: { spec: "mission.spec.md", plan: "work.plan.md" },
          })
        );
        assert.equal(
          await main(
            ["ledger", "append", file, "--session", f.session],
            f.deps
          ),
          0
        );
        const value = readJson(defined(f.output().path), jsonObject);
        assert.equal("findingsSection" in value, false);
        assert.equal(fs.readFileSync(plan, "utf-8"), source);
      } finally {
        f.cleanup();
      }
    }
  });
});

const REQ_SPEC =
  "# Spec\n## Requirements\n### REQ-1 — Works\n- Acceptance: works\n";

const INSPECT_PLAN = [
  "# Inspect fixture",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | Change a file | The file has the requested behavior. | none | SC1, SC2, SC3 |",
  "",
  "## Proposed Changes",
  "### T1 — Change a file",
  "#### [NEW] src/file.ts",
  "- Purpose: implements behavior.",
  "",
  "## Success Criteria",
  "- [SC1] Figures match",
  "  - Changes: src/file.ts",
  "  - Review: artifact: report.md; scenario: compare figures; pass: totals match",
  "  - Evidence: inspect",
  "- [SC2] Judgement reads well",
  "  - Changes: src/file.ts",
  "  - Review: artifact: report.md; scenario: read the tone; pass: it reads clearly",
  "  - Evidence: review",
  "- [SC3] File works",
  "  - Changes: src/file.ts",
  "  - Check: `node --test tests/file.test.ts`",
  "  - Evidence: check",
  "",
  "## Verification Plan",
  "### Automated Tests",
  "- `npm run lint`",
  "",
].join("\n");

const TREE = "c".repeat(40);

const rulingFixture = (options: { spec?: string; plan?: string } = {}) => {
  const f = sessionFixture({ memory: true });
  const spec = f.artifact("s.spec.md", options.spec ?? REQ_SPEC);
  const plan = f.artifact("p.plan.md", options.plan ?? INSPECT_PLAN);
  f.artifact("d.design.md", "# Design\n");
  let sequence = 0;

  const append = async (record: JsonObject) => {
    sequence += 1;
    const file = path.join(f.root, `ruling-${sequence}.json`);
    fs.writeFileSync(file, JSON.stringify(record));
    f.lines.length = 0;

    const exit = await main(
      ["ledger", "append", file, "--session", f.session],
      f.deps
    );

    const output = f.output();

    const value =
      output.path === null
        ? undefined
        : readJson(
            output.path,
            withFields({
              deduped: optional(flag),
              warnings: optional(listOf(text)),
            })
          );

    return { exit, output, value };
  };

  const bind = async (data?: JsonObject) =>
    await append({
      kind: "bind",
      by: "orchestrator",
      key: "bind",
      data: data ?? { spec: "s.spec.md", plan: "p.plan.md" },
    });

  const ruling = async (
    subject: string,
    value = "accepted",
    extra: JsonObject = {}
  ) =>
    await append({
      kind: "ruling",
      by: "orchestrator",
      key: `ruling-${sequence + 1}`,
      data: {
        subject,
        ruling: value,
        rationale: "Checked the artifacts",
        ...extra,
      },
    });

  const openIntegration = async () => {
    fs.mkdirSync(path.join(f.session, ".state", "worktrees", "integration"), {
      recursive: true,
    });

    return await append({
      kind: "integrate",
      by: "tool",
      data: {
        phase: "opened",
        path: ".state/worktrees/integration",
        branch: "dispatch/test/integration",
        base: "a".repeat(40),
        dest: { path: f.root, branch: "main" },
      },
    });
  };

  return { f, spec, plan, append, bind, ruling, openIntegration };
};

const INSPECTION_INPUT = {
  kind: "ruling",
  by: "orchestrator",
  key: "inspect-sc1",
  data: {
    subject: "inspection:SC1",
    ruling: "met",
    rationale: "Checked the artifacts",
  },
};

describe("deviation rulings", () => {
  test("a deviation ruling appends silently for a REQ of the bound spec", async () => {
    const { f, bind, ruling } = rulingFixture();

    try {
      await bind();
      const result = await ruling("deviation:REQ-1");
      assert.equal(result.exit, 0, result.output.summary);
      assert.equal(result.value?.warnings, undefined);
    } finally {
      f.cleanup();
    }
  });

  test("a deviation ruling for an unknown REQ appends with a warning", async () => {
    const { f, bind, ruling } = rulingFixture();

    try {
      await bind();
      const result = await ruling("deviation:REQ-9");
      assert.equal(result.exit, 0, result.output.summary);
      assert.match(
        result.value?.warnings?.join("\n") ?? "",
        /REQ-9.*absent from spec s\.spec\.md/u
      );
    } finally {
      f.cleanup();
    }
  });

  test("a deviation ruling warns when the spec cannot verify its REQ", async () => {
    // no bound spec
    {
      const { f, ruling } = rulingFixture();

      try {
        const result = await ruling("deviation:REQ-1");
        assert.equal(result.exit, 0, result.output.summary);
        assert.match(
          result.value?.warnings?.join("\n") ?? "",
          /no spec is bound/u
        );
      } finally {
        f.cleanup();
      }
    }

    // unreadable spec
    {
      const { f, spec, bind, ruling } = rulingFixture();

      try {
        await bind();
        fs.rmSync(spec);
        const result = await ruling("deviation:REQ-1");
        assert.equal(result.exit, 0, result.output.summary);
        assert.match(
          result.value?.warnings?.join("\n") ?? "",
          /spec s\.spec\.md cannot be read/u
        );
      } finally {
        f.cleanup();
      }
    }

    // spec without a REQ list
    {
      const { f, bind, ruling } = rulingFixture({ spec: "# Mission\n" });

      try {
        await bind();
        const result = await ruling("deviation:REQ-1");
        assert.equal(result.exit, 0, result.output.summary);
        assert.match(
          result.value?.warnings?.join("\n") ?? "",
          /no readable REQ list/u
        );
      } finally {
        f.cleanup();
      }
    }
  });

  test("a deviation ruling refuses a malformed subject or an outcome other than accepted", async () => {
    const { f, bind, ruling } = rulingFixture();

    try {
      await bind();

      for (const [subject, value] of [
        ["deviation:one", "accepted"],
        ["deviation:REQ-", "accepted"],
        ["deviation:REQ-1", "rejected"],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const result = await ruling(subject, value);
        assert.equal(
          result.output.reason,
          "invalid-record",
          `${subject} ${value}`
        );
      }

      assert.equal(
        foldLedger(f.session).records.filter((row) => row.kind === "ruling")
          .length,
        0
      );
    } finally {
      f.cleanup();
    }
  });
});

describe("inspection rulings", () => {
  test("an inspection ruling appends for an inspect criterion of the bound plan", async () => {
    const { f, bind, ruling } = rulingFixture();

    try {
      await bind();
      const result = await ruling("inspection:SC1", "met");
      assert.equal(result.exit, 0, result.output.summary);

      const stored = foldLedger(f.session).records.findLast(
        (row) => row.kind === "ruling"
      );

      assert.equal(defined(stored).data["subject"], "inspection:SC1");
    } finally {
      f.cleanup();
    }
  });

  test("an inspection ruling refuses a malformed subject or an outcome other than met", async () => {
    const { f, bind, ruling } = rulingFixture();

    try {
      await bind();

      for (const [subject, value] of [
        ["inspection:one", "met"],
        ["inspection:SC1", "accepted"],
        ["inspection:SC1", "unmet"],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const result = await ruling(subject, value);
        assert.equal(
          result.output.reason,
          "invalid-record",
          `${subject} ${value}`
        );
      }
    } finally {
      f.cleanup();
    }
  });

  test("an inspection ruling refuses a criterion the bound plan does not hold as inspect", async () => {
    const cases: {
      plan?: string;
      binding?: JsonObject | null;
      removePlan?: boolean;
      subject: string;
      message: RegExp;
    }[] = [
      {
        binding: null,
        subject: "inspection:SC1",
        message: /no plan is bound/u,
      },
      {
        binding: { spec: "s.spec.md", design: "d.design.md" },
        subject: "inspection:SC1",
        message: /no plan is bound/u,
      },
      {
        removePlan: true,
        subject: "inspection:SC1",
        message: /bound plan p\.plan\.md cannot be read/u,
      },
      {
        plan: "# Not a plan\n",
        subject: "inspection:SC1",
        message: /bound plan p\.plan\.md does not parse/u,
      },
      { subject: "inspection:SC9", message: /no criterion SC9/u },
      {
        subject: "inspection:SC2",
        message: /SC2 is Evidence: review, not inspect/u,
      },
      {
        subject: "inspection:SC3",
        message: /SC3 is Evidence: check, not inspect/u,
      },
    ];

    for (const item of cases) {
      const { f, plan, bind, ruling } = rulingFixture(
        item.plan === undefined ? {} : { plan: item.plan }
      );

      try {
        if (item.binding !== null) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          await bind(item.binding);
        }

        if (item.removePlan === true) {
          fs.rmSync(plan);
        }

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const result = await ruling(item.subject, "met");
        assert.equal(
          result.output.reason,
          "invalid-record",
          result.output.summary
        );
        assert.match(result.output.summary, item.message);
        assert.equal(
          foldLedger(f.session).records.some((row) => row.kind === "ruling"),
          false
        );
      } finally {
        f.cleanup();
      }
    }
  });

  test("an inspection ruling stores the integration head tree and retries deduplicate", async () => {
    const { f, bind, append, ruling, openIntegration } = rulingFixture();

    try {
      await bind();
      await openIntegration();

      const calls: string[][] = [];

      f.deps.run = async (argv) => {
        await Promise.resolve();
        calls.push(argv);

        return { exit: 0, stdout: `${TREE}\n`, stderr: "" };
      };

      const first = await ruling("inspection:SC1", "met", {
        tree: "d".repeat(40),
      });

      assert.equal(first.exit, 0, first.output.summary);
      assert.equal(first.value?.warnings, undefined);
      assert.deepEqual(
        calls.map((argv) => argv.slice(1)),
        [["rev-parse", "HEAD^{tree}"]]
      );

      const stored = defined(
        foldLedger(f.session).records.findLast((row) => row.kind === "ruling")
      );

      assert.equal(stored.data["tree"], TREE);
      assert.equal(stored.key, `ruling-3@${TREE}`);

      const retry = await append({
        kind: "ruling",
        by: "orchestrator",
        key: "ruling-3",
        data: {
          subject: "inspection:SC1",
          ruling: "met",
          rationale: "Checked the artifacts",
        },
      });

      assert.equal(retry.exit, 0, retry.output.summary);
      assert.equal(retry.value?.deduped, true);
    } finally {
      f.cleanup();
    }
  });

  test("the same inspection on a moved tree appends a new record that reads as inspected", async () => {
    const { f, bind, append, openIntegration } = rulingFixture();

    try {
      await bind();
      await openIntegration();

      let tree = TREE;

      f.deps.run = async () => {
        await Promise.resolve();

        return { exit: 0, stdout: `${tree}\n`, stderr: "" };
      };

      const first = await append(INSPECTION_INPUT);
      assert.equal(first.value?.deduped, false);

      const same = await append(INSPECTION_INPUT);
      assert.equal(same.value?.deduped, true);

      tree = "e".repeat(40);

      const moved = await append(INSPECTION_INPUT);
      assert.equal(moved.exit, 0, moved.output.summary);
      assert.equal(moved.value?.deduped, false);

      const rows = foldLedger(f.session).records.filter(
        (row) => row.kind === "ruling"
      );

      assert.deepEqual(
        rows.map((row) => row.data["tree"]),
        [TREE, tree]
      );

      const status = defined(
        criterionStatuses(
          foldLedger(f.session),
          [
            {
              criterion: "SC1",
              commands: [],
              commandDigest: "digest-inspect",
              evidenceClass: "inspect",
            },
          ],
          { headTree: tree, testedTree: tree }
        )[0]
      );

      assert.equal(status.state, "inspected");
    } finally {
      f.cleanup();
    }
  });

  test("an inspection ruling stores no tree and warns when Git cannot read the checkout", async () => {
    const { f, bind, append, openIntegration } = rulingFixture();

    try {
      await bind();
      await openIntegration();

      f.deps.run = async () => {
        await Promise.resolve();

        return { exit: 128, stdout: "", stderr: "fatal: not a git repository" };
      };

      const result = await append(INSPECTION_INPUT);
      assert.equal(result.exit, 0, result.output.summary);
      assert.match(
        result.value?.warnings?.join("\n") ?? "",
        /no readable integration checkout/u
      );

      const stored = defined(
        foldLedger(f.session).records.findLast((row) => row.kind === "ruling")
      );

      assert.equal("tree" in stored.data, false);
    } finally {
      f.cleanup();
    }
  });

  test("an inspection ruling without an open integration warns that it is not tree-bound", async () => {
    const { f, bind, ruling } = rulingFixture();

    try {
      await bind();
      const result = await ruling("inspection:SC1", "met");
      assert.equal(result.exit, 0, result.output.summary);
      assert.match(
        result.value?.warnings?.join("\n") ?? "",
        /no readable integration checkout/u
      );

      const stored = defined(
        foldLedger(f.session).records.findLast((row) => row.kind === "ruling")
      );

      assert.equal("tree" in stored.data, false);
    } finally {
      f.cleanup();
    }
  });

  test("a tree field on a ruling that is not an inspection is refused", async () => {
    const { f, bind, ruling } = rulingFixture();

    try {
      await bind();

      const result = await ruling("deviation:REQ-1", "accepted", {
        tree: TREE,
      });

      assert.equal(result.output.reason, "invalid-record");
      assert.match(result.output.summary, /data\.tree/u);
    } finally {
      f.cleanup();
    }
  });
});
