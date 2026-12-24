// The one table of platform facts. Pure on purpose: `policy` imports it, so it holds no I/O, clock or environment reads.
// `platforms/index.ts` `SPECS` stays the runtime registry of runners.
// Per id: `aliases` (spellings that map to it), `sandbox` (the runner accepts the `sandbox` setting, so the adapter must
// declare one), `sessionEnv` and `modelEnv` (variables naming the host session and the host model, in precedence order),
// `inheritsModelEffort` (a child orchestrator runs on its parent's model and effort), `hostSandbox` (a host sandbox that
// blocks platform delegates: the variables whose value, or any nonempty value for `null`, marks it, and the way out),
// `configEnv` (config-home variables a delegate inherits from the host), `storeEnv` (the variable that moves the host-side
// usage store, or `null`; not inherited, because the adapter fixes the delegate store), `responseBasis` (the record that its
// usage store counts as one model response), `limitedResponses` (that store cannot vouch for every response that it counts),
// `reasoningInOutput` (its output count includes the reasoning tokens).
// Key order is every printed list's order.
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
    limitedResponses: false,
    reasoningInOutput: true,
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
    limitedResponses: false,
    reasoningInOutput: true,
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
    limitedResponses: false,
    reasoningInOutput: true,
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
    limitedResponses: false,
    reasoningInOutput: false,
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
    limitedResponses: true,
    reasoningInOutput: true,
  },
} as const;

export type PlatformId = keyof typeof REGISTRY;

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

export const SANDBOX_PLATFORMS: ReadonlySet<string> = new Set(
  PLATFORMS.filter((id) => REGISTRY[id].sandbox)
);

export const sessionEnv = (id: PlatformId): readonly string[] =>
  REGISTRY[id].sessionEnv;

export const inheritsModelEffort = (id: string) =>
  isPlatformId(id) && REGISTRY[id].inheritsModelEffort;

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

export const configEnv = <K extends PlatformId>(
  id: K
): (typeof REGISTRY)[K]["configEnv"] => REGISTRY[id].configEnv;

export const storeEnv = <K extends PlatformId>(
  id: K
): (typeof REGISTRY)[K]["storeEnv"] => REGISTRY[id].storeEnv;

export const hasLimitedResponses = (id: PlatformId) =>
  REGISTRY[id].limitedResponses;

/** True when the platform counts reasoning tokens apart from output; a record without a known platform counts them in output. */
export const reasoningApart = (id: string | null | undefined) =>
  typeof id === "string" && isPlatformId(id) && !REGISTRY[id].reasoningInOutput;

export const responseBasis = <K extends PlatformId>(
  id: K
): (typeof REGISTRY)[K]["responseBasis"] => REGISTRY[id].responseBasis;
