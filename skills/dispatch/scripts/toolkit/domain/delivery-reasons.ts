/** Each reason that `worktree deliver` refuses with; true when the host could have avoided the refusal by checking a documented precondition before the call. */
export const DELIVERY_REASONS = {
  // The confirmation and coverage steps can wait on reviewers or on the user.
  "review-confirmation-required": false,
  "coverage-required": false,
  "review-required": true,
  "checks-required": true,
  "sync-review-required": true,
  "fix-review-lite-required": true,
  "verification-required": true,
  "focus-required": true,
} as const satisfies Record<string, boolean>;

export type DeliveryReason = keyof typeof DELIVERY_REASONS;
