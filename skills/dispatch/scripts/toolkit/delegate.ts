import fs from "node:fs";
import path from "node:path";

import { sha256 } from "../lib/hash.ts";
import type { Level } from "../lib/level.ts";
import { isLevel } from "../lib/level.ts";
import { writeJsonAtomic } from "../lib/node-fs-ext.ts";
import { statePath } from "../lib/session-paths.ts";
import { ToolError } from "../lib/tool-error.ts";
import type { Pins, Overrides } from "../policy/roster.ts";
import { delegatePrompt } from "./domain/prompt.ts";
import { sanitizeText } from "./domain/sanitize.ts";
import { fanOut } from "./fanout.ts";
import {
  assertHostNotSandboxed,
  fallbackNote,
  nativeDescriptors,
  nativePendingReply,
  resolveLaunch,
  underfillNote,
} from "./fanout/launch.ts";
import { levelGate, selectedLevel } from "./gates.ts";
import type { HandlerContext } from "./handler.ts";
import { readNativeFailures, readTextPayload } from "./input.ts";
import { foldLedger } from "./ledger.ts";
import { withLease } from "./lock.ts";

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
  const nativeFailures = readNativeFailures(ctx);

  const question = readTextPayload(ctx, {
    positional: "question",
    inlineFlag: "text",
    label: "delegate question",
  });

  const fold = foldLedger(session);
  const explicitLevel = values["level"];

  const selected = selectedLevel(fold, explicitLevel);

  if (!isLevel(selected)) {
    throw new ToolError("invalid-input", "invalid delegate level");
  }

  // An explicit --level is the user's request; only a folded level needs its record.
  if (explicitLevel === undefined && !levelGate(fold).allowed) {
    throw new ToolError(
      "level-unapproved",
      "delegate level requires user selection"
    );
  }

  const {
    pins,
    overrides,
    roster: slots,
  } = resolveLaunch(
    ctx,
    // An unpinned run asks a platform other than the host first.
    { level: selected, policy: { order: "diversity-deep" } },
    {
      overridesShapeRoster: true,
    }
  );

  if (!slots.targets.length) {
    throw new ToolError(
      "invalid-input",
      `delegate run requires a reasoning delegate${underfillNote(slots)}`
    );
  }

  assertHostNotSandboxed(ctx, slots, nativeFailures.length > 0);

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

    const { outcomes, ignoredReports, cliWave, fallbacks } = await fanOut(
      {
        dir,
        slots: [...slots.targets, ...slots.reserves],
        prompt: (slot) => delegatePrompt(question, slot.native),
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
      },
      ctx
    );

    const answers = outcomes.flatMap((outcome) =>
      outcome.state === "done"
        ? [
            {
              slot: outcome.slot,
              platform: outcome.responder.platform,
              responder: outcome.responder,
              text: outcome.text,
            },
          ]
        : []
    );

    const failed = outcomes.filter((outcome) => outcome.state === "failed");

    const native = outcomes.filter((outcome) => outcome.state === "native");

    const notes = `${fallbackNote(fallbacks)}${underfillNote(slots)}`;

    const value = {
      answers,
      failed,
      native: nativeDescriptors(native),
      ...(fallbacks.length && { fallbacks }),
      ...(cliWave !== undefined && { cliWave }),
      ...(ignoredReports.length && { ignoredFailureReports: ignoredReports }),
      ...(slots.underfill && { underfill: slots.underfill }),
    };

    const counts = `delegate: ${answers.length} answers, ${failed.length} failed`;
    const summary = `${counts}${notes}`;

    if (native.length) {
      return nativePendingReply(native, cliWave, {
        value,
        before: `${counts}: `,
        after: notes,
      });
    }

    if (!answers.length) {
      return {
        ok: false as const,
        reason: "delegate-failed" as const,
        summary,
        value,
      };
    }

    writeJsonAtomic(path.join(dir, "answers.json"), value);

    return { ok: true as const, summary, value };
  });
};
