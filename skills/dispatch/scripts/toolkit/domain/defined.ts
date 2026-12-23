/** Narrows a value that a surrounding invariant guarantees; a broken invariant fails here. */
export const defined = <T>(value: T | null | undefined) => {
  if (value === null || value === undefined) {
    throw new TypeError("Expected a defined value.");
  }

  return value;
};

/** One entry to spread, or none when the value is absent. */
export const opt = <K extends string, V>(key: K, value: V | undefined) => {
  const entry: { [P in K]?: V } = {};

  if (value !== undefined) {
    entry[key] = value;
  }

  return entry;
};

/** The keys of a record literal, in order. */
export const keysOf = <K extends string, V>(record: Readonly<Record<K, V>>) =>
  Object.keys(record).filter((key): key is K => Object.hasOwn(record, key));
