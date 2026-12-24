// What the review e2e tests share: a repository with mock review platforms, and readers of review output.
import type { CliDeps } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { readJson } from "../../helpers/guards.ts";
import { isRoundFile } from "../../helpers/session-results.ts";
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

export const readRoundFile = (file: string) => readJson(file, isRoundFile);
