import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { caller, prepared } from "./helpers/deliver-fixture.ts";
import type { Repo } from "./helpers/deliver-fixture.ts";
import { rows } from "./helpers/delivery-run.ts";
import { deliver } from "./helpers/toolkit-repo.ts";

const integrate = async (r: Repo, mode: string) => {
  const from = r.git(["rev-parse", "HEAD"]);

  const w = r.integration;

  if (mode === "gitlink") {
    fs.mkdirSync(path.join(w, "sub"));
    r.git(["update-index", "--add", "--cacheinfo", `160000,${from},sub`], w);
    r.git(["commit", "-m", "gitlink"], w);

    return;
  }

  fs.writeFileSync(path.join(w, "new-file"), "new");

  fs.writeFileSync(path.join(w, "src/file.ts"), "final\n");

  const committed = await r.run(["worktree", "commit", "--reason", "add"]);

  assert.equal(committed.exit, 0);
};

const dirtyForRefusal = (r: Repo, mode: string, keep: string) => {
  if (mode === "staged") {
    fs.writeFileSync(keep, "staged");
    r.git(["add", "keep.txt"]);
  }

  if (mode === "intent-to-add") {
    fs.writeFileSync(path.join(r.root, "extra.txt"), "x");
    r.git(["add", "-N", "extra.txt"]);
  }

  if (mode === "moved") {
    r.git(["commit", "--allow-empty", "-m", "moved"]);
  }
};

const restoreAfterRefusal = (
  r: Repo,
  mode: string,
  ctx: {
    from: string;
    file: string;
    keep: string;
    srcBytes: Buffer;
    keepBytes: Buffer;
  }
) => {
  if (mode === "staged" || mode === "late-index") {
    r.git(["reset", "-q", "--", ctx.keep]);
  }

  if (mode === "intent-to-add") {
    r.git(["rm", "-q", "--cached", "extra.txt"]);
  }

  if (mode === "moved") {
    r.git(["reset", "-q", "--soft", ctx.from]);
  }

  for (const extra of ["new-file", "extra.txt"]) {
    fs.rmSync(path.join(r.root, extra), { recursive: true, force: true });
  }

  fs.writeFileSync(ctx.file, ctx.srcBytes);
  fs.writeFileSync(ctx.keep, ctx.keepBytes);
};

const refuses = async (r: Repo, mode: string) => {
  const from = r.git(["rev-parse", "HEAD"]);

  const file = path.join(r.root, "src/file.ts");

  const keep = path.join(r.root, "keep.txt");

  const initial = caller(r);

  const srcBytes = fs.readFileSync(file);

  const keepBytes = fs.readFileSync(keep);

  dirtyForRefusal(r, mode, keep);

  const before = caller(r);

  const result = await deliver(r, (p) => {
    if (p !== "deliver:before-apply") {
      return;
    }

    if (mode === "late-index") {
      fs.writeFileSync(keep, "late");
      r.git(["add", "keep.txt"]);
    }
  });

  assert.equal(result.exit, 4, mode + JSON.stringify(result));

  let expected = "caller-dirty";

  if (mode === "moved") {
    expected = "checks-required";
  } else if (mode === "gitlink") {
    expected = "unsupported-entry";
  }

  assert.equal(result.output.reason, expected, mode);

  const after = caller(r);

  assert.equal(after.head, before.head);
  assert.equal(after.branch, before.branch);

  if (!mode.startsWith("late-")) {
    assert.deepEqual(after, before);
  }

  assert.equal(rows(r, "delivered").length, 0, mode);

  if (mode === "gitlink") {
    return;
  }

  // Undo the caller state so the next shared case starts from the same caller.
  restoreAfterRefusal(r, mode, {
    from,
    file,
    keep,
    srcBytes,
    keepBytes,
  });
  assert.deepEqual(caller(r), initial, `${mode} undo`);
};

const sharedUncommittedSafety = async () => {
  const { r } = await prepared();

  try {
    await integrate(r, "shared");

    // The other caller states refuse in the unit tests on the Git model; these need the real index or a real merge.
    const modes = [
      "staged",
      "intent-to-add",
      "late-index",
      // Last: the sync moves the integration base to the caller commit that the case undoes.
      "moved",
    ];

    const runSeries = async (
      remaining: string[],
      fn: (mode: string) => Promise<void>
    ) => {
      const [mode, ...rest] = remaining;

      if (mode === undefined) {
        return;
      }

      try {
        await fn(mode);
      } catch (error) {
        throw Object.assign(new Error(`${mode}: ${String(error)}`), {
          cause: error,
        });
      }

      await runSeries(rest, fn);
    };

    await runSeries(modes, async (mode) => {
      await refuses(r, mode);
    });
  } finally {
    r.cleanup();
  }
};

describe("toolkit delivery refusals", () => {
  it("delivery refuses overlapping caller state and keeps the caller unchanged", async () => {
    await Promise.all([
      sharedUncommittedSafety(),
      (async () => {
        const { r } = await prepared();

        try {
          await integrate(r, "gitlink");
          await refuses(r, "gitlink");
        } finally {
          r.cleanup();
        }
      })(),
    ]);
  });
});
