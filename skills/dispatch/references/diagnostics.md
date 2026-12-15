# Diagnostics

When enabled, at each verb's final handoff merge your terse notes into the JSON array at `<session>/.state/retro.json` yourself (unique ids, max 20 defects). With no notes, add nothing; with no file, write `[]`. Then run `diagnostics render` (`help diagnostics render` prints cost and recovery). `[]` is valid empty; missing, unreadable, malformed or non-array input is uncollected.

Item: `{id,component,category,evidence,impact,proposedFix}`.

- `id`: 1-48 A-Za-z0-9_- chars.
- `component`: skill-relative file.
- `category`: `correctness`, `token-economy`, `speed`, `review-convergence`, `instruction-clarity`, `information-access`. Themes: recovery, handoff, workflow-order to `correctness`; tool friction to `instruction-clarity`.
- `evidence`, `impact`, `proposedFix`: one line each, at most 512 bytes.

`instruction-clarity`: two Dispatch rules conflict; wording forced a guess; stale or dangling reference; missing step; misleading refusal or hint text.

Contradiction: `component` is one rule home; `evidence` cites the other as skill-relative file and heading, with no rule text.

Grounding-phase item (`### Grounding` table):

- id: grounding-<phase> component: references/grounding.md category: information-access
- evidence: map <n>, nested <n>, research <n>, not-covered <n>, yield <changed>/<launched>, tokens <per explorer from launch notice, else unavailable>
- `yield` counts nested and research explorers whose reply changed a REQ, DEC, scope or blast radius.
- `impact` and `proposedFix` say keep or change explorer token limits or nesting rules.

Report only Dispatch issues, with fixes that hold on any repository and machine, in Dispatch terms (no user source, objective, absolute paths, URLs, emails, UUIDs or secrets).

The workflow continues when collection or the merge fails.
