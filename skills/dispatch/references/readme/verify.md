# Verify

Use `/dispatch verify: <target>` to run deterministic checks and prove delivered behavior at runtime against its governing intent.

## How it works

```mermaid
flowchart TD
    Target(["🎯 Target or bound plan"]) --> Checks["✅ Layer 1: Deterministic checks<br/>(plan checks or repo test command)"]
    Checks --> Runtime["🧪 Layer 2: Runtime verification<br/>(one verifier, or up to `write-concurrency` lane verifiers at once, drive real behavior)"]
    Runtime --> Report["📋 verification/report.txt<br/>(notes) + claims file<br/>(lanes: verification/&lt;cycle&gt;/lane-&lt;n&gt;/)"]
    Report --> Proof["🧾 Walkthrough Runtime Proof<br/>(claim table, screenshots, limits)"]
```

- **Two layers:** Dispatch runs deterministic checks first (`check run` when a bound plan and session integration exist, or the repository's own test command as a baseline; adjacent plan criteria marked `Parallel: yes` run concurrently), then launches one verifier subagent for runtime verification (notes in `verification/report.txt`), or one per lane when the claims split into independent lanes (notes in `verification/<cycle>/lane-<n>/report.txt`).
- **When it runs automatically:** `implement` runs verification after all tasks integrate and before test cleanup. After code review settles, it runs a targeted re-check if check-failure repairs or accepted review fixes changed proved behavior.
- **Artifacts & limits:** Proof and logs live under the session's `verification/`. One verifier writes `verification/report.txt`; with lanes each lane writes `verification/<cycle>/lane-<n>/report.txt` and its own claims file, and one verification record names them all. `report.txt` holds the verifier's notes and no outcome. The verifier writes a claims file with one graded row per claim: `observed` (drove the real behavior), `tested` (a test or check covers it), `inspected` (read only), `not proved` (with a reason) or `failed` (with an issue). Dispatch adds a `not proved` row for each assigned claim or uncovered requirement that no row grades, including the claims of a lane that returned no claims file. The recorded outcome follows the grades: `proved` means every claim is `observed`; any other grade gives `partial`, which still delivers when no accepted issue stays open. If no verifier launches, Dispatch records a no-op explaining why. Missing tools are reported as limits—Dispatch does not install them.
- **Parallel lanes:** Dispatch fans out only for independent claims, only after checks pass, and only when it saves time. Claims that share a mutable resource (database, port, file, account, checkout path) stay in one lane and run in sequence. A resource named in two lanes is refused before any brief is written; a lane with unknown resources runs alone. Each lane verifier stops a claim that touches a resource its lane does not list and reports a concern. See [verifier lanes](../verifier-lanes.md).
- **Proof section:** The walkthrough `Runtime Proof` section shows a `Grades:` count line for the latest verification of the integration, then its claim table in a collapsed block that opens when a claim `failed` or has embedded screenshots, then limits, concerns and warnings. A standalone run on the working tree or a named revision writes the same section to `verification-summary.md` in the session. The verifier takes screenshots of user-visible claims only where the host already has the tooling; otherwise it reports a limit.
- **Late fixes:** A fix commit that lands after the first proof shows in `status show` and the walkthrough as `re-checked`, `unaffected` with the recorded reason, or `unaddressed`. Delivery is not refused for an unaddressed fix.

For approval rules on actions that change persistent or shared state, send messages, incur charges, or use non-local environments, see [the verify guide](../verbs/verify.md).

## Optional host rule guidance

Add a `## Verification` section to your host rule file to give the verifier repository-specific instructions for launch, health checks, driving flows, evidence, and cleanup:

```markdown
## Verification

- **Launch:** Start the local service with the repository's documented boot command and wait until it accepts requests.
- **Health check:** Query the read-only status endpoint before driving any scenario.
- **Drive:** Exercise the documented user workflow using the disposable test account from the setup guide.
- **Evidence:** Save logs and captured responses in the session's verification directory.
- **Cleanup:** Stop only the instance started for this run while keeping captured evidence intact.
```
