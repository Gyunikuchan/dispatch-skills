// What the review e2e tests share: a repository with mock review platforms, and readers of review output.
import type { CliDeps } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import {
  flag,
  listOf,
  narrow,
  nullable,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonValue } from "../../helpers/guards.ts";
import { CLEAN } from "./e2e.ts";
import { toolkitRepo } from "./toolkit-repo.ts";

/** A toolkit repository whose review platforms are off until the test marks them live; a live one has the CLI mode. */
export const reviewRepo = async (...args: Parameters<typeof toolkitRepo>) => {
  const fixture = await toolkitRepo(...args);
  const { deps } = fixture;

  deps.liveness = {};
  deps.modes = (platform) => (deps.liveness[platform] === true ? ["cli"] : []);

  return fixture;
};

export type ReviewRepo = Awaited<ReturnType<typeof reviewRepo>>;

/** A review platform that finds nothing. */
export const cleanReviewer: CliDeps["delegate"] = async () => {
  await Promise.resolve();

  return {
    outcome: { status: "ok", text: JSON.stringify(CLEAN), sessionId: null },
    invocations: [],
  };
};

interface Result {
  value: JsonValue;
}

/** The worktree that `worktree create` reports, relative to the session. */
export const createdPath = (result: Result) =>
  narrow(result.value, withFields({ path: text })).path;

/** A `review run` that waits for native replies. */
export const pendingRun = (result: Result) =>
  narrow(
    result.value,
    withFields({
      cliWave: optional(text),
      review: optional(text),
      pending: listOf(
        withFields({
          slot: text,
          replyPath: text,
          promptPath: optional(text),
          attempt: optional(text),
        })
      ),
    })
  );

export const isRepositoryChange = withFields({
  cwd: text,
  paths: listOf(text),
});

/** A `review run` that finished its round. */
export const reviewResult = (result: Result) =>
  narrow(
    result.value,
    withFields({
      path: optional(text),
      review: optional(text),
      round: optional(numeric),
      repositoryChanges: optional(listOf(isRepositoryChange)),
      repositoryCheck: optional(
        withFields({ state: text, reason: optional(text) })
      ),
    })
  );

export const readRoundFile = (file: string) =>
  readJson(
    file,
    withFields({
      scope: text,
      roster: listOf(withFields({ slot: text, reserve: optional(flag) })),
      target: withFields({ base: text, head: text }),
      coverage: optional(text),
      coverageUse: optional(text),
      generation: optional(numeric),
      pins: optional(nullable(text)),
      level: optional(text),
    })
  );
