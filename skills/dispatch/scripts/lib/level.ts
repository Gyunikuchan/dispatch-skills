// Run levels, lowest first. Pure on purpose: `policy` imports it, under the same rule as `platform-registry.ts`.

export const LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export type Level = (typeof LEVELS)[number];

export type LevelMap<T> = Partial<Record<Level, T>>;

export const DEFAULT_LEVEL: Level = "medium";

export const isLevel = (value: unknown): value is Level =>
  LEVELS.some((level) => level === value);

/** Levels a run may use only after the user records them. */
export const isUserLevel = (value: unknown): boolean =>
  isLevel(value) && LEVELS.indexOf(value) >= LEVELS.indexOf("xhigh");
