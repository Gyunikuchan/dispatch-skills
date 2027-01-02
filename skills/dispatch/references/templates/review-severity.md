# Review severity rubric

Shared by `review-prompt.md` (slots `rubric`, `grounding`) and orchestrator rulings.

## rubric

Rate each finding on `impact` and `trigger`; never report `severity` (the toolkit derives it).

- `impact`: `critical` — security breach or irreversible data loss (`defect` names the boundary/data); `blocks` — promised outcome or binding constraint fails; `degrades` — lowers outcome without blocking (max for defects a type check, test or planned command catches before delivery); `minor` — negligible or optional.
- `trigger`: `realistic` — normal use, one plausible fault or untrusted input hits it, or it stands in the artifact (broken host rule, unclear code, needless coupling, untested code, ambiguous criterion); `contrived` — needs two rare conditions, exact-instant failure, unsupported env, contrived input, breached internal contract or speculation, unless normal use makes it common.

| `impact` | `trigger: realistic` | `trigger: contrived` |
|---|---|---|
| `critical` | `MUST` | `MUST` |
| `blocks` | `MUST` | `SHOULD` |
| `degrades` | `SHOULD` | `CONSIDER` |
| `minor` | `CONSIDER` | `CONSIDER` |

Omit `contrived` `degrades`/`minor` findings (upkeep exceeds value) unless `standards` or `maintainability`. Keep all `critical` and `contrived` `blocks`.

## grounding

- Ground each finding in a trigger path (caller, input, fault), host rule, measurable cost or vulnerability class; one per defective predicate, listing every reachable state.
- Coupling/simplicity findings name removed concepts, files or paths. Apply Proportionality: host-rule and reachable intent or correctness defects qualify, preference never.
- Spec DECs, Non-goals, approved governing decisions except the artifact's own, and earlier rulings are closed: contest by name only with unweighed evidence. Re-verify accepted `MUST`s at source; keep open while the defect remains.
