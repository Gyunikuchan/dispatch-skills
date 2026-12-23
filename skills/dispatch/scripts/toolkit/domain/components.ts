const files = (dir: string, names: readonly string[], ext: string) =>
  names.map((name) => `${dir}/${name}${ext}`);

/** Dispatch-owned files a finding may name, relative to the skill root; mirrors the shipped tree. */
// oxfmt-ignore
export const COMPONENTS: ReadonlySet<string> = new Set([
  // BEGIN GENERATED: diagnostic components
  "SKILL.md",
  ...files("references", ["artifact-readability","decision-frame","diagnostics-format","diagnostics","glossary","grounding","platforms","quality-bar","review-coverage","review-rules","self-build","spec-authoring","spec-stage","toolkit","worktree-cleanup"], ".md"),
  ...files("references/hosts", ["agy","claude","codex","copilot","opencode","windows"], ".md"),
  "references/pricing.json",
  ...files("references/readme", ["concepts","configuration","design","implement","plan","review","troubleshooting","verify"], ".md"),
  ...files("references/templates", ["context-map","design","dispatch-rules","explorer-brief","fix-review-lite-brief","increment-orchestrator-brief","plan","quality-bar","review-prompt-code","review-prompt-design","review-prompt-plan","review-prompt","review-severity","spec","test-cleanup-brief","verifier-brief","walkthrough","writer-brief"], ".md"),
  ...files("references/verbs", ["design","implement","plan","review","verify"], ".md"),
  "scripts/dispatch.ts",
  ...files("scripts/lib", ["canonical-markdown","config","failure-class","fs-ext","hash","integrity","json","level","node-fs-ext","opencode-db","platform-registry","platform","pricing","quota-record","quota-store","session-db","session-paths","session","settle-bounded","sqlite","tool-error"], ".ts"),
  ...files("scripts/lib/usage", ["adapters","agy","bands","claude","codex","copilot","delegate","dispatch-role","index","opencode","read","rows"], ".ts"),
  "scripts/package.json",
  ...files("scripts/platforms", ["agy","claude","codex","copilot","discovery","index","node-process","opencode-runtime","opencode","os-path","probe","process-policy","response","runner","sensitive-paths","session-usage","types"], ".ts"),
  ...files("scripts/policy", ["cascade","quota","roster"], ".ts"),
  ...files("scripts/toolkit", ["artifacts","bind-path","brief-orchestrator","brief-shared","brief-utility","brief-verifier","brief","caller-sync","capture-store","check","claim-table","cleanup-checkpoint","cleanup-lanes","cli","confirmations","contained-path","contracts","controller-capture","coverage","delegate","deliver","delivery-gates","diagnostics-capture","diagnostics-hosts","diagnostics-launches","diagnostics-rounds","diagnostics-timeline","diagnostics-yield","diagnostics","dispatch-rules","doctor","evidence","fanout","findings","fix-review-lite","git","handler","hints","host-config","increments","input","inspection-sync","integrate","integration-state","integration","land","ledger-command","ledger","lint-command","lint","lock","narrow","node-deps","output","plan-view","prompts","proof-view","records","report","review-capture","review-checkout","review-findings","review-fix","review-notices","review-packet","review-round","review-state","review","session-commands","status","template-blocks","verification-layout","verification-record","walkthrough","worktree-cleanup","writers"], ".ts"),
  ...files("scripts/toolkit/domain", ["blocker","citations","code-symbol","components","context","cost-coverage","cost-drivers","defined","design","diagnostic-events","diagnostics-facts","diagnostics-gates","diagnostics-heuristics","diagnostics-json","diagnostics-model","diagnostics-render","diagnostics-types","diagnostics-usage","document-lint","fix-review-lite","format","gate","ids","invocation-rows","markdown-structure","plan-changes","plan-criteria","plan-draft","plan-graph","plan-lint","plan-parse","plan-schema","plan-task-map","plan-verification","plan-views","plan","prompt","recovery","relative-path","report-findings","report-sections","report-values","report-vocabulary","report","response-rows","round-timing","sanitize","severity","spec","stable-value","types","usage-math","usage-units"], ".ts"),
  ...files("scripts/toolkit/fanout", ["native","state","voice","wave"], ".ts"),
  // END GENERATED: diagnostic components
]);
