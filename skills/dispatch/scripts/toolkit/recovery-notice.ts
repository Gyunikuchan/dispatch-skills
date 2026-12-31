// Notices that the host conversation was compacted after the session's last recovery.
import fs from "node:fs";

import { hostSessionId } from "../lib/session-id.ts";
import { statePath } from "../lib/session-paths.ts";
import { readManifest } from "../lib/session.ts";
import { USAGE_ADAPTERS } from "../lib/usage/adapters.ts";
import { hostAccess } from "./diagnostics-hosts.ts";
import type { HostPorts } from "./diagnostics-hosts.ts";
import { hostOf } from "./host-config.ts";

/** The text that a reply carries while a recovery is owed; any read fault gives none, because the notice must not fail a call. */
export const recoveryNotice = (session: string, deps: HostPorts) => {
  try {
    const host = hostOf(readManifest(session));

    if (host === null) {
      return null;
    }

    // The modification time of the host brief is that of the last recovery. It is read first, as a session without one needs no transcript read.
    const recoveredAt = fs.statSync(
      statePath(session, "briefs", "host.md")
    ).mtimeMs;

    const { home, env } = hostAccess(deps);
    const sessionId = hostSessionId(host, env);

    const compactedAt =
      sessionId === undefined
        ? null
        : (USAGE_ADAPTERS[host].lastCompaction?.(
            { sessionId, home, env },
            deps.hostUsageFs
          ) ?? null);

    return compactedAt !== null && compactedAt > recoveredAt
      ? `The conversation was compacted. Before any other step, reread the dispatch SKILL.md whole, then run: session reactivate --session-dir "${session}" --host ${host}. A subagent ignores this notice.`
      : null;
  } catch {
    return null;
  }
};
