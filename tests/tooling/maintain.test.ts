import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { maintain, renderContractRegions } from "../../scripts/maintain.ts";
import {
  ACTION_CONTRACTS,
  stripGeneratedMarkers,
} from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import { heuristics } from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-heuristics.ts";
import { COMPONENTS } from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import { defined } from "../helpers/guards.ts";
import { OVERLAY_ROOT } from "../integration/scan.ts";

const root = "skills/dispatch/";

const read = (file: string) =>
  fs.readFileSync(path.join(OVERLAY_ROOT, file), "utf-8");

test("maintain detects contract block drift without writing", () => {
  const source = path.join(OVERLAY_ROOT, root);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintain-"));

  try {
    fs.cpSync(path.join(source, "references"), path.join(dir, "references"), {
      recursive: true,
    });
    fs.copyFileSync(path.join(source, "SKILL.md"), path.join(dir, "SKILL.md"));
    const toolkitFile = path.join(dir, "references/toolkit.md");

    const original = fs
      .readFileSync(toolkitFile, "utf-8")
      .replaceAll(/\r?\n/gu, "\r\n");

    const current = original.replace(
      "<!-- GENERATED: action:delegate-run -->`delegate run",
      "<!-- GENERATED: action:delegate-run -->`stale run"
    );

    const skillFile = path.join(dir, "SKILL.md");
    const skill = fs.readFileSync(skillFile, "utf-8");

    fs.writeFileSync(toolkitFile, current);
    fs.utimesSync(toolkitFile, new Date(0), new Date(0));
    const driftedMtime = fs.statSync(toolkitFile).mtimeMs;
    const drift = maintain(dir, true);
    assert.equal(drift.length, 1, drift.join("\n"));
    assert.match(defined(drift[0]), /toolkit\.md.*delegate run/u);
    assert.equal(fs.statSync(toolkitFile).mtimeMs, driftedMtime);
    assert.equal(fs.readFileSync(toolkitFile, "utf-8"), current);

    const brokenSkill = `${skill}\n[Missing](references/absent.md)\n`;
    fs.writeFileSync(skillFile, brokenSkill);

    for (const check of [true, false]) {
      const errors = maintain(dir, check);
      // The link is both undeclared in the manifest and missing on disk.
      assert.equal(
        errors.filter((error) => error.includes("references/absent.md")).length,
        2,
        errors.join("\n")
      );
      assert.equal(fs.readFileSync(skillFile, "utf-8"), brokenSkill);
      assert.equal(fs.readFileSync(toolkitFile, "utf-8"), current);
    }

    fs.writeFileSync(skillFile, skill);
    assert.deepEqual(maintain(dir, false), []);
    assert.equal(fs.readFileSync(toolkitFile, "utf-8"), original);
    const past = new Date(0);
    fs.utimesSync(toolkitFile, past, past);
    const mtime = fs.statSync(toolkitFile).mtimeMs;
    assert.deepEqual(maintain(dir, false), []);
    assert.deepEqual(maintain(dir, true), []);
    assert.equal(fs.statSync(toolkitFile).mtimeMs, mtime);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("contract regeneration preserves surrounding prose and fails closed on misplaced or invalid delimiters", () => {
  const original = read(`${root}references/toolkit.md`).replaceAll(
    "\r\n",
    "\n"
  );

  assert.equal(
    stripGeneratedMarkers(
      "A\r\n\r\n<!-- GENERATED: call-table -->\r\n\r\n" +
        "before<!-- END GENERATED: call-table -->after\n<!-- authored -->\n<!-- GENERATED:keep -->"
    ),
    "A\r\n\r\n\r\nbeforeafter\n<!-- authored -->\n<!-- GENERATED:keep -->"
  );
  const opening = "<!-- GENERATED: action:delegate-run -->";
  const closing = "<!-- END GENERATED: action:delegate-run -->";

  const customized = original.replace(
    `${closing}. Use UTF-8`,
    `${closing} and keep this authored note. Use UTF-8`
  );

  const stale = customized
    .replace(`${opening}\`delegate run`, `${opening}\`old run`)
    .replace(
      "| Type | Heading | Arguments |",
      "| Type | Obsolete | Arguments |"
    );

  const rendered = renderContractRegions(stale);
  assert.equal(rendered.text, customized);
  assert.deepEqual(rendered.errors, []);
  assert.equal(rendered.drift.length, 2, rendered.drift.join("\n"));
  assert.match(rendered.drift.join("\n"), /call table[\s\S]*delegate run/u);

  for (const [broken, error] of [
    [original.replace(opening, ""), /missing opening marker/u],
    [original.replace(closing, ""), /opening marker before closing marker/u],
    [original.replace(opening, opening + opening), /duplicate opening marker/u],
    [original.replace(closing, closing + closing), /unmatched closing marker/u],
    [
      `${original}\n<!-- GENERATED: extra -->\n<!-- END GENERATED: extra -->\n`,
      /unknown generated marker/u,
    ],
    [
      original.replace(`Arguments: ${opening}`, `${opening}Arguments: `),
      /wrong boundary/u,
    ],
    [
      original.replace(
        "<!-- GENERATED: session:init -->\n",
        "<!-- GENERATED: session:init -->"
      ),
      /wrong boundary/u,
    ],
  ] as const) {
    const result = renderContractRegions(broken);
    assert.equal(result.text, broken);
    assert.match(result.errors.join("\n"), error);
  }
});

test("H8 cites the toolkit module that exports each action's handler", async () => {
  await Promise.all(
    Object.entries(ACTION_CONTRACTS).map(async ([operation, { handler }]) => {
      const [tool = "", action = ""] = operation.split(" ");
      const rejected = { tool, action, cls: "invalid-input", message: "bad" };

      const finding = heuristics({
        phases: [],
        invocations: [],
        reviews: [],
        rejectedTools: [rejected, rejected],
      }).find((f) => f.source === "H8");

      const { component } = defined(finding);
      assert.ok(COMPONENTS.has(component), `${operation}: ${component}`);

      const exported: unknown = await import(
        pathToFileURL(path.join(OVERLAY_ROOT, root, component)).href
      );

      assert.ok(
        Object.values(exported ?? {}).includes(handler),
        `${operation} cites ${component}, which does not export its handler`
      );
    })
  );
});
