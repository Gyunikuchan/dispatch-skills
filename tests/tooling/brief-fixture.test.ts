import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import {
  briefRenders,
  portableText,
  renderAll,
  withBriefFixture,
} from "../../scripts/brief-fixture.ts";
import type { RenderedBrief } from "../../scripts/brief-fixture.ts";
import { defined } from "../helpers/guards.ts";

const SKILL_ROOT = path.resolve("skills/dispatch");

const scratch: string[] = [];

const tempDir = (...segments: string[]) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "brief-fixture-test-"));
  scratch.push(base);
  const dir = path.join(base, ...segments);
  fs.mkdirSync(dir, { recursive: true });

  return dir;
};

// Diagnostics on renders the fullest variant of each brief, as the goldens do.
const renderShared = async (fixtureParent: string, skillRoot = SKILL_ROOT) =>
  await withBriefFixture(
    { fixtureParent, skillRoot, diagnostics: true },
    async (fixture) => await renderAll(fixture, briefRenders(fixture))
  );

const portableRows = (rendered: readonly RenderedBrief[]) =>
  rendered.map(({ name, portable }) => [name, portable]);

const textOf = (rendered: readonly RenderedBrief[], name: string) =>
  defined(rendered.find((row) => row.name === name)).text;

let baseline: RenderedBrief[];

before(async () => {
  baseline = await renderShared(tempDir("fixture"));
});

after(() => {
  for (const dir of scratch) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("brief fixture renders", () => {
  test("no portable render holds a drive letter, temp-directory path, backslash path or carriage return", () => {
    const roots = [os.tmpdir(), fs.realpathSync.native(os.tmpdir())].flatMap(
      (root) => [root, root.replaceAll("\\", "/")]
    );

    for (const { name, portable } of baseline) {
      assert.doesNotMatch(portable, /\r/u, `${name}: carriage return`);
      assert.doesNotMatch(
        portable,
        /\b[A-Za-z]:[\\/]/u,
        `${name}: drive letter`
      );
      assert.doesNotMatch(
        portable,
        /<(?:skill-root|repo|session|worktree)>[^\s`"']*\\/u,
        `${name}: backslash path`
      );

      for (const root of roots) {
        assert.ok(!portable.includes(root), `${name}: temp path ${root}`);
      }
    }
  });

  test("portable renders ignore the fixture location, and rendered text follows it", async () => {
    const long = await renderShared(
      tempDir("much", "longer", "nested", "fixture", "parent")
    );

    assert.deepEqual(portableRows(long), portableRows(baseline));
    assert.ok(
      baseline.some((row, index) => row.text !== defined(long[index]).text),
      "rendered text follows the fixture path"
    );
  });

  test("a local or committed config in the source skill tree never reaches a render", async () => {
    const source = tempDir("skill");
    fs.symlinkSync(
      path.join(SKILL_ROOT, "references"),
      path.join(source, "references"),
      "junction"
    );
    fs.copyFileSync(
      path.join(SKILL_ROOT, "SKILL.md"),
      path.join(source, "SKILL.md")
    );

    // Both candidates name other models and limits than the fixed config does.
    const other = JSON.stringify({
      diagnostics: false,
      reasoning: {
        claude: { targets: [{ low: { model: "other-reader" } }] },
      },
      coding: {
        claude: { medium: { model: "other-writer", effort: "low" } },
      },
      utility: {
        claude: { model: "other-utility", "context-limit": 1000 },
      },
    });

    for (const name of ["config.local.jsonc", "config.jsonc"]) {
      fs.writeFileSync(path.join(source, name), other);
    }

    const local = await renderShared(tempDir("fixture"), source);

    assert.deepEqual(portableRows(local), portableRows(baseline));

    for (const { name, text } of local) {
      assert.doesNotMatch(text, /other-(?:reader|writer|utility)/u, name);
    }

    assert.match(textOf(local, "explorer-research"), /claude-haiku-5-5/u);
  });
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
