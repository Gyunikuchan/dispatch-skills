import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  isSharingCode,
  isSharingRefusal,
  stripBom,
  strictlyWithin,
  within,
} from "../../../skills/dispatch/scripts/lib/fs-ext.ts";
import {
  isEntry,
  renameRetrying,
  writeAtomic,
} from "../../../skills/dispatch/scripts/lib/node-fs-ext.ts";

const coded = (code: string) => Object.assign(new Error(code), { code });

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "fs-ext-"));

test("isEntry matches a launch path through a directory link, and no other file", () => {
  const root = fs.realpathSync(dir());
  const real = path.join(root, "real");
  fs.mkdirSync(real);

  for (const name of ["entry.ts", "other.ts"]) {
    fs.writeFileSync(path.join(real, name), "");
  }

  const link = path.join(root, "link");
  fs.symlinkSync(real, link, "junction");

  const moduleUrl = pathToFileURL(path.join(real, "entry.ts")).href;

  assert.equal(isEntry(moduleUrl, path.join(real, "entry.ts")), true);
  assert.equal(isEntry(moduleUrl, path.join(link, "entry.ts")), true);
  assert.equal(isEntry(moduleUrl, path.join(link, "other.ts")), false);
  assert.equal(isEntry(moduleUrl, ""), false);
});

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

test("a transient sharing refusal on rename is retried before the rename succeeds", ({
  mock,
}) => {
  let waited = 0;
  mock.method(
    Atomics,
    "wait",
    (_array: Int32Array, _index: number, _value: number, timeout: number) => {
      waited += timeout;

      return "timed-out";
    }
  );
  let generation = "old";

  const sharingViolation = Object.assign(
    new Error("Generation marker is open"),
    { code: "EPERM" }
  );

  renameRetrying("pending.json", "generation.json", {
    os: "win32",
    rename() {
      if (waited < 3200) {
        throw sharingViolation;
      }

      generation = "new";
    },
  });
  assert.equal(generation, "new");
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

test("writeAtomic replaces the target and leaves no partial file", () => {
  const root = dir();
  const file = path.join(root, "sub", "beat.json");
  writeAtomic(file, "one");
  writeAtomic(file, "two");
  assert.equal(fs.readFileSync(file, "utf-8"), "two");
  assert.deepEqual(fs.readdirSync(path.join(root, "sub")), ["beat.json"]);
});
