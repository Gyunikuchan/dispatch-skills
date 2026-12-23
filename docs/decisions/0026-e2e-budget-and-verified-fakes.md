# ADR 0026: E2E wall budget and verified fakes

- **Status**: Accepted
- **Date**: 2026-12-13
- **Updated**: 2026-12-23
- **Audience**: Maintainers

## Context

Agents run `npm run test:e2e` and wait for it. A wait longer than the prompt-cache lifetime costs a cache miss on the next turn. Two things make an e2e suite slow: `node --test` runs the tests of one file serially, and each real Git process costs start time (about 56 ms on the measured Windows host). More workers do not fix it, because process starts contend for the host.

## Decision

- **Budget:** `E2E_WALL_BUDGET_MS` and `E2E_FILE_BUDGET_MS` in [`test-reporter.ts`](../../scripts/test-reporter.ts). The reporter warns and never fails the run, because the budget protects agent cost, not correctness.
- **Workers:** `E2E_CONCURRENCY` in [`run-tests.ts`](../../scripts/run-tests.ts) is below the core count, because on the measured host more workers raised the summed test time more than they cut wall time.
- **Operating rule:** [`AGENTS.md`](../../AGENTS.md#verification) sets the test layers and the order of the suites.
- **Fake the ports:** Logic is tested in the unit tier through fakes on the existing ports (`CliDeps.run` / `GitDeps.run`, `ProcessPort`, `ProbeSpawnPort`, the session database factory and the memory FS). `tests/e2e/` keeps only oracles that need real Git, real process lifecycle or real OS file semantics.
- **Verified fakes:** A fake models state; it does not replay the calls that the code makes, because such a test only mirrors the implementation. Each fake for a real dependency has a contract: one scenario table in `tests/helpers/*-contract.ts` runs against the fake in the unit tier and against the real dependency in `tests/e2e/`. If the two disagree, the fake is wrong.
- **Git model scope:** `tests/unit/toolkit/helpers/git-model.ts` models refs, objects, temporary indexes and worktree registration, with the repository index equal to HEAD. Merges, cherry-pick, rebase, hooks and staged state stay real Git in e2e, because a model of them would be a Git emulator with its own maintenance. An unmodelled command throws.

## Consequences

- **Outcome:** 316 s to 156–174 s wall over six runs at 8 workers on the measured host, with no file over 45 s.
- **Cost:** The fakes and contract tables are test code to maintain. A new Git command in production code needs a model extension with a contract scenario, or an e2e test.
- **Rejected: in-file `concurrency`.** Several e2e tests replace `node:fs` methods with process-global `t.mock.method`.
- **Rejected: a full in-process Git implementation.** It has no worktree support and is a second implementation to keep correct.
- **Rejected: scripted argv-replay fakes.** They mirror the implementation.
