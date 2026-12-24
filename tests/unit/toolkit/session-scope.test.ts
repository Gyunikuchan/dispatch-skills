import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { sessionScope } from "../../../skills/dispatch/scripts/toolkit/session-scope.ts";

test("a session reached through a link keeps its own and its siblings' paths in scope", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "session-scope-"));
  const repository = path.join(root, "repo");
  const link = path.join(root, "link");
  const own = path.join(".scratch", "sessions", "own");

  try {
    fs.mkdirSync(path.join(repository, own), { recursive: true });
    fs.symlinkSync(repository, link, "junction");

    for (const [checkout, session] of [
      [repository, path.join(link, own)],
      [link, path.join(repository, own)],
    ] as const) {
      const scope = sessionScope(checkout, session);

      assert.equal(scope.inside, true);
      assert.equal(scope.rootRel, ".scratch/sessions");
      assert.equal(scope.inSessions(".scratch/sessions/sibling/plan.md"), true);
      assert.equal(scope.ownSession(".scratch/sessions/own/plan.md"), true);
      assert.equal(scope.ownSession(".scratch/sessions/own/.state/x"), false);
      assert.equal(scope.inSessions("src/a.ts"), false);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
