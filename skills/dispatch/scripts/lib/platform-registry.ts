// The one table of platform ids, aliases, sandbox support and platform env names. Pure on purpose: `policy` imports it
// (`tests/integration/dependency-direction.test.ts` admits it and `level.ts` as its only `lib` imports), so it holds no
// I/O, clock or environment reads. `platforms/index.ts` `SPECS` stays the runtime registry of runners.
// Per id: `aliases` (spellings that map to it), `sandbox` (the runner accepts the `sandbox` setting, so the adapter must
// declare one), `sessionEnv` and `modelEnv` (variables naming the host session and the host model, in precedence order),
// `inheritsModelEffort` (a child orchestrator runs on its parent's model and effort), `hostSandbox` (a host sandbox that
// blocks platform delegates: the variables whose value, or any nonempty value for `null`, marks it, and the way out),
// `configEnv` (config-home variables a delegate inherits from the host), `storeEnv` (the variable that moves the host-side
// usage store, or `null`; not inherited, because the adapter fixes the delegate store), `responseBasis` (the record that its
// usage store counts as one model response). Key order is every printed list's order.
const REGISTRY = {
  claude: {
    aliases: ["claudecode", "claude-code"],
    sandbox: true,
    sessionEnv: ["CLAUDE_CODE_SESSION_ID"],
    modelEnv: ["CLAUDE_MODEL", "ANTHROPIC_MODEL"],
    inheritsModelEffort: true,
    hostSandbox: {
      env: [
        ["SANDBOX_RUNTIME", null],
        ["SANDBOX", "1"],
      ],
      help: "Claude Code's sandbox blocks platform delegates; read the sandbox recovery in references/hosts/claude.md from the Dispatch skill root.",
    },
    configEnv: ["CLAUDE_CONFIG_DIR"],
    storeEnv: "CLAUDE_CONFIG_DIR",
    responseBasis: "claude-assistant-message",
  },
  agy: {
    aliases: ["antigravity"],
    sandbox: false,
    sessionEnv: ["ANTIGRAVITY_CONVERSATION_ID"],
    modelEnv: ["ANTIGRAVITY_MODEL", "GEMINI_MODEL"],
    inheritsModelEffort: false,
    hostSandbox: null,
    configEnv: ["JETSKI_APP_DATA_DIR"],
    storeEnv: "ANTIGRAVITY_APP_DATA_DIR",
    responseBasis: "agy-planner-response",
  },
  copilot: {
    aliases: ["github-copilot"],
    sandbox: true,
    sessionEnv: ["COPILOT_AGENT_SESSION_ID", "COPILOT_CLI_SESSION_ID"],
    modelEnv: ["COPILOT_MODEL", "GITHUB_COPILOT_MODEL"],
    inheritsModelEffort: false,
    hostSandbox: null,
    configEnv: [],
    storeEnv: null,
    responseBasis: "copilot-usage-record",
  },
  opencode: {
    aliases: [],
    sandbox: true,
    sessionEnv: ["OPENCODE_SESSION_ID"],
    modelEnv: ["OPENCODE_MODEL"],
    inheritsModelEffort: false,
    hostSandbox: null,
    configEnv: ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"],
    storeEnv: null,
    responseBasis: "opencode-assistant-message",
  },
  codex: {
    aliases: ["openai-codex"],
    sandbox: true,
    sessionEnv: ["CODEX_THREAD_ID"],
    modelEnv: ["CODEX_MODEL"],
    inheritsModelEffort: false,
    hostSandbox: null,
    configEnv: ["CODEX_HOME"],
    storeEnv: "CODEX_HOME",
    responseBasis: "codex-token-count",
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

/** Environment variables naming the host session, in precedence order. */
export const sessionEnv = (id: PlatformId): readonly string[] =>
  REGISTRY[id].sessionEnv;

/** True when a child orchestrator needs no `--parent-model-effort` on this host. */
export const inheritsModelEffort = (id: string) =>
  isPlatformId(id) && REGISTRY[id].inheritsModelEffort;

/** Environment variables naming the host model, in precedence order. */
export const modelEnv = (id: PlatformId): readonly string[] =>
  REGISTRY[id].modelEnv;

interface HostSandbox {
  env: readonly (readonly [string, string | null])[];
  help: string;
}

export const hostSandbox = (id: PlatformId): HostSandbox | null =>
  REGISTRY[id].hostSandbox;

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

export const responseBasis = <K extends PlatformId>(
  id: K
): (typeof REGISTRY)[K]["responseBasis"] => REGISTRY[id].responseBasis;
