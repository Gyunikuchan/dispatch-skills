/** The first bytes of an image of this size, as much as a reader of sizes needs. */
export const pngBytes = (width: number, height: number) => {
  const bytes = Buffer.alloc(33);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);

  return new Uint8Array(bytes);
};

/** An application segment and a table stand before the frame header, as in a saved file. */
export const jpegBytes = (width: number, height: number, frame = 0xc0) => {
  const size = Buffer.alloc(4);
  size.writeUInt16BE(height, 0);
  size.writeUInt16BE(width, 2);

  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0,
    4,
    0,
    0,
    0xff,
    0xc4,
    0,
    3,
    0,
    0xff,
    0xff,
    frame,
    0,
    11,
    8,
    ...size,
    1,
    0,
    0,
    0,
  ]);
};
