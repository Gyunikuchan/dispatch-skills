// The pixel size of a PNG or JPEG image, read from bytes that nothing has validated.

export interface ImageSize {
  width: number;
  height: number;
}

const PNG_START = [
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
];

const pngSize = (view: DataView) =>
  view.byteLength >= 24 &&
  PNG_START.every((byte, at) => view.getUint8(at) === byte)
    ? { width: view.getUint32(16), height: view.getUint32(20) }
    : undefined;

/** The frame headers; the other markers from C0 to CF hold tables. */
const isFrameStart = (marker: number) =>
  marker >= 0xc0 &&
  marker <= 0xcf &&
  marker !== 0xc4 &&
  marker !== 0xc8 &&
  marker !== 0xcc;

/** A marker that no length follows. */
const standsAlone = (marker: number) =>
  marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8);

const jpegSize = (view: DataView) => {
  if (view.byteLength < 2 || view.getUint16(0) !== 0xff_d8) {
    return null;
  }

  let at = 2;

  // Each pass moves forward, so every input ends.
  while (at + 1 < view.byteLength && view.getUint8(at) === 0xff) {
    const marker = view.getUint8(at + 1);

    if (marker === 0xff) {
      at += 1;
    } else if (standsAlone(marker)) {
      at += 2;
    } else {
      // The image data or its end came before any frame header.
      if (marker === 0xda || marker === 0xd9 || at + 4 > view.byteLength) {
        return null;
      }

      const length = view.getUint16(at + 2);

      if (isFrameStart(marker)) {
        return at + 9 <= view.byteLength
          ? { width: view.getUint16(at + 7), height: view.getUint16(at + 5) }
          : null;
      }

      if (length < 2) {
        return null;
      }

      at += 2 + length;
    }
  }

  return null;
};

/** Undefined for another format, for bytes that are cut short or malformed, and for a zero side. */
export const imageSize = (bytes: Uint8Array): ImageSize | undefined => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = pngSize(view) ?? jpegSize(view);

  return size && size.width > 0 && size.height > 0 ? size : undefined;
};
