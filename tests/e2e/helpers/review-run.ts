import type { CliDeps } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { readJson } from "../../helpers/guards.ts";
import { CLEAN } from "../../helpers/review-fixture.ts";
import { isRoundFile } from "../../helpers/session-results.ts";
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

export const cleanReviewer: CliDeps["delegate"] = async () => {
  await Promise.resolve();

  return {
    outcome: { status: "ok", text: CLEAN, sessionId: null },
    invocations: [],
  };
};

export const readRoundFile = (file: string) => readJson(file, isRoundFile);
