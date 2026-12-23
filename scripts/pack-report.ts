import path from "node:path";

import {
  briefRenders,
  renderAll,
  toolkitValues,
  withBriefFixture,
} from "./brief-fixture.ts";
import type {
  BriefFixture,
  BriefFixtureOptions,
  BriefRender,
} from "./brief-fixture.ts";
import { BRIEF_GOLDEN_INPUTS as FIXTURE } from "./fixtures/brief-golden-inputs.ts";
import {
  REVIEW_PROMPT_INPUTS,
  REVIEW_PROMPT_PACKET,
} from "./fixtures/review-prompt-inputs.ts";

// SECTION: Packs

/** One actor pack, in report order. */
export interface Pack {
  label: string;
  /** Name of its render in `packRenders`. */
  render: string;
  /** Portable-byte ceiling; rendered bytes follow the temp path length, so no ceiling gates them. */
  limit?: number;
}

export interface PackRow {
  label: string;
  text: string;
  rendered: number;
  portable: number;
  limit?: number | undefined;
}

/** The only actor-pack byte ceilings: `--report` renders each row for the Claude host on win32 with diagnostics off and fails on growth. */
export const PACK_CEILINGS: readonly Pack[] = [
  // NOTE: the host render holds the cannot-launch fallback that moved here from `SKILL.md`, so every host reads it at start; the verifier lead bullet in the role list stays, and naming both writer tiers adds 11 bytes. The utility worker's allowance to run an `inspect` scenario's toolkit commands on a disposable session copy then raises it. The rule that names the session scratch folder for temporary files then raises it.
  { label: "host brief", limit: 5205, render: "host" },
  // NOTE: the brief embeds the rendered `writer` quality slice, and the bar states each rule in fewer words; a criterion is one line and the brief runs plan checks, not per-criterion fields, so the pack shrinks while it keeps every hard rule. The rule that a writer ends every process it started before any reply then raises it. The scratch-folder path in the write boundary then raises it.
  { label: "writer brief", limit: 8954, render: "writer" },
  // NOTE: the figure carries the design revision, inherited requirements, design context map lines and the structured `Parallel with` and `Conflicts with` fields; the shared rules text and quality slice are shorter, and the increment instructions state the parent-only record rule once. The utility worker's `inspect` scenario allowance in the embedded write boundaries then raises it. The scratch-folder rule in those write boundaries raises it again.
  {
    label: "increment orchestrator brief",
    limit: 6360,
    render: "child-orchestrator",
  },
  // NOTE: each map explorer brief names the reply fields once in a `Reply` section and reads the map hard limit from `MAP_HARD_LIMIT`; the startup-cost nesting rule and principle-based coverage hold no fixed shard floor. The map field note that an entry listing consumers cites the changed path beside them then raises both, because a writer brief quotes only entries that cite a path of its task.
  {
    label: "explorer brief (pre-spec map)",
    limit: 8143,
    render: "explorer-pre-spec",
  },
  { label: "explorer brief (scope map)", limit: 8952, render: "explorer-map" },
  // NOTE: the research explorer brief keeps one `Reply` section with the inline limit, the list of fields and the nesting rule, so no reply rule repeats elsewhere in the brief.
  {
    label: "explorer brief (research)",
    limit: 3221,
    render: "explorer-research",
  },
  // NOTE: `--solo` drops the nesting rules and the dispatch rules, so the pack stays below the explorer lead research brief.
  {
    label: "explorer brief (solo research)",
    limit: 1420,
    render: "explorer-research-solo",
  },
  // NOTE: the raise shows the test-name styles that the toolkit accepts for any language, so a worker makes no edit that the commit refuses; the reply is two counts, and the brief holds no criterion mapping. The scratch-folder path for temporary files then raises it.
  { label: "test-cleanup brief", limit: 5367, render: "test-cleanup" },
  // NOTE: the figure carries the run level, the proof-gap, concern-bar and parallel-launch rules, and the verifier quality lenses (reliability, security, compatibility, usability, proportionality and the tool-check skip); the template drops the verify types that those lenses now cover. The host verifications rule, which tells the lead to find, run and report them, then raises it.
  { label: "verifier brief", limit: 8901, render: "verifier" },
  // NOTE: the lite brief reads the fix-bar, proportionality and evidence bullets by anchor from the shorter quality bar, and the objective and the reading bound state each rule once, with the reply kinds in one list.
  { label: "fix-review-lite brief", limit: 3725, render: "fix-review-lite" },
  // NOTE: each review prompt carries the fixture's small diff packet and one sentence that says how to read it; a real packet varies with the change and has its own 12,288 B runtime cap.
  // NOTE: the fixture renders no cleanup record, so a real render adds the 133-byte cleanup-commit line with a 12-hex commit and its 2-byte blank-line separator. The sentence that names the `BLOCKED` reply then raises it.
  { label: "review prompt (code)", limit: 13_761, render: "review-code" },
  // NOTE: the shared frame states one inspection principle (judge from the spec and code first, then check callers and requirements at source) and one read-only sentence, and no round-1 prompt asks for an expected-change list. The plan slice carries only the test rules that apply to a plan, so it drops the test-pruning rules and a path that a reviewer cannot open. The sentence that names the `BLOCKED` reply then raises it.
  { label: "review prompt (plan)", limit: 13_217, render: "review-plan" },
  // NOTE: a native slot reads no `[DEADLINE]` line, so its prompt drops the platform-delegate deadline sentence. The sentence that names the `BLOCKED` reply then raises it.
  {
    label: "review prompt (plan, native slot)",
    limit: 13_069,
    render: "review-plan-native",
  },
  // NOTE: the design prompt keeps the limits on `Form` (form only, never over correctness or security), on the live-disable check (risky live changes only) and on portability (supported platforms only), which it has no other cut to offset. The sentence that names the `BLOCKED` reply then raises it.
  { label: "review prompt (design)", limit: 11_588, render: "review-design" },
  { label: "delegate prompt", render: "delegate" },
];

/** The options of the throwaway fixture that a caller may set. */
export type PackFixtureOptions = Pick<
  BriefFixtureOptions,
  "fixtureParent" | "run"
>;

// SECTION: Renders

/** Names the fixed inputs of every pack row. */
export const fixtureIdentity = () =>
  `Fixture: host ${FIXTURE.host} · level ${FIXTURE.level} · fixed config · os ${FIXTURE.hostOs} (dispatch-rules render)`;

/** The shared renders plus the pre-spec explorer map, the solo research explorer and the native plan review. */
const packRenders = (fixture: BriefFixture): BriefRender[] => {
  const { layout, kit, brief } = fixture;
  const { objective, questions, preSpecMapFile } = FIXTURE.explorer;

  return [
    ...briefRenders(fixture),
    {
      name: "explorer-pre-spec",
      worktree: layout.integration,
      render: async () =>
        await brief(
          [
            "brief",
            "explorer",
            ...toolkitValues({
              objective,
              questions,
              outputPath: path.join(layout.repo, preSpecMapFile),
            }),
          ],
          "briefPath"
        ),
    },
    {
      name: "explorer-research-solo",
      worktree: layout.integration,
      render: async () =>
        await brief(
          [
            "brief",
            "explorer",
            ...toolkitValues({ objective, questions }),
            "--solo",
          ],
          "briefPath"
        ),
    },
    {
      name: "review-plan-native",
      worktree: layout.integration,
      render: () =>
        kit.prompts.reviewPrompt("plan", {
          skillRoot: layout.skillRoot,
          spec: {
            path: layout.specPath,
            hash:
              kit.ledger.currentHashes(layout.repo, { spec: FIXTURE.specFile })
                .spec ?? "",
          },
          artifact: layout.planPath,
          scope: REVIEW_PROMPT_INPUTS.plan["Review Scope"] ?? "",
          round: 1,
          native: true,
          diffPacket: REVIEW_PROMPT_PACKET,
        }),
    },
  ];
};

/** Renders the packs in a throwaway fixture session and removes it, even when a render fails. */
export const renderPackRows = async (
  options: PackFixtureOptions = {},
  packs: readonly Pack[] = PACK_CEILINGS
): Promise<PackRow[]> =>
  await withBriefFixture(
    {
      ...options,
      skillRoot: path.join(import.meta.dirname, "../skills/dispatch"),
      diagnostics: false,
    },
    async (fixture) => {
      const renders = packRenders(fixture);

      const rendered = await renderAll(
        fixture,
        packs.flatMap(({ label, render }) =>
          renders
            .filter(({ name }) => name === render)
            .map((entry) => ({ ...entry, name: label }))
        )
      );

      return rendered.map(({ name, text, portable }) => ({
        label: name,
        text,
        rendered: Buffer.byteLength(text),
        portable: Buffer.byteLength(portable),
        limit: packs.find(({ label }) => label === name)?.limit,
      }));
    }
  );

// SECTION: Report

/** One message per pack above its ceiling. */
export const packErrors = (rows: readonly PackRow[]) =>
  rows.flatMap(({ label, portable, limit }) =>
    limit !== undefined && portable > limit
      ? [`${label} grew to ${portable} portable bytes above ceiling ${limit}`]
      : []
  );

export const packLines = (rows: readonly PackRow[]) =>
  rows.map(
    ({ label, rendered, portable }) =>
      `${label}: ${rendered} rendered, ${portable} portable`
  );
