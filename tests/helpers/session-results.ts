// What a toolkit call leaves at `path`, as the tests of every tier read it.
import {
  defined,
  flag,
  listOf,
  narrow,
  nullable,
  numeric,
  optional,
  text,
  withFields,
} from "./guards.ts";
import type { Checked } from "./guards.ts";

interface Result {
  value: unknown;
}

// SECTION: Worktrees

/** The worktree that `worktree create` reports, relative to the session. */
export const createdPath = ({ value }: Result) =>
  narrow(value, withFields({ path: text })).path;

export const isCleanup = withFields({
  removed: listOf(text),
  kept: listOf(
    withFields({
      path: text,
      reason: text,
      code: optional(text),
      message: optional(text),
      recoveryPath: optional(text),
      paths: optional(listOf(text)),
    })
  ),
});

type Cleanup = Checked<typeof isCleanup>;

/** What a cleanup says of the worktree that it kept at `relative`. */
export const keptRow = ({ kept }: Cleanup, relative: string) =>
  defined(
    kept.find((row) => row.path === relative),
    `kept row of ${relative}`
  );

// SECTION: Reviews

export const isRepositoryChange = withFields({
  cwd: text,
  paths: listOf(text),
});

/** A `review run` that waits for native replies. */
export const pendingRun = ({ value }: Result) =>
  narrow(
    value,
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

/** A `review run` that finished its round. */
export const reviewResult = ({ value }: Result) =>
  narrow(
    value,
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

export const isRoundFile = withFields({
  scope: text,
  mode: text,
  roster: listOf(withFields({ slot: text, reserve: optional(flag) })),
  target: withFields({ base: text, head: text }),
  coverage: optional(text),
  coverageUse: optional(text),
  generation: optional(numeric),
  pins: optional(nullable(text)),
  level: optional(text),
});
