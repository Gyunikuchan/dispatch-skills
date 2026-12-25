// The one valid story of the tests that need a deliverable session.
import fs from "node:fs";

import { readManifest } from "../../skills/dispatch/scripts/lib/session.ts";
import type { DeliveredFile } from "../../skills/dispatch/scripts/toolkit/delivered-diff.ts";
import { numberedRows } from "../../skills/dispatch/scripts/toolkit/domain/patch.ts";
import type { Story } from "../../skills/dispatch/scripts/toolkit/domain/story.ts";
import type { CliDeps } from "../../skills/dispatch/scripts/toolkit/handler.ts";
import {
  integrationCheckout,
  workHistory,
} from "../../skills/dispatch/scripts/toolkit/integration-state.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { proofView } from "../../skills/dispatch/scripts/toolkit/proof-view.ts";
import { storyState } from "../../skills/dispatch/scripts/toolkit/story-state.ts";

/** Cites the first changed line that the delivered diff shows, else the first file without one. */
const citations = (files: readonly DeliveredFile[]) => {
  for (const file of files) {
    for (const hunk of file.hunks) {
      const row = numberedRows(hunk).find(({ mark }) => mark !== " ");

      if (row) {
        return [
          row.mark === "+"
            ? { path: file.path, lines: String(row.new) }
            : { path: file.path, lines: String(row.old), side: "old" as const },
        ];
      }
    }
  }

  return files.slice(0, 1).map(({ path }) => ({ path }));
};

/** Writes a minimal story of the session's delivered diff; its proof is the first claim, else the plan's commands, and each follow-up has its line. */
export const writeStory = async (
  { session, deps }: { session: string; deps: CliDeps },
  overrides: Partial<Story> = {}
) => {
  const ctx = { session, deps, manifest: readManifest(session) };
  const fold = foldLedger(session);
  const checkout = integrationCheckout(session, fold);
  const { path: file, files } = await storyState(ctx, fold, checkout);
  const claim = proofView(fold, "integration")?.rows[0]?.id;

  const story: Story = {
    title: "The file now holds the new work",
    outcome: "The delivered file says what the work changed.",
    why: { text: "The old content was out of date." },
    ideas: [
      {
        title: "New content",
        before: "The file held the old text.",
        after: "The file holds the new text.",
        code: citations(files),
        proof: [
          { refs: [claim ?? "contract"], text: "The plan commands pass." },
        ],
      },
    ],
    risks: [
      { text: "A reader may expect the old text.", effect: "Confusion." },
    ],
    undo: { text: "Revert the commit." },
    checks: [{ title: "Read the file", why: "It shows the new text." }],
    updates: Array.from(
      { length: workHistory(fold).followUps },
      (_, index) => `Update ${index + 1} corrects the text.`
    ),
    ...overrides,
  };

  fs.writeFileSync(file, JSON.stringify(story));

  return file;
};
