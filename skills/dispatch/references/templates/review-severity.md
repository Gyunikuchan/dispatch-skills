# Review severity rubric

Shared by `review-prompt.md` (slots `rubric`, `grounding`) and orchestrator rulings.

## rubric

Rate each finding on `impact` and `trigger`; never report `severity`, which the toolkit derives.

- `impact`: `critical` — security breach or irreversible data loss (`defect` names the boundary crossed or data lost); `blocks` — the promised outcome or a binding constraint fails; `degrades` — lowers the outcome without blocking; `minor` — negligible effect or optional improvement.
- `trigger`: `realistic` — normal use, one plausible fault or attacker-controlled input at a trust boundary produces it, or a host-rule, convention, maintainability or simplicity defect exists in the artifact; `contrived` — needs several independent faults, contrived input, a breached internal contract or a speculative hypothetical.

| `impact` | `trigger: realistic` | `trigger: contrived` |
|---|---|---|
| `critical` | `MUST` | `MUST` |
| `blocks` | `MUST` | `SHOULD` |
| `degrades` | `SHOULD` | `CONSIDER` |
| `minor` | `CONSIDER` | `CONSIDER` |

Resolve `MUST` first, then `SHOULD`; `CONSIDER` is optional. Omit a `contrived` `degrades` or `minor` finding (it costs more to fix than it returns) unless it is `standards` or `maintainability`. A contrived `blocks` finding and any `critical` finding stay.

## grounding

- Ground each finding in a failure and its trigger path (caller, input, fault), a host rule, a measurable cost or a known vulnerability class; one per defective predicate, listing every reachable state.
- A coupling or simplicity finding names the concepts, files or code paths removed. Outside the simplicity floor, harm must exceed the fix's code and reading cost; host-rule and reachable intent or correctness defects do, preference never.
- Spec Decisions and Non-goals, approved governing decisions except the artifact's own, and earlier rulings are closed: contest one by name with unweighed evidence. Re-verify an accepted `MUST` at source: it stays open while its defect does.
