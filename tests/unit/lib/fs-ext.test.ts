import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  isEexist,
  isSharingCode,
  isSharingRefusal,
  publishExclusive,
  stripBom,
  strictlyWithin,
  within,
} from "../../../skills/dispatch/scripts/lib/fs-ext.ts";
import { nodeLinkFs } from "../../../skills/dispatch/scripts/lib/node-fs-ext.ts";

const coded = (code: string) => Object.assign(new Error(code), { code });

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "linkfs-"));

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

test("real LinkFs: link to an existing name throws EEXIST; publishExclusive leaves no temp", () => {
  const root = dir();
  const final = path.join(root, "claim.json");
  assert.equal(publishExclusive(nodeLinkFs, final, '{"a":1}'), true);
  assert.equal(publishExclusive(nodeLinkFs, final, '{"a":2}'), false);
  assert.equal(nodeLinkFs.readText(final), '{"a":1}');
  const temp = nodeLinkFs.writeTemp(final, "x");
  assert.throws(
    () => {
      nodeLinkFs.link(temp, final);
    },
    // eslint-disable-next-line promise/prefer-await-to-callbacks -- callback-style mock is the contract under test.
    (error: unknown) => isEexist(error)
  );
  nodeLinkFs.remove(temp);
  assert.deepEqual(nodeLinkFs.list(root), ["claim.json"]);
});

test("real LinkFs: writeAtomic replaces the target and leaves no partial file", () => {
  const root = dir();
  assert.equal(nodeLinkFs.readText(path.join(root, "missing")), null);
  assert.deepEqual(nodeLinkFs.list(path.join(root, "missing")), []);

  const file = path.join(root, "sub", "beat.json");
  nodeLinkFs.writeAtomic(file, "one");
  nodeLinkFs.writeAtomic(file, "two");
  assert.equal(nodeLinkFs.readText(file), "two");
  assert.deepEqual(nodeLinkFs.list(path.join(root, "sub")), ["beat.json"]);

  assert.equal(
    publishExclusive(
      nodeLinkFs,
      path.join(root, "review.wave.2", "launch.json"),
      "{}"
    ),
    true
  );
  assert.ok(fs.existsSync(path.join(root, "review.wave.2", "launch.json")));
});
