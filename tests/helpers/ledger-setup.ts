import { readManifest } from "../../skills/dispatch/scripts/lib/session.ts";
import type { CliDeps } from "../../skills/dispatch/scripts/toolkit/handler.ts";
import {
  currentHashes,
  foldLedger,
} from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { loadPlan } from "../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { binding } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { appendOne } from "./append-one.ts";
import type { JsonObject } from "./guards.ts";

/** What a ledger append needs of a session fixture. */
interface Session {
  session: string;
  deps: CliDeps;
}

// SECTION: Artifacts and approvals

/** Appends a decision under a key that no earlier decision holds, so an equal later one is a new record. */
const decide = async (
  { session, deps }: Session,
  kind: "bind" | "level" | "confirm" | "approval",
  data: JsonObject,
  quote?: string
) =>
  await appendOne(
    session,
    {
      kind,
      key: `${kind}:${foldLedger(session).lastSeq}`,
      by: quote === undefined ? "orchestrator" : "user",
      data,
      ...(quote !== undefined && { quote }),
    },
    deps
  );

const boundHashes = ({ session }: Session) =>
  currentHashes(
    readManifest(session).repositoryRoot,
    binding(foldLedger(session))
  );

/** Binds the artifacts at `paths`, relative to the repository root. */
export const recordBound = async (
  f: Session,
  paths: { spec?: string; plan?: string; design?: string }
) => await decide(f, "bind", paths);

export const recordLevel = async (f: Session, level: string) =>
  await decide(f, "level", { level });

/** Records that the user confirmed the bound spec as it stands. */
export const recordConfirmed = async (f: Session) =>
  await decide(f, "confirm", { spec: boundHashes(f).spec }, "confirmed");

/** Records that the user approved every bound artifact as it stands. */
export const recordApproved = async (f: Session) =>
  await decide(f, "approval", { ...boundHashes(f) }, "approved");

// SECTION: Integration

export const INTEGRATION_PATH = ".state/worktrees/integration";

export const INTEGRATION_BRANCH = "dispatch/test/integration";

/** The data of the record that opens the integration of the repository `root` at `base`. */
export const openedIntegration = (root: string, base: string) => ({
  phase: "opened" as const,
  path: INTEGRATION_PATH,
  branch: INTEGRATION_BRANCH,
  base,
  dest: { path: root, branch: "main" },
});

/** Records that integration as opened. */
export const recordOpened = async (
  f: Session & { root: string },
  base: string
) =>
  await appendOne(
    f.session,
    { kind: "integrate", by: "tool", data: openedIntegration(f.root, base) },
    f.deps
  );

// SECTION: Check evidence

/** The data of one clean pass of `command` on `tree`; `over` replaces fields. */
export const checkEvidence = (
  command: string,
  tree: string,
  over: JsonObject = {}
) => ({
  command,
  tree,
  clean: true,
  before: tree,
  after: tree,
  exit: 0,
  path: ".state/evidence/run-0.json",
  ...over,
});

/** Records one run of each plan command on `tree` in plan order, and returns the evidence path of each; `exits` gives a command its failing exit, and `run` names the evidence files so an equal later run is a new record. */
export const recordPlanChecks = async (
  f: Session,
  tree: string,
  {
    run = "run",
    exits = {},
    commands,
  }: {
    run?: string;
    exits?: Record<string, number>;
    commands?: readonly string[];
  } = {}
) => {
  const plan = loadPlan(foldLedger(f.session), readManifest(f.session));
  const paths = new Map<string, string>();

  for (const [index, command] of plan.checks.entries()) {
    if (commands !== undefined && !commands.includes(command)) {
      continue;
    }

    const file = `.state/evidence/${run}-${index}.json`;

    const data = checkEvidence(command, tree, {
      exit: exits[command] ?? 0,
      path: file,
    });

    // oxlint-disable-next-line eslint/no-await-in-loop -- one ledger keeps one append order
    await appendOne(f.session, { kind: "evidence", by: "tool", data }, f.deps);
    paths.set(command, file);
  }

  return paths;
};
