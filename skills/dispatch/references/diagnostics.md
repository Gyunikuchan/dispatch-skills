# Diagnostics

Note Dispatch defects in the JSON array `<session>/.state/retro.json` (max 20 items, unique ids). Add a note in the turn the friction happens, beside other calls, because compaction loses it. At each verb's final handoff complete the notes, write `[]` when no file exists, then run `diagnostics render` (`help diagnostics render`).

Item: `{id,component,rule,category,evidence,impact,proposedFix}`; each text one line, at most 512 bytes.

- `id`: 1-48 A-Za-z0-9_- chars.
- `component`: shipped skill-relative file whose change prevents the problem, even if a test or command showed it.
- `rule`: the shipped rule that covers the case, as `<file>.md#<heading>`; `none` when a search finds no such rule or only a toolkit check covers it.
- `category`: `correctness`, `token-economy`, `speed`, `review-convergence`, `instruction-clarity`, `information-access`.
- `evidence`: what the rule should cause and what happened; name a covering check. For a conflict cite both rules.
- `impact`: counted cost (e.g. turns, minutes).
- `proposedFix`: smallest edit. For an existing rule or check, say why it failed and change it, because a second one does not repair the first. A mechanical fault gets a toolkit check, not prose.

Note script faults; conflicting, stale, missing or guessed rules; misleading refusals; unavailable information; workarounds; user corrections of Dispatch; slow or repeated work; defects found late, also after delivery, with the review or check that missed them; rules that cost more than they save; `Dispatch friction` lines.

Add one item per grounding round (request, scope, increment): id `grounding-<phase>`, component `references/grounding.md`, category `information-access`, evidence `changed <n>, missed <n>, host <model>, explorer <model>; <main fact>`. It takes no `rule`. `changed` counts facts that altered a REQ, DEC, scope or plan; `missed`, facts a later step found wrong or absent in the round's result, without the items the result listed as not covered. `impact` and `proposedFix` say what the main fact changed or suggests.

The maintainer may have only the report, so each note must make sense without this session's files. Report only Dispatch issues, with fixes that hold on any repository, and no user source, objective, absolute paths, URLs, emails, UUIDs or secrets. Collection failures never stop the workflow.
