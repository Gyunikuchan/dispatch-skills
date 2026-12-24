// The host session id rule and its lookup in the environment. Pure on purpose: platform adapters read it without loading the session store.

import { sessionEnv } from "./platform-registry.ts";
import type { PlatformId } from "./platform-registry.ts";

/** Shell-safe session ids only: ids ride on argv and the win32 batch launcher. */
const VALID_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;

export const validSessionId = (id: string | null | undefined) =>
  typeof id === "string" && VALID_SESSION_ID.test(id) ? id : null;

/** The first non-empty session variable of `host`, unvalidated, so a caller can tell an unsafe id from none. */
export const rawHostSessionId = (
  host: PlatformId,
  env: (name: string) => string | undefined
) => sessionEnv(host).map(env).find(Boolean);

/** The host session that the environment names; undefined when it names none or an unsafe id. */
export const hostSessionId = (
  host: PlatformId,
  env: (name: string) => string | undefined
) => validSessionId(rawHostSessionId(host, env)) ?? undefined;
