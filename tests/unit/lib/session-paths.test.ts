import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import {
  SESSION_WORKTREES,
  statePath,
  stateRel,
} from "../../../skills/dispatch/scripts/lib/session-paths.ts";

test("stateRel names session-relative state paths with forward slashes on every OS", () => {
  assert.equal(stateRel("evidence"), ".state/evidence");
  assert.equal(stateRel("briefs", "a.md"), ".state/briefs/a.md");
  assert.equal(stateRel("worktrees", "t-1"), ".state/worktrees/t-1");
  assert.equal(SESSION_WORKTREES, ".state/worktrees");
});

test("statePath and stateRel name the same entry", () => {
  const session = path.join("root", "session");

  assert.equal(
    statePath(session, "build-cache.json"),
    path.join(session, ...stateRel("build-cache.json").split("/"))
  );
});
