// The one table of platform ids, aliases and sandbox support. Pure on purpose: `policy` imports it
// (`tests/integration/dependency-direction.test.ts` admits that single `lib` import), so it holds no
// I/O, clock or environment reads. `platforms/index.ts` `SPECS` stays the runtime registry of runners.

export const PLATFORMS = [
  "claude",
  "agy",
  "copilot",
  "opencode",
  "codex",
] as const;

export type PlatformId = (typeof PLATFORMS)[number];

// Spellings that map to an id; each id also names itself.
const ALIAS_SPELLINGS = [
  ["antigravity", "agy"],
  ["claudecode", "claude"],
  ["claude-code", "claude"],
  ["github-copilot", "copilot"],
  ["openai-codex", "codex"],
] as const satisfies readonly (readonly [string, PlatformId])[];

export const PLATFORM_ALIASES: ReadonlyMap<string, PlatformId> = new Map<
  string,
  PlatformId
>([...PLATFORMS.map((id) => [id, id] as const), ...ALIAS_SPELLINGS]);

/** Platforms whose runner accepts the optional `sandbox` setting. */
export const SANDBOX_PLATFORMS: ReadonlySet<string> = new Set<PlatformId>([
  "claude",
  "copilot",
  "opencode",
  "codex",
]);

/** The canonical id for a key or alias, case-insensitive; an unknown key comes back unchanged. */
export const normalizePlatform = (key: string): string =>
  PLATFORM_ALIASES.get(key.toLowerCase()) ?? key;
