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

Plan only the assigned increment and implement only its approved pinned plan with the implement verb (`verbs/implement.md` under the fixed controller path above). Start your mandatory increment grounding round from the design context maps and inherited requirements above; they never replace it. Pass the increment session above as `--session` on every session-scoped toolkit call; run no `session init` or `session reactivate`, take no design route and create no increment sessions. Write only the increment plan, session and owned worktrees, including toolkit writes for integration and delivery, and land the verified increment as one caller commit. The parent alone owns design and user records, such as `manual-complete` and approvals; request one with `gate-request`. Rule `inspection:SC<n>` yourself under implement step 10.

Return inline and wait at each checkpoint:

- `checkpoint`: plan path, lint result including warnings, settled review evidence and deviation requests.
- `deviation-request`: proposed change, affected paths or criteria, design difference, evidence and work that can continue.
- `gate-request`: applicable gate, affected work, evidence and required record.
- `result`: delivery state, landed commit, walkthrough path and open concerns, after report and cleanup.
- `blocked`: blocker, retained evidence and work.

Continue the same increment on the parent's ruling, approval or next action.
