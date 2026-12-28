import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  maintain,
  qualityBarCopy,
  renderContracts,
} from "../../scripts/maintain.ts";
import { defined } from "../helpers/guards.ts";
import { copySkill } from "../helpers/skill-copy.ts";
import { readOverlay } from "../integration/scan.ts";

const root = "skills/dispatch/";

test("maintain detects contract block drift without writing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintain-"));

  try {
    copySkill(dir);
    const toolkitFile = path.join(dir, "references/toolkit.md");

    const original = fs
      .readFileSync(toolkitFile, "utf-8")
      .replaceAll(/\r?\n/gu, "\r\n");

    const current = original.replace(
      "Arguments: `delegate run",
      "Arguments: `stale run"
    );

    fs.writeFileSync(toolkitFile, current);
    fs.utimesSync(toolkitFile, new Date(0), new Date(0));
    const driftedMtime = fs.statSync(toolkitFile).mtimeMs;
    const drift = maintain(dir, true);
    assert.equal(drift.length, 1, drift.join("\n"));
    assert.match(defined(drift[0]), /toolkit\.md.*delegate run/u);
    assert.equal(fs.statSync(toolkitFile).mtimeMs, driftedMtime);
    assert.equal(fs.readFileSync(toolkitFile, "utf-8"), current);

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

test("contract regeneration preserves surrounding prose and reports a heading or signature that it cannot find", () => {
  const original = readOverlay(`${root}references/toolkit.md`);
  const signature = "Arguments: `delegate run";

  const customized = original.replace(
    ". Use UTF-8 for files",
    " and keep this authored note. Use UTF-8 for files"
  );

  assert.notEqual(customized, original);

  const stale = customized
    .replace(signature, "Arguments: `old run")
    .replace("`session list [--limit <n>]` lists", "`session list` lists")
    .replace(
      "| Type | Heading | Arguments |",
      "| Type | Obsolete | Arguments |"
    );

  const rendered = renderContracts(stale);
  assert.equal(rendered.text, customized);
  assert.deepEqual(rendered.errors, []);
  assert.equal(rendered.drift.length, 3, rendered.drift.join("\n"));
  assert.match(
    rendered.drift.join("\n"),
    /call table[\s\S]*delegate run[\s\S]*session list/u
  );

  for (const [from, to] of [
    ["### delegate run\n", "### delegate runs\n"],
    [signature, `It takes ${signature}`],
  ] as const) {
    const broken = original.replace(from, to);
    const result = renderContracts(broken);
    assert.equal(result.text, broken);
    assert.equal(result.errors.length, 1, result.errors.join("\n"));
    assert.match(result.errors.join("\n"), /### delegate run:/u);
  }
});

test("quality bar copy drops comment lines with their blank line, keeps inline text and rebases relative links", () => {
  const source = [
    "# Quality bar",
    "",
    "<!-- Maintainers: edit the source. -->",
    "",
    "## code",
    "",
    "<!-- for: all -->",
    "",
    "- Evidence: <!-- slot:evidence -->claim<!-- /slot:evidence --> stays.",
    "- Layers: see [layers](../spec-stage.md#readers-and-document-layers) and [settled](review-severity.md#grounding).",
    "- Same: [anchor](#shared), [web](https://example.com/bar) and [mail](mailto:a@example.com).",
    "<!-- for: code -->",
    "",
    "- Last.",
    "",
  ].join("\n");

  assert.equal(
    qualityBarCopy(source),
    [
      "# Quality bar",
      "",
      "## code",
      "",
      "- Evidence: claim stays.",
      "- Layers: see [layers](spec-stage.md#readers-and-document-layers) and [settled](templates/review-severity.md#grounding).",
      "- Same: [anchor](#shared), [web](https://example.com/bar) and [mail](mailto:a@example.com).",
      "- Last.",
      "",
    ].join("\n")
  );
});

test("quality bar copy omits strictly writer-only bullets while keeping author, code and multi-audience blocks cleanly spaced", () => {
  const source = [
    "# Quality bar",
    "",
    "## shared",
    "",
    "<!-- for: all -->",
    "",
    "- Shared rule.",
    "",
    "<!-- for: writer -->",
    "",
    "- Writer-only Git ban.",
    "",
    "<!-- for: author -->",
    "",
    "- Git boundary for direct readers.",
    "",
    "## code",
    "",
    "- Untagged section stays.",
    "<!-- for: writer -->",
    "- Writer-only.",
    "- Untagged after writer-only stays.",
    "",
    "## testing",
    "",
    "<!-- for: writer -->",
    "",
    "- **testing** — Writer-only duplicate.",
    "",
    "<!-- for: code -->",
    "",
    "- **testing** — Four gates.",
    "  1. Contract.",
    "",
    "<!-- for: code,writer -->",
    "",
    "- Shape: shared with writer.",
    "",
  ].join("\n");

  assert.equal(
    qualityBarCopy(source),
    [
      "# Quality bar",
      "",
      "## shared",
      "",
      "- Shared rule.",
      "",
      "- Git boundary for direct readers.",
      "",
      "## code",
      "",
      "- Untagged section stays.",
      "- Untagged after writer-only stays.",
      "",
      "## testing",
      "",
      "- **testing** — Four gates.",
      "  1. Contract.",
      "",
      "- Shape: shared with writer.",
      "",
    ].join("\n")
  );
});

test("maintain reports a stale or missing quality bar copy and writes it only in generation mode", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintain-copy-"));

  try {
    copySkill(dir);

    const copyFile = path.join(dir, "references/quality-bar.md");
    const committed = fs.readFileSync(copyFile, "utf-8");
    const stale = `${committed}\nstale\n`;

    const reported =
      /references\/quality-bar\.md: generated copy .*node scripts\/maintain\.ts/u;

    assert.deepEqual(maintain(dir, true), []);

    fs.writeFileSync(copyFile, stale);
    assert.match(maintain(dir, true).join("\n"), reported);
    assert.equal(fs.readFileSync(copyFile, "utf-8"), stale);

    assert.deepEqual(maintain(dir, false), []);
    assert.equal(fs.readFileSync(copyFile, "utf-8"), committed);

    fs.rmSync(copyFile);
    assert.match(maintain(dir, true).join("\n"), reported);
    assert.equal(fs.existsSync(copyFile), false);

    assert.deepEqual(maintain(dir, false), []);
    assert.equal(fs.readFileSync(copyFile, "utf-8"), committed);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
