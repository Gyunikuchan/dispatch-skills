# Diagnostics

Note whatever in Dispatch misled, slowed or failed anyone in the JSON array `<session>/.state/retro.json` (max 20 items, unique ids), as the maintainer cannot fix what no one reports. Add a note in the turn the friction happens, beside other calls, because compaction loses it. At each verb's final handoff complete the notes, writing `[]` when no file exists, before `report complete`, which renders the report. Run `diagnostics render` only when the verb has no `report complete` call, you add a note after that call, or a warning asks.

Item: `{id,component,rule,category,evidence,impact,proposedFix}`; each text one line, at most 512 bytes.

- `id`: 1-48 A-Za-z0-9_- chars.
- `component`: shipped skill-relative file whose change prevents the problem, even if a test or command showed it.
- `rule`: the shipped rule that covers the case, as `<file>.md#<heading>`; `none` when a search finds no such rule or only a toolkit check covers it.
- `category`: `correctness`, `token-economy`, `speed`, `review-convergence`, `instruction-clarity`, `information-access`.
- `evidence`: what the rule should cause and what happened; name a covering check.
- `impact`: counted cost (e.g. turns, minutes).
- `proposedFix`: smallest edit. For an existing rule or check, say why it failed and change it. A mechanical fault gets a toolkit check, not prose.

Examples: script faults; conflicting, stale, missing or guessed rules; misleading refusals; unavailable information; workarounds; user corrections of Dispatch; slow or repeated work; defects found late, also after delivery, with the review or check that missed them; rules that cost more than they save; `Dispatch friction` lines.

Add one item per grounding round (request, scope, increment): id `grounding-<phase>`, component `references/grounding.md`, category `information-access`, evidence `changed <n>, missed <n>, host <model>, explorer <model>; <main fact>`. It takes no `rule`. `changed` counts facts that altered a REQ, DEC, scope or plan; `missed` counts facts that a later step found wrong or absent in the round's result, except those it listed as not covered.

The maintainer may have only the report, so each note must make sense without this session's files. Report only Dispatch issues, with fixes that hold on any repository, and no user source, objective, absolute paths, URLs, emails, UUIDs or secrets. Collection failures never stop the workflow.
