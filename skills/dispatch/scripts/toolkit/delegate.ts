import fs from "node:fs";
import path from "node:path";

import { sha256 } from "../lib/hash.ts";
import type { Level } from "../lib/level.ts";
import { isLevel } from "../lib/level.ts";
import { writeJsonAtomic } from "../lib/node-fs-ext.ts";
import { statePath } from "../lib/session-paths.ts";
import type { Pins } from "../policy/roster.ts";
import { delegatePrompt } from "./domain/prompt.ts";
import { sanitizeText } from "./domain/sanitize.ts";
import { fanOutComplete } from "./fanout.ts";
import {
  assertHostNotSandboxed,
  fallbackNote,
  resolveLaunch,
  underfillNote,
  nativePendingNote,
} from "./fanout/launch.ts";
import type { Overrides } from "./fanout/launch.ts";
import {
  fallbacksOf,
  nativeSummaryItems,
  cliWaveState,
} from "./fanout/store.ts";
import type { SlotOutcome } from "./fanout/store.ts";
import type { HandlerContext } from "./handler.ts";
import { readTextPayload } from "./input.ts";
import { foldLedger, levelGate, selectedLevel } from "./ledger.ts";
import { withLease } from "./lock.ts";
import { summaryWithItems, ToolError } from "./output.ts";

interface DelegateKeyInput extends Overrides {
  host: string | null;
  question: string;
  level: Level;
  pins: Pins | null;
}

/** State key: every input that changes the roster or prompt, so a rerun reuses answers only from the same roster. */
export const delegateStateKey = (input: DelegateKeyInput) => {
  const pins =
    input.pins?.kind === "platforms"
      ? { kind: "platforms", keys: input.pins.keys.toSorted() }
      : input.pins;

  return sha256(
    JSON.stringify([
      input.host,
      input.question,
      input.level,
      pins,
      input.model ?? null,
      input.effort ?? null,
    ])
  ).slice(0, 16);
};

export const delegateRun = async (ctx: HandlerContext) => {
  const { session, manifest, values, deps } = ctx;

  const question = readTextPayload(ctx, {
    positional: "question",
    inlineFlag: "text",
    label: "delegate question",
  });

  const fold = foldLedger(session);
  const explicitLevel = values["level"];

  const selected = selectedLevel(fold, explicitLevel);

  if (!isLevel(selected)) {
    throw new ToolError(1, "invalid-input", "invalid delegate level");
  }

  // An explicit --level is the user's request; only a folded level needs its record.
  if (explicitLevel === undefined && !levelGate(fold).allowed) {
    throw new ToolError(
      4,
      "level-unapproved",
      "delegate level requires user selection"
    );
  }

  const {
    pins,
    overrides,
    roster: slots,
  } = resolveLaunch(values, "delegate", selected, deps, {
    overridesShapeRoster: true,
  });

  if (!slots.targets.length) {
    throw new ToolError(
      1,
      "invalid-input",
      `delegate run requires a reasoning delegate${underfillNote(slots)}`
    );
  }

  const nativeFailures = ctx.nativeFailures ?? [];
  assertHostNotSandboxed(deps, slots, nativeFailures.length > 0);

  const digest = delegateStateKey({
    host: manifest.host ?? null,
    question,
    level: selected,
    pins,
    ...overrides,
  });

  const directory = statePath(session, "delegates", digest);

  fs.mkdirSync(directory, { recursive: true });

  return await withLease(session, `delegate:${digest}`, deps, 0, async () => {
    const attempts = fs.readdirSync(directory).flatMap((name) => {
      const match = /^attempt-(?<cap1>[1-9]\d*)$/u.exec(name);

      return match && fs.statSync(path.join(directory, name)).isDirectory()
        ? [Number(match[1])]
        : [];
    });

    const last = Math.max(0, ...attempts);

    const attempt =
      last &&
      !fs.existsSync(path.join(directory, `attempt-${last}`, "answers.json"))
        ? last
        : last + 1;

    const dir = path.join(directory, `attempt-${attempt}`);
    const ignoredFailureReports: string[] = [];

    const outcomes = await fanOutComplete(
      {
        dir,
        slots: [...slots.targets, ...slots.reserves],
        prompt: (slot) => delegatePrompt(question, "", slot.native),
        cwd: manifest.repositoryRoot,
        sessionRoot: session,
        validate(raw) {
          const text = sanitizeText(raw);

          return text
            ? { ok: true, text }
            : {
                ok: false,
                cls: "empty-output",
                reason: "empty sanitized answer",
              };
        },
        nativeFailures,
        onIgnoredReport: (ignored) => {
          ignoredFailureReports.push(ignored);
        },
      },
      deps
    );

    const answers = outcomes.flatMap((outcome) =>
      outcome.state === "done"
        ? [
            {
              slot: outcome.slot,
              platform:
                outcome.responder?.platform ??
                slots.targets.find((slot) => slot.slot === outcome.slot)
                  ?.platform ??
                // Saved outcomes may carry a platform the done shape does not declare.
                ("platform" in outcome && typeof outcome.platform === "string"
                  ? outcome.platform
                  : undefined) ??
                "unknown",
              ...(outcome.responder && { responder: outcome.responder }),
              text: outcome.text,
            },
          ]
        : []
    );

    const failed = outcomes.filter((outcome) => outcome.state === "failed");

    const native = outcomes.filter(
      (outcome): outcome is Extract<SlotOutcome, { state: "native" }> =>
        outcome.state === "native"
    );

    const wave = cliWaveState(dir);

    const fallbacks = fallbacksOf(dir);
    const notes = `${fallbackNote(fallbacks)}${underfillNote(slots)}`;

    const value = {
      answers,
      failed,
      native,
      ...(fallbacks.length && { fallbacks }),
      ...(wave !== undefined && { cliWave: wave }),
      ...(ignoredFailureReports.length && { ignoredFailureReports }),
      ...(slots.underfill && { underfill: slots.underfill }),
    };

    const summary = `delegate: ${answers.length} answers, ${failed.length} failed${notes}`;

    if (native.length) {
      return {
        ok: false,
        exit: 4,
        reason: "native-pending",
        summary: summaryWithItems(
          `delegate: ${answers.length} answers, ${failed.length} failed: ${nativePendingNote(
            native.length,
            wave
          )}${notes}`,
          nativeSummaryItems(native)
        ),
        value,
      };
    }

    if (!answers.length) {
      return {
        ok: false,
        exit: 2,
        reason: "delegate-failed",
        summary,
        value,
      };
    }

    writeJsonAtomic(path.join(dir, "answers.json"), value);

    return { ok: true, exit: 0, summary, value };
  });
};
