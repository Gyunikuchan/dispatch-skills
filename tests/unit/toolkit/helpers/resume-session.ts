import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { readManifest } from "../../../../skills/dispatch/scripts/lib/session.ts";
import { main } from "../../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  checks,
  loadPlan,
  taskSection,
} from "../../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { latest } from "../../../../skills/dispatch/scripts/toolkit/records.ts";
import { defined, jsonObject, readJson } from "../../../helpers/guards.ts";
import type { JsonObject } from "../../../helpers/guards.ts";
import { gitModel } from "./git-model.ts";
import { sessionFixture, skipLowApproval } from "./session.ts";

export const PLAN = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
  "| T2 | Other | Works | T1 | SC2 |",
  "",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements file.",
  "",
  "### T2 — Other",
  "#### [MODIFY] src/other.ts",
  "- Purpose: implements other.",
  "",
  "## Success Criteria",
  "",
  "- [SC1] File works",
  "- [SC2] Other works",
  "",
  "<details>",
  "<summary>Verification fields (2)</summary>",
  "",
  "- [SC1]",
  "  - Changes: src/file.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "- [SC2]",
  "  - Changes: src/other.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "",
  "</details>",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Automated Tests & Seams",
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
  "</details>",
  "",
].join("\n");

// The ledger kinds that need a caller-chosen key.
const KEYED = new Set(["bind", "level", "confirm"]);

const WORKTREES = ".state/worktrees";

// A session of PLAN whose integration and writer checkouts live in the Git model; each helper appends the records that the toolkit writes between two resumes.
export const resumeSession = async (
  source = PLAN,
  files: Record<string, string> = {},
  memory = true
) => {
  const f = sessionFixture({ memory });
  const git = gitModel([".scratch"]);
  f.deps.run = git.run;
  // The session runs at `low`, where plan approval is skipped only by config.
  skipLowApproval(f);
  fs.mkdirSync(path.join(f.root, "src"), { recursive: true });
  fs.writeFileSync(path.join(f.root, "src/file.ts"), "initial\n");
  fs.writeFileSync(path.join(f.root, "src/other.ts"), "initial other\n");
  f.artifact("work.spec.md", "mission");
  f.artifact("work.plan.md", source);

  for (const [file, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(f.root, file)), { recursive: true });
    fs.writeFileSync(path.join(f.root, file), body);
  }

  const base = git.commit(f.root);
  const integration = path.join(f.session, WORKTREES, "integration");

  const add = async (
    kind: string,
    data: JsonObject,
    by = "tool",
    quote?: string
  ) =>
    await appendRecords(
      f.session,
      {
        kind,
        by,
        data,
        ...(quote !== undefined && { quote }),
        ...(KEYED.has(kind) && { key: kind }),
      },
      f.deps
    );

  await add("bind", { spec: "work.spec.md", plan: "work.plan.md" });
  await add("level", { level: "low" }, "orchestrator");

  const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));
  await add("confirm", { spec: hashes.spec }, "user", "confirmed");

  const tree = async (cwd: string) => {
    const result = await git.run(["git", "rev-parse", "HEAD^{tree}"], { cwd });

    return result.stdout.trim();
  };

  const rows = () => foldLedger(f.session);

  const plan = () => loadPlan(rows(), readManifest(f.session));

  const state = {
    f,
    git,
    base,
    integration,
    add,
    tree,
    plan,
    open: async () => {
      git.worktree(integration, base);
      await add("integrate", {
        phase: "opened",
        path: `${WORKTREES}/integration`,
        branch: "dispatch/test/integration",
        base,
        dest: { path: f.root, branch: "main" },
      });
    },
    // Launch `task`; `checkedOut: false` leaves the recorded worktree absent.
    launch: async (task: string, launch = 1, checkedOut = true) => {
      const relative = `${WORKTREES}/${task}-${launch}`;
      const dir = path.join(f.session, relative);

      if (checkedOut) {
        git.worktree(dir, base);
      }

      await add("writer", {
        phase: "launched",
        task,
        path: relative,
        base: {
          commit: base,
          taskSection: taskSection(plan(), task),
          seq: rows().records.length,
        },
      });

      return dir;
    },
    finish: async (task: string, launch = 1) => {
      const dir = path.join(f.session, `${WORKTREES}/${task}-${launch}`);
      fs.writeFileSync(path.join(dir, "src/file.ts"), `${task} candidate\n`);
      const candidate = git.commit(dir, `${task} candidate`);

      await add("writer", { phase: "finished", task, launch, candidate });

      return candidate;
    },
    integrate: async (task: string, candidate: string) => {
      await add("integrate", { phase: "started", task, candidate });
      await add("integrate", {
        phase: "done",
        task,
        commit: git.commit(integration, `integrate ${task}`),
      });
    },
    // One evidence row per check of `criteria` (all checks by default), recorded at `at`.
    evidence: async (at: string, exit = 0, criteria?: string[]) => {
      for (const check of checks(plan())) {
        if (criteria && !criteria.includes(check.criterion)) {
          continue;
        }

        // oxlint-disable-next-line eslint/no-await-in-loop -- rows append in order.
        await add("evidence", {
          criterion: check.criterion,
          commandDigest: check.commandDigest,
          tree: at,
          clean: true,
          before: at,
          after: at,
          exit,
          path: `.state/evidence/${check.criterion}-${rows().records.length}.json`,
        });
      }
    },
    resume: async () => {
      f.lines.length = 0;
      assert.equal(
        await main(
          ["status", "show", "--resume", "--session", f.session],
          f.deps
        ),
        0
      );

      return readJson(defined(f.output().path), jsonObject);
    },
  };

  return state;
};

export type Session = Awaited<ReturnType<typeof resumeSession>>;
