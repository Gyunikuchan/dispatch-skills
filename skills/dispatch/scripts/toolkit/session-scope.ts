import path from "node:path";

import { strictlyWithin, toPosixPath } from "../lib/fs-ext.ts";
import { STATE_DIR } from "../lib/session-paths.ts";
import { canonical } from "./contained-path.ts";

/** Which repository-relative paths belong to sessions; none do when the sessions root is outside `root`. */
export const sessionScope = (root: string, session: string) => {
  // NOTE: a symlinked checkout or session would otherwise yield a "../" relation and exclude nothing.
  const repository = canonical(root);
  const own = canonical(session);
  const sessions = path.dirname(own);
  const sessionRel = toPosixPath(path.relative(repository, own));
  const rootRel = toPosixPath(path.relative(repository, sessions));
  const inside = strictlyWithin(repository, sessions);

  return {
    /** The paths that keep every session out of a search. */
    excludes: inside ? [rootRel] : [],
    /** Covers every session, so a sibling session's files count too. */
    inSessions: (rel: string) =>
      inside && (rel === rootRel || rel.startsWith(`${rootRel}/`)),
    ownSession: (rel: string) =>
      rel.startsWith(`${sessionRel}/`) &&
      rel !== `${sessionRel}/${STATE_DIR}` &&
      !rel.startsWith(`${sessionRel}/${STATE_DIR}/`),
  };
};

export type SessionScope = ReturnType<typeof sessionScope>;
