import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { main as entryMain } from "../../../skills/dispatch/scripts/dispatch.ts";
import { sessionFixture } from "./helpers/session.ts";

const HEAD = "a".repeat(40);

/** A session whose Git answers only the commit lookup; capture refusals must precede every other Git call. */
const captureFixture = (memory = false) => {
  const f = sessionFixture({ memory });
  fs.mkdirSync(path.join(f.root, ".git"));
  const gitCalls: string[][] = [];

  const deps = {
    ...f.deps,
    cwd: () => f.root,
    run: async (argv: string[]) => {
      await Promise.resolve();
      gitCalls.push(argv);

      if (argv[1] === "rev-parse") {
        return { exit: 0, stdout: `${HEAD}\n`, stderr: "" };
      }

      throw new Error(`Unscripted Git call: ${argv.join(" ")}`);
    },
  };

  const capture = async () => {
    f.lines.length = 0;

    const exit = await entryMain(
      [
        "session",
        "controller-capture",
        "--session-dir",
        f.session,
        "--host",
        "codex",
      ],
      deps
    );

    return { exit, out: f.output() };
  };

  return {
    ...f,
    controller: path.join(f.session, "controller"),
    gitCalls,
    capture,
  };
};

describe("session controller-capture refuses before any copy", () => {
  it("keeps an existing non-empty destination untouched", async () => {
    const f = captureFixture();

    try {
      const marker = path.join(f.controller, HEAD, "keep.txt");
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, "mine");

      const { exit, out } = await f.capture();

      assert.equal(exit, 2);
      assert.equal(out.reason, "fault");
      assert.match(out.summary, /already exists/u);
      assert.equal(fs.readFileSync(marker, "utf-8"), "mine");
      assert.deepEqual(fs.readdirSync(f.controller), [HEAD]);
    } finally {
      f.cleanup();
    }
  });

  it("rejects a controller folder that links outside the session", async () => {
    const f = captureFixture();
    const outside = path.join(f.root, "outside");

    try {
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, f.controller, "junction");

      const { exit, out } = await f.capture();

      assert.equal(exit, 2);
      assert.equal(out.reason, "fault");
      assert.match(out.summary, /escapes session/u);
      assert.deepEqual(fs.readdirSync(outside), []);
    } finally {
      fs.rmSync(f.controller, { recursive: true, force: true });
      f.cleanup();
    }
  });

  it("rejects a session directory that belongs to another repository", async () => {
    const f = captureFixture(true);

    try {
      const manifestPath = path.join(f.session, "manifest.json");
      const other = path.join(f.root, "other-repository");
      fs.mkdirSync(other);

      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          ...JSON.parse(fs.readFileSync(manifestPath, "utf-8")),
          repositoryRoot: fs.realpathSync.native(other),
        })
      );

      const { exit, out } = await f.capture();

      assert.equal(exit, 2);
      assert.equal(out.reason, "fault");
      assert.match(out.summary, /different repository/u);
      assert.equal(fs.existsSync(f.controller), false);
      assert.deepEqual(f.gitCalls, []);
    } finally {
      f.cleanup();
    }
  });
});
