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
