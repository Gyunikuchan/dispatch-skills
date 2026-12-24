export const defined = <T>(value: T | null | undefined) => {
  if (value === null || value === undefined) {
    throw new TypeError("Expected a defined value.");
  }

  return value;
};

export const opt = <K extends string, V>(key: K, value: V | undefined) => {
  const entry: { [P in K]?: V } = {};

  if (value !== undefined) {
    entry[key] = value;
  }

  return entry;
};

export const keysOf = <K extends string, V>(record: Readonly<Record<K, V>>) =>
  Object.keys(record).filter((key): key is K => Object.hasOwn(record, key));
