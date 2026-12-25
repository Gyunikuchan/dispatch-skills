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
  ...files("references/templates", ["cold-read-brief","context-map","design","dispatch-rules","explorer-brief","fix-review-lite-brief","increment-orchestrator-brief","plan","quality-bar","review-prompt-code","review-prompt-design","review-prompt-plan","review-prompt","review-severity","spec","verifier-brief","walkthrough","writer-brief"], ".md"),
  ...files("references/verbs", ["design","implement-finish","implement","plan","review","verify"], ".md"),
  "scripts/dispatch.ts",
  ...files("scripts/lib", ["canonical-markdown","config-types","config","cost","escape-regexp","failure-class","fs-ext","hash","integrity","json","level","node-fs-ext","platform-registry","platform","pricing","quota-record","quota-store","session-db","session-id","session-paths","session","settle-bounded","sqlite","tool-error"], ".ts"),
  ...files("scripts/lib/usage", ["adapters","agy","bands","claude","codex","copilot","delegate","dispatch-role","index","opencode-db","opencode","read","rows"], ".ts"),
  "scripts/package.json",
  ...files("scripts/platforms", ["agy","claude","codex","copilot","discovery","index","launch-prompt","measure","next-launch","node-process","opencode-runtime","opencode","os-path","owned-process","probe","process-policy","response","runner","sensitive-paths","types"], ".ts"),
  ...files("scripts/policy", ["cascade","quota","roster"], ".ts"),
  ...files("scripts/toolkit", ["accepted-fixes","append-rules","artifacts","bind-path","brief-orchestrator","brief-shared","brief-utility","brief-values","brief-verifier","brief","call","caller-sync","caller-tree","capture-store","check","claim-table","claims-lint","cli-health","cli","cold-read","commit","confirmations","contained-path","contracts","controller-capture","coverage","delegate","delegated-approval","deliver","delivered-diff","delivery-gates","diagnostics-capture","diagnostics-hosts","diagnostics-launches","diagnostics-rounds","diagnostics-timeline","diagnostics-yield","diagnostics","dispatch-rules","doctor","evidence","fanout","findings","fix-commit","fix-review-lite","gates","git","handler","hints","host-config","increments","input","inspection-sync","integrate","integration-state","integration","land","late-fix-paths","ledger-append","ledger-command","ledger","lint-command","lint","lite-debt","lock","narrow","node-deps","output","plan-view","prompts","proof-view","records","refs","report","repository-reports","retro","review-admission","review-binding","review-capture","review-checkout","review-findings","review-lookups","review-notices","review-packet","review-resume","review-round-plan","review-round-publish","review-round-view","review-round","review-state","review","session-checkout","session-commands","session-scope","status","stored-file","story-state","template-blocks","verification-layout","verification-record","verification-state","verification-summary","walkthrough-page","walkthrough-style","worktree-cleanup","worktree-control","writer-state","writers"], ".ts"),
  ...files("scripts/toolkit/domain", ["blocker","citations","code-symbol","components","context","cost-coverage","cost-drivers","defined","design","diagnostic-events","diagnostics-facts","diagnostics-gates","diagnostics-heuristics","diagnostics-json","diagnostics-model","diagnostics-render","diagnostics-types","diagnostics-usage","document-lint","finding-identity","finding-units","fix-review-lite","format","gate","glance","html","ids","invocation-rows","markdown-structure","patch","phase-names","plan-changes","plan-criteria","plan-graph","plan-parse","plan-paths","plan-schema","plan-task-map","plan-trace","plan-verification","plan-views","prerequisite-graph","prompt","quality-families","recovery","relative-path","report-findings","report-sections","report-values","report-vocabulary","report-warnings","response-rows","retro-notes","review-reply","round-timing","sanitize","severity","skip-blockers","spec","story","types","usage-math","usage-units"], ".ts"),
  ...files("scripts/toolkit/fanout", ["cascade","launch","native","reserve","step","store","voice-session","voice","wrap-up"], ".ts"),
  // END GENERATED: diagnostic components
]);
