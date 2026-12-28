// The host session id rule and its lookup in the environment. Pure on purpose: platform adapters read it without loading the session store.

import { sessionEnv } from "./platform-registry.ts";
import type { PlatformId } from "./platform-registry.ts";

/** Shell-safe session ids only: ids ride on argv and the win32 batch launcher. */
const VALID_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;

export const validSessionId = (id: string | null | undefined) =>
  typeof id === "string" && VALID_SESSION_ID.test(id) ? id : null;

/** `env` as a process that the host session did not start sees it. */
export const withoutSessionId = (
  host: PlatformId | null,
  env: Readonly<Record<string, string | undefined>>
) => {
  if (host === null) {
    return env;
  }

  const names = new Set(sessionEnv(host));

  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !names.has(name))
  );
};

/** Unvalidated, so a caller can tell an unsafe id from none. */
export const rawHostSessionId = (
  host: PlatformId,
  env: (name: string) => string | undefined
) => sessionEnv(host).map(env).find(Boolean);

/** Undefined for no id and for an unsafe one. */
export const hostSessionId = (
  host: PlatformId,
  env: (name: string) => string | undefined
) => validSessionId(rawHostSessionId(host, env)) ?? undefined;
