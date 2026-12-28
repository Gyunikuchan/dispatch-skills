/** Protobuf varint bytes; BigInt keeps values above 2^31 exact. */
const encodeVarint = (val: number | bigint) => {
  const bytes: number[] = [];
  let n = BigInt(val);

  while (n > 0x7fn) {
    // oxlint-disable-next-line eslint/no-bitwise -- wire-format varint encoding requires bitwise operations
    bytes.push(Number((n & 0x7fn) | 0x80n));
    // oxlint-disable-next-line eslint/no-bitwise -- wire-format varint encoding requires bitwise operations
    n >>= 7n;
  }

  // oxlint-disable-next-line eslint/no-bitwise -- wire-format varint encoding requires bitwise operations
  bytes.push(Number(n & 0x7fn));

  return bytes;
};

const encodeTag = (fieldNum: number, wireType: number) =>
  // oxlint-disable-next-line eslint/no-bitwise -- wire-format varint encoding requires bitwise operations
  encodeVarint((fieldNum << 3) | wireType);

const encodeLengthDelimited = (
  fieldNum: number,
  content: Uint8Array | number[] | string
) => {
  const buf =
    typeof content === "string"
      ? Buffer.from(content, "utf-8")
      : Buffer.from(content);

  return [...encodeTag(fieldNum, 2), ...encodeVarint(buf.length), ...buf];
};

/** One agy `gen_metadata` blob: counters under field 4 (input 2, output 3, cache read 5, reasoning 9), model slug 19, `last_step_index` key-value 20, display name 21; `unknownField` puts first a fixed64 field 99 that the decoder must skip to read the rest. */
export const buildGenMetadataBlob = (options: {
  input?: number;
  output?: number;
  cacheRead?: number;
  reasoning?: number;
  modelSlug?: string;
  displayName?: string;
  lastStepIndex?: number;
  unknownField?: boolean;
}) => {
  const tag1Fields: number[] = [];
  const counters: number[] = [];

  if (options.unknownField === true) {
    tag1Fields.push(...encodeTag(99, 1), 1, 2, 3, 4, 5, 6, 7, 8);
  }

  if (options.input !== undefined) {
    counters.push(...encodeTag(2, 0), ...encodeVarint(options.input));
  }

  if (options.output !== undefined) {
    counters.push(...encodeTag(3, 0), ...encodeVarint(options.output));
  }

  if (options.cacheRead !== undefined) {
    counters.push(...encodeTag(5, 0), ...encodeVarint(options.cacheRead));
  }

  if (options.reasoning !== undefined) {
    counters.push(...encodeTag(9, 0), ...encodeVarint(options.reasoning));
  }

  if (counters.length > 0) {
    tag1Fields.push(...encodeLengthDelimited(4, counters));
  }

  if (options.modelSlug !== undefined) {
    tag1Fields.push(...encodeLengthDelimited(19, options.modelSlug));
  }

  if (options.lastStepIndex !== undefined) {
    const kv = [
      ...encodeLengthDelimited(1, "last_step_index"),
      ...encodeLengthDelimited(2, String(options.lastStepIndex)),
    ];

    tag1Fields.push(...encodeLengthDelimited(20, kv));
  }

  if (options.displayName !== undefined) {
    tag1Fields.push(...encodeLengthDelimited(21, options.displayName));
  }

  return new Uint8Array(encodeLengthDelimited(1, tag1Fields));
};
