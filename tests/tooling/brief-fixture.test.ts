import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  briefRenders,
  portableText,
  renderAll,
  withBriefFixture,
} from "../../scripts/brief-fixture.ts";

const SKILL_ROOT = path.resolve("skills/dispatch");

test("a maintainer's local or committed config never reaches a render", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "brief-fixture-test-"));

  t.after(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  const skillRoot = path.join(base, "skill");
  fs.mkdirSync(skillRoot);
  fs.symlinkSync(
    path.join(SKILL_ROOT, "references"),
    path.join(skillRoot, "references"),
    "junction"
  );

  const other = JSON.stringify({
    reasoning: { claude: { targets: [{ low: { model: "other-reader" } }] } },
    coding: { claude: { medium: { model: "other-writer", effort: "low" } } },
    utility: { claude: { model: "other-utility", "context-limit": 1000 } },
  });

  for (const name of ["config.local.jsonc", "config.jsonc"]) {
    fs.writeFileSync(path.join(skillRoot, name), other);
  }

  const rendered = await withBriefFixture(
    { fixtureParent: base, skillRoot, diagnostics: true },
    async (fixture) => await renderAll(fixture, briefRenders(fixture))
  );

  assert.ok(rendered.some(({ text }) => text.includes("claude-haiku-5-5")));

  for (const { name, text } of rendered) {
    assert.doesNotMatch(text, /other-(?:reader|writer|utility)/u, name);
  }
});

test("portableText maps Windows and POSIX roots to one placeholder form and leaves longer names alone", () => {
  const windows = portableText(
    "see C:\\Users\\a\\fx\\session\\.state\\x.md and `C:\\Users\\a\\fx` with \\n kept\r\nnext",
    [{ root: "C:\\Users\\a\\fx", placeholder: "<fixture>" }]
  );

  const posix = portableText(
    "see /home/a/fx/session/.state/x.md and `/home/a/fx` with \\n kept\nnext",
    [{ root: "/home/a/fx", placeholder: "<fixture>" }]
  );

  assert.equal(windows, posix);
  assert.equal(
    windows,
    "see <fixture>/session/.state/x.md and `<fixture>` with \\n kept\nnext"
  );
  assert.equal(
    portableText("/home/a/fxtra/x", [
      { root: "/home/a/fx", placeholder: "<fixture>" },
    ]),
    "/home/a/fxtra/x"
  );
});
