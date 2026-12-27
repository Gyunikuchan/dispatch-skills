# ADR 0025: Per-session SQLite store

- **Status**: Accepted
- **Date**: 2026-12-12
- **Updated**: 2026-12-27
- **Audience**: Maintainers

## Context

Tool-internal session state needs durable, atomic and queryable writes. In separate files, each store carries its own lock, torn-write repair and publish code, and a maintainer cannot query state across stores. This ADR owns storage, transactions and leases. [ADR 0013](0013-toolkit-and-ledger.md) owns record kinds, idempotency and authority.

## Decision

- **Store boundary:** Each session folder holds one `session.db` (`node:sqlite`, no dependency) for the tool records and leases. Files that agents, platform delegates, Git or the orchestrator read or write by path stay files, because a handoff read through a tool call costs every agent a call per read.
- **Review fan-out stays in files:** Its JSON shares folders with the handoff files, and `pending.json` is renamed to `findings.json`.
- **Schema and views:** [Inspect a session database](../../skills/dispatch/references/readme/troubleshooting.md#inspect-a-session-database) lists them.
- **No migration:** An older session layout or schema version refuses `legacy-session`, and an unknown version refuses as unreadable. Retained sessions are local scratch, and legacy support would be code to maintain.
- **Connections:** Each operation opens its own connection and closes it before it returns, so no journal side file remains and Windows can delete the folder.
- **Transactions:** A write is one short, synchronous `BEGIN IMMEDIATE` transaction that rolls back on a throw and never spans an `await`. The database uses the rollback journal with full synchronous writes. A connection still busy after `BUSY_TIMEOUT_MS` refuses `lock-held` and writes nothing.
- **Leases:** A lease row serializes a section longer than one transaction: ledger writers (they wait up to `LOCK_WAIT_MS`), the rounds of one review, and the `delegate run` calls with one question digest (the last two do not wait). The section runs with no transaction open, and release deletes the row only while it still names the owner.
- **Takeover:** A lease held by a dead process on the same host is taken over. A lease on another host never is.
- **Locks outside the database:** `withLockFile` stays for the repository delivery lock, which spans sessions ([ADR 0013](0013-toolkit-and-ledger.md)). The `.claim-<id>` directory at the session root stays, because it serializes creators before a database exists.
- **Loader:** `node:sqlite` loads on first use only, so actions with no session state do not load it. The loader drops only the SQLite `ExperimentalWarning`, so callers that merge stdout and stderr see clean output.
- **Inspection:** Agents read records only through the toolkit (`ledger query` and `status show`), never the file, because shipped workflows need few ledger reads and `status show` answers most questions. Humans use any SQLite client, opened read-write, because only a writable open can roll back a journal that a killed writer left.
- **Test seam:** The database factory is replaceable. Unit tests use an in-memory factory; physical-file and multi-process behaviour is tested in `tests/e2e/`.

## Consequences

- The toolkit has one durability mechanism for these stores, and the deleted durability code pays for most of the SQLite module.
- **Old sessions:** They stay readable as files; the user starts a new session.
- **Recovery:** Dispatch never repairs a ledger record that fails validation. The user restores the whole session folder from a copy at the same path, or starts a new session.
- **Rejected: an on-demand export to a snapshot database.** Files stay the source of truth, so the custom durability code and folder clutter stay.
- **Rejected: handoff files in the database.** Every read becomes a tool call.
- **Rejected: free SQL for agents.** An agent must learn the schema first, guides become tied to a private schema, and a writable handle reaches records that must stay append-only.
- **Rejected: a mix, with a read-only SQL option in the toolkit.** It adds an interface and help text that no shipped step would use.
- **Rejected: tool results in the database.** Each read becomes a call that prints the same bytes.
- **Rejected: WAL mode.** Its side files after close block Windows folder deletion, and the write volume needs no concurrent readers.
- **Rejected: a cached connection with a transaction held across `await`.** It holds the write lock for seconds, blocks every other writer and lets sibling tasks read uncommitted rows.
