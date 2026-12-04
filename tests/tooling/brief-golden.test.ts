import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import {
  BRIEF_GOLDEN_DIR,
  compareBriefGoldens,
  renderBriefGoldens,
  writeBriefGoldens,
} from "../../scripts/brief-golden.ts";
import { defined } from "../helpers/guards.ts";
import { parseJson, text, withFields } from "../unit/toolkit/helpers/json.ts";

const SKILL_ROOT = path.resolve("skills/dispatch");

const EXPECTED_FILES = [
  "child-orchestrator.md",
  "delegate.md",
  "explorer-map.md",
  "explorer-research.md",
  "fix-review-lite.md",
  "host.md",
  "review-code.md",
  "review-design.md",
  "review-plan.md",
  "test-cleanup.md",
  "verifier.md",
  "writer.md",
];

const payloadCheck = withFields({
  command: text,
  cwd: text,
  logDir: text,
  criterion: text,
});

const scratch: string[] = [];

const tempDir = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);

  return dir;
};

let rendered: ReadonlyMap<string, string>;

before(async () => {
  rendered = await renderBriefGoldens();
});

after(() => {
  for (const dir of scratch) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const golden = (name: string) => defined(rendered.get(name));

describe("brief golden renders", () => {
  test("one golden exists for every generated brief type, in the render and on disk", () => {
    assert.deepEqual([...rendered.keys()].toSorted(), EXPECTED_FILES);
    assert.deepEqual(
      fs.readdirSync(BRIEF_GOLDEN_DIR).toSorted(),
      EXPECTED_FILES
    );
  });

  test("committed goldens equal a fresh render", () => {
    assert.deepEqual(compareBriefGoldens(BRIEF_GOLDEN_DIR, rendered), []);
  });

  test("no golden holds a drive letter, temp-directory path, backslash path or carriage return", () => {
    const roots = [os.tmpdir(), fs.realpathSync.native(os.tmpdir())].flatMap(
      (root) => [root, root.replaceAll("\\", "/")]
    );

    for (const [name, content] of rendered) {
      assert.doesNotMatch(content, /\r/u, `${name}: carriage return`);
      assert.doesNotMatch(
        content,
        /\b[A-Za-z]:[\\/]/u,
        `${name}: drive letter`
      );
      assert.doesNotMatch(
        content,
        /<(?:skill-root|repo|session|worktree)>[^\s`"']*\\/u,
        `${name}: backslash path`
      );

      for (const root of roots) {
        assert.ok(!content.includes(root), `${name}: temp path ${root}`);
      }
    }
  });

  test("RED capture payloads decode to placeholder paths with no machine root", () => {
    const payloads = [
      ...golden("writer.md").matchAll(/capture\.cjs"? (?<payload>[\w-]+)`/gu),
    ].map((match) => defined(match.groups?.["payload"]));

    assert.ok(payloads.length > 0, "the writer golden carries a RED capture");

    for (const payload of payloads) {
      const data = parseJson(
        Buffer.from(payload, "base64url").toString("utf-8"),
        payloadCheck
      );

      assert.match(data.cwd, /^<worktree>$/u, "payload cwd");
      assert.match(data.logDir, /^<session>\//u, "payload logDir");
    }
  });

  test("each golden shows its fullest variant", () => {
    const host = golden("host.md");
    assert.match(host, /retro\.json/u, "diagnostics rules");
    assert.match(host, /\$OutputEncoding/u, "Windows rules");
    assert.match(
      golden("explorer-map.md"),
      /After the lead writes the consolidated map/u,
      "scope-round map"
    );
    assert.doesNotMatch(golden("explorer-research.md"), /Coverage/u);
    assert.match(golden("writer.md"), /Governing design/u, "bound design");
    assert.match(golden("child-orchestrator.md"), /retro\.json/u);
  });

  test("a local config never reaches a golden", async () => {
    const source = tempDir("brief-golden-source-");

    fs.cpSync(SKILL_ROOT, source, {
      recursive: true,
      filter: (file) =>
        !/(?:config\.(?:local\.)?jsonc|dispatch[\\/]scripts)$/u.test(file),
    });

    fs.writeFileSync(
      path.join(source, "config.local.jsonc"),
      JSON.stringify({
        diagnostics: false,
        utility: {
          claude: { model: "local-model", effort: "low", "context-limit": 1 },
        },
      })
    );

    assert.deepEqual(await renderBriefGoldens({ skillRoot: source }), rendered);
    assert.match(golden("explorer-research.md"), /claude-haiku-5-5/u);
    assert.doesNotMatch(golden("explorer-research.md"), /local-model/u);
  });

  test("drift, a missing golden and a stale file fail and name the regenerate command", () => {
    const dir = tempDir("brief-golden-dir-");
    writeBriefGoldens(dir, rendered);
    assert.deepEqual(compareBriefGoldens(dir, rendered), []);

    fs.appendFileSync(path.join(dir, "host.md"), "drift\n");
    fs.rmSync(path.join(dir, "writer.md"));
    fs.writeFileSync(path.join(dir, "stale.md"), "old\n");

    const errors = compareBriefGoldens(dir, rendered);
    assert.equal(errors.length, 3);

    for (const [file, label] of [
      ["host.md", "differs"],
      ["writer.md", "missing"],
      ["stale.md", "unexpected"],
    ]) {
      const error = errors.find((line) => line.includes(defined(file)));
      assert.match(error ?? "", new RegExp(defined(label), "u"), file);
      assert.match(error ?? "", /npm run maintain/u, file);
    }

    writeBriefGoldens(dir, rendered);
    assert.deepEqual(compareBriefGoldens(dir, rendered), []);
    assert.deepEqual(fs.readdirSync(dir).toSorted(), EXPECTED_FILES);
  });
});
