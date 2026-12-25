import path from "node:path";

import {
  briefRenders,
  renderAll,
  reviewRender,
  toolkitValues,
  withBriefFixture,
} from "./brief-fixture.ts";
import type {
  BriefFixture,
  BriefFixtureOptions,
  BriefRender,
} from "./brief-fixture.ts";
import { BRIEF_GOLDEN_INPUTS as FIXTURE } from "./fixtures/brief-golden-inputs.ts";

// SECTION: Packs

export interface Pack {
  label: string;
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

/** Every actor pack: `--report` renders each row for the Claude host on win32 with diagnostics off and fails above a limit. A limit sits 1 to 2% above the size when set, so a small fix passes and growth fails. Cut or merge first; after a large cut, lower the limit. The host brief has none here, because `structural-targets.test.ts` limits its largest render over every host. */
export const PACK_CEILINGS: readonly Pack[] = [
  { label: "host brief", render: "host" },
  { label: "writer brief", limit: 9140, render: "writer" },
  {
    label: "increment orchestrator brief",
    limit: 6500,
    render: "child-orchestrator",
  },
  {
    label: "explorer brief (pre-spec map)",
    limit: 8120,
    render: "explorer-pre-spec",
  },
  { label: "explorer brief (scope map)", limit: 8940, render: "explorer-map" },
  {
    label: "explorer brief (research)",
    limit: 3300,
    render: "explorer-research",
  },
  {
    label: "explorer brief (solo research)",
    limit: 1450,
    render: "explorer-research-solo",
  },
  { label: "verifier brief", limit: 9100, render: "verifier" },
  { label: "fix-review-lite brief", limit: 3750, render: "fix-review-lite" },
  { label: "review prompt (code)", limit: 14_000, render: "review-code" },
  { label: "review prompt (plan)", limit: 13_500, render: "review-plan" },
  {
    label: "review prompt (plan, native slot)",
    limit: 13_300,
    render: "review-plan-native",
  },
  { label: "review prompt (design)", limit: 11_800, render: "review-design" },
  { label: "cold-read brief", limit: 535, render: "cold-read" },
  { label: "delegate prompt", render: "delegate" },
];

export type PackFixtureOptions = Pick<
  BriefFixtureOptions,
  "fixtureParent" | "run"
>;

// SECTION: Renders

export const fixtureIdentity = () =>
  `Fixture: host ${FIXTURE.host} · level ${FIXTURE.level} · fixed config · os ${FIXTURE.hostOs} (dispatch-rules render)`;

const packRenders = (fixture: BriefFixture): BriefRender[] => {
  const { layout, brief } = fixture;
  const { objective, questions, preSpecMapFile } = FIXTURE.explorer;

  return [
    ...briefRenders(fixture),
    {
      name: "explorer-pre-spec",
      worktree: layout.integration,
      render: async () =>
        await brief([
          "brief",
          "explorer",
          ...toolkitValues({
            objective,
            questions,
            outputPath: path.join(layout.repo, preSpecMapFile),
          }),
        ]),
    },
    {
      name: "explorer-research-solo",
      worktree: layout.integration,
      render: async () =>
        await brief([
          "brief",
          "explorer",
          ...toolkitValues({ objective, questions }),
          "--solo",
        ]),
    },
    {
      ...reviewRender(fixture, "plan", layout.planPath, { native: true }),
      name: "review-plan-native",
    },
  ];
};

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
