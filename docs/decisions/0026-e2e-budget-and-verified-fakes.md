# ADR 0026: E2E wall budget and verified fakes

- **Status**: Accepted
- **Date**: 2026-12-13
- **Audience**: Maintainers

## Context

Agents run `npm run test:e2e` and wait for it. A wait longer than the prompt-cache lifetime costs a cache miss on the next turn. The suite took 316 s wall at 4 workers on a 16-core Windows host (1,132 s summed test time). Two causes set that time. First, `node --test` runs the tests of one file serially, and `toolkit-deliver.test.ts` alone ran about 216 s at 8 workers. Second, each test started real Git processes at about 56 ms each; one recovery test started 563. With 8 workers, the summed test time rose 42 %, because process starts contend for the host.

## Decision

- **Budget:** `npm run test:e2e` stays within 180 s wall, and each e2e file stays within 60 s. `scripts/test-reporter.ts` warns when either budget is exceeded and never fails the run, because the budget protects agent cost, not correctness. The e2e runner uses half the cores, with a minimum of 4. On the measured host, more workers increased the summed time more than they reduced wall time.
- **Tier rule:** Logic (refusals, gates, ledger records, recovery routing, output shaping) is tested in the unit tier through fakes on the existing ports: `CliDeps.run` / `GitDeps.run`, `ProcessPort`, `ProbeSpawnPort`, the session database factory and the memory FS. `tests/e2e/` keeps only oracles that need real Git (staged index, merge, cherry-pick, conflicts, hooks), real process lifecycle, or real OS file semantics (held handles, links, cross-process SQLite).
- **Verified fakes:** A fake models state; it does not replay the calls the code makes. A test that asserts the code's own call sequence only mirrors the implementation. Each fake that stands in for a real dependency has a contract: one scenario table in `tests/helpers/*-contract.ts` runs against the fake in the unit tier and against the real dependency in `tests/e2e/*-contract.test.ts`. If the two disagree, the fake is wrong. Contracts exist for Git (`git-model.ts`), `ProcessPort` and `ProbeSpawnPort`; `tests/unit/lib/session-db.test.ts` already runs both database factories.
- **Git model scope:** `tests/unit/toolkit/helpers/git-model.ts` models refs, commits, trees, ancestry, temporary indexes keyed by `GIT_INDEX_FILE` and worktree registration, plus fault injection. The repository index is modelled as equal to HEAD. Merges, cherry-pick, rebase, hooks and staged state stay real Git in e2e, because a model of them would be a Git emulator that needs its own maintenance. An unmodelled command throws.
- **Agent wait rule:** `AGENTS.md` runs `npm run test:e2e` after `npm run maintain`, never beside it, because both suites start processes on every core.

## Consequences

- **Outcome:** 316 s to 156–174 s wall over six runs at 8 workers on the measured host, with no file over 45 s. E2E tests went from 220 to 176; the moved logic runs in the unit tier in milliseconds.
- **Cost:** The fakes and contract tables are test code to maintain. A new Git command in production code needs either a model extension with a contract scenario, or an e2e test.
- **Rejected:** In-file `concurrency` (several e2e tests replace `node:fs` methods with process-global `t.mock.method`); a full in-process Git implementation (no worktree support, and a second implementation to keep correct); scripted argv-replay fakes (they mirror the implementation).
