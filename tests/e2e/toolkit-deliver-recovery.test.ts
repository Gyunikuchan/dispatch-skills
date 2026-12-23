import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { narrow } from "../helpers/guards.ts";
import {
  assertMatchesSource,
  binary,
  caller,
  change,
  prepared,
  ref,
} from "./helpers/deliver-fixture.ts";
import { rows, deliveredGuard, each } from "./helpers/delivery-run.ts";
import { deliver } from "./helpers/toolkit-repo.ts";

describe("toolkit delivery recovery", () => {
  it("delivery recovery resumes every durable boundary to one caller commit", async () => {
    await each(
      ["after-preserve", "before-apply", "after-apply", "after-delivered"],
      async (boundary) => {
        const { r } = await prepared();

        try {
          const from = r.git(["rev-parse", "HEAD"]);

          const source = await change(r);

          let fired = 0;

          fs.writeFileSync(path.join(r.root, "keep.txt"), "caller edit");
          fs.writeFileSync(path.join(r.root, "extra-untracked"), "caller file");

          const beforeRetry = caller(r);

          const crash = await deliver(r, (p) => {
            if (p === `deliver:${boundary}`) {
              fired += 1;

              if (boundary === "before-apply") {
                fs.writeFileSync(path.join(r.root, "src/file.ts"), "final\n");
                fs.mkdirSync(path.join(r.root, "bin"));
                fs.writeFileSync(path.join(r.root, "bin/blob.bin"), binary);
                fs.rmSync(path.join(r.root, "del.txt"));
                fs.rmSync(path.join(r.root, "swap-b"), { recursive: true });
                fs.writeFileSync(path.join(r.root, "swap-b"), "now a file\n");
                fs.rmSync(path.join(r.root, "swap-a"));
                fs.mkdirSync(path.join(r.root, "swap-a"));
                fs.writeFileSync(path.join(r.root, "swap-a/child"), "child\n");
              }

              throw new Error(`injected ${boundary}`);
            }
          });

          assert.equal(fired, 1, JSON.stringify(crash));
          assert.equal(crash.exit, 2);
          assert.equal(r.git(["rev-parse", "HEAD"]), from);
          assert.equal(rows(r, "committed").length, 0);

          if (boundary === "before-apply") {
            fs.writeFileSync(path.join(r.root, "src/file.ts"), "user edit");

            const before = caller(r);

            const refusedDelivery = await deliver(r);

            assert.equal(
              refusedDelivery.exit,
              4,
              JSON.stringify(refusedDelivery)
            );
            assert.equal(refusedDelivery.output.reason, "caller-dirty");
            assert.match(
              JSON.stringify(refusedDelivery.output),
              /src\/file\.ts/u
            );
            assert.deepEqual(caller(r), before);
            assert.equal(
              fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8"),
              "user edit"
            );
            assert.equal(rows(r, "delivered").length, 0);
            fs.writeFileSync(path.join(r.root, "src/file.ts"), "final\n");
          }

          const retry = await deliver(r);

          assert.equal(retry.exit, 0, boundary + JSON.stringify(retry));
          assert.equal(narrow(retry.value, deliveredGuard).committed, true);
          assertMatchesSource(r, from, source);
          assert.equal(r.git(["rev-parse", "HEAD^"]), from);
          assert.equal(caller(r).branch, beforeRetry.branch);
          assert.deepEqual(caller(r).keep, beforeRetry.keep);
          assert.equal(
            fs.readFileSync(path.join(r.root, "extra-untracked"), "utf-8"),
            "caller file"
          );
          assert.equal(r.git(["rev-parse", ref]), source);
          assert.equal(rows(r, "deliver-started").length, 1);
          assert.equal(rows(r, "delivered").length, 1);
          assert.equal(rows(r, "committed").length, 1);

          const repeat = await deliver(r);

          assert.equal(narrow(repeat.value, deliveredGuard).committed, false);
          assert.equal(rows(r, "delivered").length, 1);
          assert.equal(rows(r, "committed").length, 1);
        } finally {
          r.cleanup();
        }
      }
    );
  });
});
