import assert from "node:assert/strict";
import { test } from "node:test";

import { imageSize } from "../../../../skills/dispatch/scripts/toolkit/domain/image-size.ts";
import { jpegBytes, pngBytes } from "../../../helpers/image-bytes.ts";

test("imageSize reads the width and height of PNG and JPEG bytes, also inside a larger buffer", () => {
  const size = { width: 390, height: 2400 };
  const png = pngBytes(390, 2400);

  assert.deepEqual(imageSize(png), size);
  assert.deepEqual(imageSize(jpegBytes(390, 2400)), size);
  assert.deepEqual(imageSize(jpegBytes(390, 2400, 0xc2)), size);
  assert.deepEqual(imageSize(new Uint8Array([9, ...png]).subarray(1)), size);
});

test("imageSize gives nothing for another format, cut or malformed bytes and a zero side", () => {
  const jpeg = jpegBytes(390, 2400);

  for (const bytes of [
    new Uint8Array(),
    new TextEncoder().encode("GIF89a, and then enough bytes to hold a size"),
    pngBytes(390, 2400).subarray(0, 23),
    pngBytes(0, 2400),
    jpegBytes(390, 0),
    jpeg.subarray(0, 22),
    // A segment length too small to move on, and image data before any frame header.
    new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]),
    new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2, 0, 0]),
    new Uint8Array([0xff, 0xd8, ...Array.from({ length: 64 }, () => 0xff)]),
  ]) {
    assert.equal(imageSize(bytes), undefined);
  }
});
