// The one table of platform ids, aliases, sandbox support and platform env names. Pure on purpose: `policy` imports it
// (`tests/integration/dependency-direction.test.ts` admits it and `level.ts` as its only `lib` imports), so it holds no
// I/O, clock or environment reads. `platforms/index.ts` `SPECS` stays the runtime registry of runners.
// Per id: `aliases` (spellings that map to it), `sandbox` (the runner accepts the `sandbox` setting, so the adapter must
// declare one), `modelEnv` (variables naming the host model, in precedence order), `sandboxedEnv` (variables whose value,
// or any nonempty value for `null`, marks a host sandbox that blocks platform delegates), `configEnv` (config-home
// variables a delegate inherits from the host), `storeEnv` (the variable that moves the host-side usage store, or `null`;
// not inherited, because the adapter fixes the delegate store). Key order is every printed list's order.
const REGISTRY = {
  claude: {
    aliases: ["claudecode", "claude-code"],
    sandbox: true,
    modelEnv: ["CLAUDE_MODEL", "ANTHROPIC_MODEL"],
    sandboxedEnv: [
      ["SANDBOX_RUNTIME", null],
      ["SANDBOX", "1"],
    ],
    configEnv: ["CLAUDE_CONFIG_DIR"],
    storeEnv: "CLAUDE_CONFIG_DIR",
  },
  agy: {
    aliases: ["antigravity"],
    sandbox: false,
    modelEnv: ["ANTIGRAVITY_MODEL", "GEMINI_MODEL"],
    sandboxedEnv: [],
    configEnv: ["JETSKI_APP_DATA_DIR"],
    storeEnv: "ANTIGRAVITY_APP_DATA_DIR",
  },
  copilot: {
    aliases: ["github-copilot"],
    sandbox: true,
    modelEnv: ["COPILOT_MODEL", "GITHUB_COPILOT_MODEL"],
    sandboxedEnv: [],
    configEnv: [],
    storeEnv: null,
  },
  opencode: {
    aliases: [],
    sandbox: true,
    modelEnv: ["OPENCODE_MODEL"],
    sandboxedEnv: [],
    configEnv: ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"],
    storeEnv: null,
  },
  codex: {
    aliases: ["openai-codex"],
    sandbox: true,
    modelEnv: ["CODEX_MODEL"],
    sandboxedEnv: [],
    configEnv: ["CODEX_HOME"],
    storeEnv: "CODEX_HOME",
  },
} as const;

export type PlatformId = keyof typeof REGISTRY;

/** Ids whose row declares `sandbox: true`. */
export type SandboxPlatformId = {
  [K in PlatformId]: (typeof REGISTRY)[K]["sandbox"] extends true ? K : never;
}[PlatformId];

export const isPlatformId = (value: string): value is PlatformId =>
  Object.hasOwn(REGISTRY, value);

export const PLATFORMS: readonly PlatformId[] =
  Object.keys(REGISTRY).filter(isPlatformId);

const PLATFORM_ALIASES: ReadonlyMap<string, PlatformId> = new Map(
  PLATFORMS.flatMap((id) =>
    [id, ...REGISTRY[id].aliases].map((spelling) => [spelling, id] as const)
  )
);

/** Platforms whose runner accepts the optional `sandbox` setting. */
export const SANDBOX_PLATFORMS: ReadonlySet<string> = new Set(
  PLATFORMS.filter((id) => REGISTRY[id].sandbox)
);

/** Environment variables naming the host model, in precedence order. */
export const modelEnv = (id: PlatformId): readonly string[] =>
  REGISTRY[id].modelEnv;

/** Environment variables and values that mark a host sandbox blocking platform delegates; `null` matches any nonempty value. */
export const sandboxedEnv = (
  id: PlatformId
): readonly (readonly [string, string | null])[] => REGISTRY[id].sandboxedEnv;

/** The canonical id for a key or alias, case-insensitive; an unknown key comes back unchanged. */
export const normalizePlatform = (key: string): string =>
  PLATFORM_ALIASES.get(key.toLowerCase()) ?? key;

/** Config-home variables a delegate inherits from the host; `process-policy.ts` adds them to its whitelist. */
export const configEnv = <K extends PlatformId>(
  id: K
): (typeof REGISTRY)[K]["configEnv"] => REGISTRY[id].configEnv;

/** The variable that moves the host-side usage store root, or `null`. */
export const storeEnv = <K extends PlatformId>(
  id: K
): (typeof REGISTRY)[K]["storeEnv"] => REGISTRY[id].storeEnv;
