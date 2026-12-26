import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { nodeDeps } from "../../skills/dispatch/scripts/toolkit/node-deps.ts";
import {
  binding,
  rowsOf,
} from "../../skills/dispatch/scripts/toolkit/records.ts";
import { appendOne } from "../helpers/append-one.ts";
import { runRepoCli } from "./helpers/repo-cli.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

// Every payload flag reads stdin through input.ts (unit cases in input.test.ts); one real pipe proves the process stdin bytes.
test("a payload of - reads the bytes of a real pipe, without its BOM", async () => {
  const r = await toolkitRepo();

  const words = "feat: 日本語 café";

  const appended = runRepoCli(
    ["ledger", "append", "-", "--session", r.session],
    {
      cwd: r.root,
      input: `\uFEFF${JSON.stringify({
        kind: "note",
        by: "orchestrator",
        key: "piped",
        data: { text: words },
      })}\n`,
    }
  );

  assert.equal(appended.exit, 0, JSON.stringify(appended.output));
  assert.equal(
    rowsOf(foldLedger(r.session), "note").find((row) => row.key === "piped")
      ?.data.text,
    words
  );
});

// The recorded plan paths stay relative, so each case varies only the spec path.
const bindSpec = async (
  r: Awaited<ReturnType<typeof toolkitRepo>>,
  spec: string
) =>
  await appendOne(
    r.session,
    {
      kind: "bind",
      by: "orchestrator",
      key: "bind",
      data: { spec, plan: "work.plan.md" },
    },
    nodeDeps()
  );

const storedSpec = (r: Awaited<ReturnType<typeof toolkitRepo>>) =>
  binding(foldLedger(r.session))?.spec;

const swapDriveCase = (file: string) =>
  (/^[A-Z]/u.test(file)
    ? file.charAt(0).toLowerCase()
    : file.charAt(0).toUpperCase()) + file.slice(1);

describe("bind paths on a real repository", () => {
  test(
    "an absolute path in other drive and name casing dedups with its stored relative form",
    { skip: process.platform === "win32" ? false : "needs a Windows drive" },
    async () => {
      const r = await toolkitRepo();

      const shouted = swapDriveCase(path.join(r.root, "WORK.SPEC.MD"));

      await bindSpec(r, "work.spec.md");

      const bound = await bindSpec(r, shouted);

      assert.equal(bound.deduped, true);
      assert.equal(storedSpec(r), "work.spec.md");
    }
  );

  test("an absolute path through a linked ancestor stores the repository-relative path", async () => {
    const r = await toolkitRepo();
    const linked = path.join(os.tmpdir(), `toolkit-link-${process.pid}`);

    try {
      // A junction makes the linked case run on Windows without elevation.
      fs.symlinkSync(
        r.root,
        linked,
        process.platform === "win32" ? "junction" : "dir"
      );

      await bindSpec(r, "work.spec.md");

      const bound = await bindSpec(r, path.join(linked, "work.spec.md"));

      assert.equal(bound.deduped, true);
      assert.equal(storedSpec(r), "work.spec.md");
    } finally {
      fs.rmSync(linked, { force: true });
    }
  });
});
