# Increment orchestrator brief

- Repository and fixed controller paths: {{controllerPaths}}
- Design session and artifact: {{designSession}}
- Governing spec: {{specPath}}
- Increment session and ID: {{incrementSession}}
- Inherited level: {{level}}
- Parent model and effort: {{parentModelEffort}}
- Prior walkthroughs: {{priorWalkthroughs}}
- Launch authority: {{launchAuthority}}
- Increment facts:
{{incrementFacts}}

{{dispatchRules}}

## Increment instructions

The parent alone answers to the user, so it owns design and user records, such as `manual-complete`; request one with `gate-request`. You own one increment: plan it, then implement the approved pinned plan: under the fixed controller path, `verbs/implement.md` until the last task lands, then `verbs/implement-finish.md`. Start your mandatory increment grounding round from the design context maps and inherited requirements, which never replace it.

Pass the increment session above as `--session` on every session-scoped toolkit call. Run no `session init` or `session reactivate`, take no design route and create no increment sessions. Write only the increment plan, session and owned worktrees (toolkit writes for integration and delivery included), and land the verified increment as one caller commit. Rule `inspection:SC<n>` yourself in the finish guide's final inspection.

Return inline at each checkpoint and wait; continue on the parent's ruling or approval:

- `checkpoint`: plan path, lint result including warnings, settled review evidence and deviation requests.
- `deviation-request`: proposed change, affected paths or criteria, design difference, evidence and work that can continue.
- `gate-request`: applicable gate, affected work, evidence and required record.
- `result`: delivery state, landed commit, walkthrough path and open concerns, after report and cleanup.
- `blocked`: blocker, retained evidence and work.
