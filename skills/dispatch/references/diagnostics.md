# Diagnostics

Note Dispatch defects in the JSON array `<session>/.state/retro.json` (max 20 items, unique ids). Add a note in the turn the friction happens, beside other calls, because compaction loses it. At each verb's final handoff complete the notes, write `[]` when no file exists, then run `diagnostics render` (`help diagnostics render`).

Item: `{id,component,category,evidence,impact,proposedFix}`; each text one line, at most 512 bytes.

- `id`: 1-48 A-Za-z0-9_- chars.
- `component`: shipped skill-relative file whose change prevents the problem, even if a test or command showed it.
- `category`: `correctness`, `token-economy`, `speed`, `review-convergence`, `instruction-clarity`, `information-access`.
- `evidence`: rule (heading or step), what it should cause, what happened. For a conflict cite both rules.
- `impact`: counted cost (e.g. turns, minutes).
- `proposedFix`: smallest edit; change or remove a rule before adding one.

Note script faults; conflicting, stale, missing or guessed rules; misleading refusals; unavailable information; workarounds; user corrections of Dispatch; slow or repeated work; late findings; rules that cost more than they save; `Dispatch friction` lines.

Add one item per grounding round (request, scope, increment): id `grounding-<phase>`, component `references/grounding.md`, category `information-access`, evidence `changed <n>, missed <n>, host <model>, explorer <model>; <main fact>`. `changed` counts facts that altered a REQ, DEC, scope or plan; `missed`, facts found later that it should have found. `impact` and `proposedFix` say what the main fact changed or suggests.

Report only Dispatch issues, with fixes that hold on any repository, and no user source, objective, absolute paths, URLs, emails, UUIDs or secrets. Collection failures never stop the workflow.
