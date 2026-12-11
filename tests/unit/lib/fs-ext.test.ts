import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  isSharingCode,
  isSharingRefusal,
  stripBom,
  strictlyWithin,
  within,
} from "../../../skills/dispatch/scripts/lib/fs-ext.ts";
import {
  publishExclusive,
  writeAtomic,
} from "../../../skills/dispatch/scripts/lib/node-fs-ext.ts";

const coded = (code: string) => Object.assign(new Error(code), { code });

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "fs-ext-"));

test("isSharingRefusal retries Windows sharing codes only on win32; extra codes widen the set", () => {
  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    assert.equal(isSharingRefusal(coded(code), "win32"), true, code);
    assert.equal(isSharingRefusal(coded(code), "linux"), false, code);
    assert.equal(isSharingCode(coded(code)), true, code);
  }

  assert.equal(isSharingRefusal(coded("EAGAIN"), "win32"), false);
  assert.equal(isSharingRefusal(coded("EAGAIN"), "win32", ["EAGAIN"]), true);
  assert.equal(isSharingRefusal(coded("ENOENT"), "win32"), false);
  assert.equal(isSharingCode(new Error("no code")), false);
});

test("strictlyWithin admits a child named ..x and refuses the root, a parent escape and another Windows drive", () => {
  const root = path.resolve("contain-root");

  assert.equal(strictlyWithin(root, path.join(root, "..x")), true);
  assert.equal(strictlyWithin(root, path.join(root, "..x", "file")), true);
  assert.equal(strictlyWithin(root, root), false);
  assert.equal(within(root, root), true);
  assert.equal(strictlyWithin(root, path.join(root, "..", "sibling")), false);
  assert.equal(strictlyWithin(root, path.dirname(root)), false);

  if (process.platform === "win32") {
    const other = `${root.startsWith("Z") ? "Y" : "Z"}:\\contain-root\\file`;

    assert.equal(strictlyWithin(root, other), false);
  }
});

test("stripBom removes one leading bom", () => {
  assert.equal(stripBom('\uFEFF{"a":1}'), '{"a":1}');
  assert.equal(stripBom('{"a":1}'), '{"a":1}');
  assert.equal(stripBom("\uFEFF\uFEFF{}"), "\uFEFF{}");
});

test("publishExclusive publishes once and leaves no temp", () => {
  const root = dir();
  const final = path.join(root, "claim.json");
  assert.equal(publishExclusive(final, '{"a":1}'), true);
  assert.equal(publishExclusive(final, '{"a":2}'), false);
  assert.equal(fs.readFileSync(final, "utf-8"), '{"a":1}');
  assert.deepEqual(fs.readdirSync(root), ["claim.json"]);
});

test("writeAtomic replaces the target and leaves no partial file", () => {
  const root = dir();
  const file = path.join(root, "sub", "beat.json");
  writeAtomic(file, "one");
  writeAtomic(file, "two");
  assert.equal(fs.readFileSync(file, "utf-8"), "two");
  assert.deepEqual(fs.readdirSync(path.join(root, "sub")), ["beat.json"]);

  assert.equal(
    publishExclusive(path.join(root, "review.wave.2", "launch.json"), "{}"),
    true
  );
  assert.ok(fs.existsSync(path.join(root, "review.wave.2", "launch.json")));
});
