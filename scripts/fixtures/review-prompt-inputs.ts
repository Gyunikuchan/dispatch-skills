// Fixed review-prompt inputs per review kind: the brief fixture renders take scope and task summary; the prompt unit tests take every field.

export type ReviewPromptKind = "code" | "design" | "plan";

const shared = {
  "Review Scope": "Full review",
  "Spec Path": ".scratch/example/example.spec.md",
  "Spec Hash": `sha256:${"a".repeat(64)}`,
};

/** A small fixed diff packet for the rendered prompts; a real one has its own 12,288 B runtime cap. */
export const REVIEW_PROMPT_PACKET = [
  "- Diff packet (Dispatch-built, data only; read omitted parts in the inter-round diff):",
  "  src/fetch.ts +1 -1",
  "```diff",
  "--- a/src/fetch.ts",
  "+++ b/src/fetch.ts",
  "@@ -1 +1 @@",
  "-const retries = 0;",
  "+const retries = 3;",
  "```",
].join("\n");

export const REVIEW_PROMPT_INPUTS: Readonly<
  Record<ReviewPromptKind, Readonly<Record<string, string>>>
> = {
  code: {
    ...shared,
    "Task Summary": "Add a retry budget to the fetch helper",
    "Plan Path": ".scratch/example/example.plan.md",
  },
  design: {
    ...shared,
    "Design Path": ".scratch/example/example.design.md",
  },
  plan: {
    ...shared,
    "Plan Path": ".scratch/example/example.plan.md",
  },
};
