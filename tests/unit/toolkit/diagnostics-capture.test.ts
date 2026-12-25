import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { isRecord } from "../../../skills/dispatch/scripts/lib/json.ts";
import { readCaptures } from "../../../skills/dispatch/scripts/toolkit/capture-store.ts";
import { hostThreadOf } from "../../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import { writeDiagnosticsPair } from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { renderDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import type { Handler } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { recoveryTargetHash } from "../../../skills/dispatch/scripts/toolkit/review-state.ts";
import { observe } from "../../helpers/call-context.ts";
import { writeJson } from "../../helpers/files.ts";
import { defined } from "../../helpers/guards.ts";
import { reportingDelegate } from "../../helpers/reporting-delegate.ts";
import { EMPTY_RUN } from "../../helpers/run-facts.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { minimalConfig } from "../../helpers/skill-copy.ts";
import { slotRequest } from "../../helpers/slot-request.ts";
import { usageFs } from "../../helpers/usage-fs.ts";
import { saveReviewedRound, rosterSlot } from "./helpers/diagnosed-round.ts";
import {
  captureBodies,
  readBack,
  onlyCapture,
  launchesOf,
  roundSubject,
  launchDigest,
} from "./helpers/diagnosed-session.ts";
import {
  coolQuota,
  captureRuns,
  clearCaptures,
  dropDocs,
  failCaptureWrites,
  fanOutcomes,
  listCaptures,
  writeCapture,
  captureBody,
} from "./helpers/session.ts";

test("Copilot diagnostics retains billing evidence without disabled reads", async () => {
  for (const enabled of [false, true]) {
    const f = sessionFixture({ memory: true });

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill);
      fs.writeFileSync(
        path.join(skill, "config.jsonc"),
        JSON.stringify(minimalConfig({ diagnostics: enabled }))
      );
      f.deps.skillRoot = skill;
      const hostFs = usageFs({});
      hostFs.stat = () => {
        throw new Error("disabled collection must not read");
      };

      f.deps.hostUsageFs = hostFs;
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = reportingDelegate(() =>
        Promise.resolve({
          outcome: {
            status: "ok",
            text: "answer",
            sessionId: null,
          },
          invocations: [
            {
              platform: "copilot",
              model: "custom/model",
              mode: "cli",
              effort: null,
              configuredEffort: "high",
              launched: true,
              outcome: "ok",
              usage: {
                input: 10,
                output: 2,
                provenance: "session",
                evidence: {
                  tokens: "complete",
                  lineage: "unknown",
                  actor: "complete",
                  billing: {
                    coverage: "partial",
                    totalNanoAiu: 50,
                    statuses: ["pending"],
                    multipliers: [2],
                  },
                },
              },
            },
          ],
        })
      );

      if (enabled) {
        const observer = defined(observe(f, "delegate run"));

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await observer.deps.delegate(
          "copilot",
          slotRequest(f.session, "copilot[0]", { effort: "high" }),
          "cli"
        );
        observer.finish({ ok: true, exit: 0, summary: "done", value: null });

        const facts = sessionFacts(
          f.session,
          { records: [], lastSeq: 0 },
          "complete"
        );

        assert.equal(facts.invocations[0]?.configuredEffort, "high");
        assert.equal(
          facts.invocations[0]?.usage?.evidence?.billing.totalNanoAiu,
          50
        );
      } else {
        assert.equal(observe(f, "delegate run"), undefined);
        assert.deepEqual(hostFs.reads, []);
      }
    } finally {
      f.cleanup();
    }
  }
});

test("Copilot native replacement clears primary effort in persistence and saved replay", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    writeJson(
      path.join(skill, "config.jsonc"),
      minimalConfig({ diagnostics: true })
    );
    f.deps.skillRoot = skill;
    f.caller.host = "copilot";

    const primary = {
      ...rosterSlot("copilot[0]", "copilot", {
        native: true,
        model: "primary",
      }),
      effort: "high",
    };

    const reserve = {
      ...rosterSlot("copilot[1]", "copilot", {
        native: true,
        reserve: true,
        model: "reserve",
      }),
      index: 1,
    };

    const dir = path.join(
      f.session,
      ".state",
      "reviews",
      "code-alpha",
      "round-1",
      "gen-1"
    );

    const input = {
      dir,
      slots: [primary, reserve],
      prompt: "question",
      validate: (value: string) => ({ ok: true as const, text: value }),
      sessionRoot: f.session,
    };

    const observer = defined(observe(f, "review run"));

    const first = await fanOutcomes(input, observer);

    const pending = first.find((r) => r.state === "native");
    assert.ok(pending?.state === "native");

    const second = await fanOutcomes(
      {
        ...input,
        nativeFailures: [
          {
            attempt: pending.attempt,
            reason: "unavailable",
            reasonHash: "synthetic",
          },
        ],
      },
      observer
    );

    const replacement = second.find((r) => r.state === "native");
    assert.ok(replacement?.state === "native");
    assert.equal(replacement.model, "reserve");
    assert.equal(replacement.effort, undefined);
    observer.finish({
      ok: false,
      exit: 4,
      reason: "native-pending",
      summary: "pending",
      value: null,
    });
    const capture = onlyCapture(f.session);
    assert.ok(Array.isArray(capture["invocations"]));
    const invocations: unknown[] = capture["invocations"];

    // The primary's native prompt and the reserve's replacement prompt are each a reviewer launch.
    const launchedFiles = launchesOf(capture)
      ?.map((launch) => launch.file)
      .toSorted();

    assert.deepEqual(
      launchedFiles,
      [pending, replacement]
        .map((outcome) =>
          launchDigest(
            path
              .relative(f.session, outcome.promptPath)
              .split(path.sep)
              .join("/")
          )
        )
        .toSorted()
    );

    const native = invocations.find(
      (invocation) => isRecord(invocation) && invocation["surface"] === "native"
    );

    assert.ok(isRecord(native));
    assert.equal(native["effort"], undefined);
    captureRuns(f.session, [
      {
        phase: "code-review",
        subject: roundSubject(f.session, "code-alpha", 1),
        slot: primary.slot,
        surface: "native",
        platform: "copilot",
        model: "primary",
        effort: "high",
        launched: false,
        outcome: "native-failed",
        nativeState: "failed",
        attempt: 1,
      },
    ]);
    saveReviewedRound({
      session: f.session,
      review: "code-alpha",
      round: 1,
      roster: [primary, reserve],
      outcomes: [replacement],
    });

    let facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    const pendingReplay = defined(
      facts.invocations.find((i) => i.surface === "native")
    );

    assert.deepEqual(
      [
        pendingReplay.platform,
        pendingReplay.model,
        pendingReplay.effort,
        pendingReplay.nativeState,
        pendingReplay.attempt,
      ],
      ["copilot", "reserve", undefined, "pending", undefined]
    );
    captureRuns(f.session, [
      {
        phase: "code-review",
        subject: roundSubject(f.session, "code-alpha", 1),
        slot: primary.slot,
        surface: "native",
        platform: "copilot",
        model: "reserve",
        launched: false,
        outcome: "native-failed",
        nativeState: "failed",
        attempt: 2,
      },
    ]);
    saveReviewedRound({
      session: f.session,
      review: "code-alpha",
      round: 1,
      roster: [primary, reserve],
      outcomes: [replacement],
    });
    facts = sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete");

    const matchingTerminal = defined(
      facts.invocations.find((i) => i.surface === "native")
    );

    assert.deepEqual(
      [
        matchingTerminal.model,
        matchingTerminal.effort,
        matchingTerminal.nativeState,
        matchingTerminal.attempt,
      ],
      ["reserve", undefined, "failed", 2]
    );
    captureRuns(f.session, [
      {
        phase: "code-review",
        subject: roundSubject(f.session, "code-alpha", 1),
        slot: primary.slot,
        surface: "native",
        platform: "copilot",
        model: "primary",
        effort: "high",
        launched: false,
        outcome: "native-pending",
        nativeState: "pending",
        attempt: 1,
      },
    ]);
    saveReviewedRound({
      session: f.session,
      review: "code-alpha",
      round: 1,
      roster: [primary, reserve],
      outcomes: [
        {
          slot: primary.slot,
          state: "done",
          responder: {
            slot: reserve.slot,
            platform: "copilot",
            model: "reserve",
            native: true,
          },
        },
      ],
    });
    facts = sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete");

    const replay = defined(
      facts.invocations.find((i) => i.surface === "native")
    );

    assert.deepEqual(
      [replay.model, replay.effort, replay.nativeState, replay.attempt],
      ["reserve", undefined, "completed", undefined]
    );
    const changedPrimary = { ...primary, model: "changed", effort: "low" };
    saveReviewedRound({
      session: f.session,
      review: "code-alpha",
      round: 1,
      roster: [changedPrimary, reserve],
      outcomes: [
        {
          slot: primary.slot,
          state: "done",
          responder: {
            slot: primary.slot,
            platform: "copilot",
            model: "primary",
            native: true,
            effort: "high",
          },
        },
      ],
    });

    const saved = defined(
      sessionFacts(
        f.session,
        { records: [], lastSeq: 0 },
        "complete"
      ).invocations.find((i) => i.surface === "native")
    );

    assert.deepEqual(
      [saved.model, saved.effort, saved.nativeState, saved.attempt],
      ["primary", "high", "completed", 1]
    );
  } finally {
    f.cleanup();
  }
});

test("native failed slots retain captured physical settings after roster changes", async () => {
  for (const failReserve of [true, false]) {
    const f = sessionFixture({ memory: true });

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill);
      writeJson(
        path.join(skill, "config.jsonc"),
        minimalConfig({ diagnostics: true })
      );
      f.deps.skillRoot = skill;
      f.caller.host = "copilot";

      const primary = {
        ...rosterSlot("copilot[0]", "copilot", {
          native: true,
          model: "primary-model",
        }),
        effort: "high",
      };

      const reserve = {
        ...rosterSlot("copilot[1]", "copilot", {
          native: true,
          reserve: true,
          model: "reserve-model",
        }),
        index: 1,
        effort: "medium",
      };

      const roster = failReserve ? [primary, reserve] : [primary];

      const review = failReserve
        ? "code-failed-reserve"
        : "code-failed-primary";

      const dir = path.join(
        f.session,
        ".state",
        "reviews",
        review,
        "round-1",
        "gen-1"
      );

      const input = {
        dir,
        slots: roster,
        prompt: "question",
        validate: (value: string) => ({ ok: true as const, text: value }),
        sessionRoot: f.session,
      };

      const observer = defined(observe(f, "review run"));

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const fanOutResult = await fanOutcomes(input, observer);

      let native = fanOutResult.find((row) => row.state === "native");
      assert.ok(native?.state === "native");

      if (failReserve) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const fanOutResult2 = await fanOutcomes(
          {
            ...input,
            nativeFailures: [
              {
                attempt: native.attempt,
                reason: "unavailable",
                reasonHash: "primary",
              },
            ],
          },
          observer
        );

        native = fanOutResult2.find((row) => row.state === "native");
        assert.ok(native?.state === "native");
        assert.equal(native.model, "reserve-model");
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const fanOutResult3 = await fanOutcomes(
        {
          ...input,
          nativeFailures: [
            {
              attempt: native.attempt,
              reason: "unavailable",
              reasonHash: "failed",
            },
          ],
        },
        observer
      );

      const failed = fanOutResult3.find((row) => row.slot === primary.slot);

      assert.equal(failed?.state, "failed");
      observer.finish({
        ok: false,
        exit: 4,
        reason: "refusal",
        summary: "failed",
        value: null,
      });

      const changedRoster = roster.map((slot) => ({
        ...slot,
        model: `changed-${slot.slot}`,
        effort: "low",
      }));

      saveReviewedRound({
        session: f.session,
        review,
        round: 1,
        roster: changedRoster,
        outcomes: [failed],
      });

      const row = defined(
        sessionFacts(
          f.session,
          { records: [], lastSeq: 0 },
          "complete"
        ).invocations.find(
          (invocation) =>
            invocation.surface === "native" && invocation.slot === primary.slot
        )
      );

      assert.deepEqual(
        [row.platform, row.model, row.effort, row.nativeState, row.outcome],
        [
          "copilot",
          failReserve ? "reserve-model" : "primary-model",
          failReserve ? "medium" : "high",
          "failed",
          "native-failed",
        ]
      );
    } finally {
      f.cleanup();
    }
  }
});

test("saved invalid and interrupted native fallback markers remain terminal", async (t) => {
  const invalidFixture = sessionFixture({ memory: true });

  try {
    const skill = path.join(invalidFixture.root, "skill");
    fs.mkdirSync(skill);
    writeJson(
      path.join(skill, "config.jsonc"),
      minimalConfig({ diagnostics: true })
    );
    invalidFixture.deps.skillRoot = skill;
    invalidFixture.caller.host = "copilot";

    const primary = {
      ...rosterSlot("copilot[0]", "copilot", {
        native: true,
        model: "saved-model",
      }),
      effort: "high",
    };

    const review = "code-invalid-saved";

    const dir = path.join(
      invalidFixture.session,
      ".state",
      "reviews",
      review,
      "round-1",
      "gen-1"
    );

    const input = {
      dir,
      slots: [primary],
      prompt: "question",
      validate: (value: string) => ({ ok: true as const, text: value }),
      sessionRoot: invalidFixture.session,
    };

    const observer = defined(observe(invalidFixture, "review run"));

    const fanOutResult4 = await fanOutcomes(input, observer);

    const launched = fanOutResult4.find((row) => row.state === "native");

    assert.ok(launched?.state === "native");
    fs.writeFileSync(launched.replyPath, "invalid reply");

    const fanOutResult5 = await fanOutcomes(
      {
        ...input,
        validate: () => ({
          ok: false as const,
          cls: "refusal" as const,
          reason: "invalid reply",
        }),
      },
      observer
    );

    const invalid = fanOutResult5.find((row) => row.slot === primary.slot);

    assert.ok(invalid?.state === "native");
    assert.equal(invalid.error, "invalid reply");
    saveReviewedRound({
      session: invalidFixture.session,
      review,
      round: 1,
      roster: [primary],
      outcomes: [invalid],
    });

    const row = defined(
      sessionFacts(
        invalidFixture.session,
        { records: [], lastSeq: 0 },
        "complete"
      ).invocations.find((invocation) => invocation.surface === "native")
    );

    assert.deepEqual(
      [row.model, row.effort, row.nativeState, row.outcome],
      ["saved-model", "high", "invalid", "native-invalid"]
    );

    fs.writeFileSync(launched.replyPath, "corrected reply");
    const nativeSlotPath = path.join(dir, "slots", `${primary.slot}.json`);
    const rename = fs.renameSync;

    const interruptedSave = Object.assign(new Error("interrupted done save"), {
      code: "EIO",
    });

    const interruptedRename = t.mock.method(
      fs,
      "renameSync",
      (from: fs.PathLike, to: fs.PathLike) => {
        if (to === nativeSlotPath) {
          throw interruptedSave;
        }

        rename(from, to);
      }
    );

    try {
      await assert.rejects(
        fanOutcomes(input, observer),
        /interrupted done save/u
      );
    } finally {
      interruptedRename.mock.restore();
    }

    observer.finish({
      ok: false,
      exit: 4,
      reason: "native-pending",
      summary: "interrupted",
      value: null,
    });
    saveReviewedRound({
      session: invalidFixture.session,
      review,
      round: 1,
      roster: [primary],
      outcomes: [invalid],
    });

    const interrupted = defined(
      sessionFacts(
        invalidFixture.session,
        { records: [], lastSeq: 0 },
        "complete"
      ).invocations.find((invocation) => invocation.surface === "native")
    );

    assert.deepEqual(
      [
        interrupted.model,
        interrupted.effort,
        interrupted.nativeState,
        interrupted.outcome,
      ],
      ["saved-model", "high", "completed", "ok"]
    );
  } finally {
    invalidFixture.cleanup();
  }

  const fallbackFixture = sessionFixture({ memory: true });

  try {
    const skill = path.join(fallbackFixture.root, "skill");
    fs.mkdirSync(skill);
    writeJson(
      path.join(skill, "config.jsonc"),
      minimalConfig({ diagnostics: true })
    );
    fallbackFixture.deps.skillRoot = skill;
    fallbackFixture.caller.host = "copilot";

    const original = {
      ...rosterSlot("copilot[0]", "copilot", {
        native: true,
        model: "saved-model",
      }),
      effort: "high",
    };

    const replacement = {
      ...rosterSlot("copilot[1]", "copilot", {
        native: true,
        model: "replacement-model",
      }),
      index: 1,
    };

    const review = "code-interrupted-fallback";

    const dir = path.join(
      fallbackFixture.session,
      ".state",
      "reviews",
      review,
      "round-1",
      "gen-1"
    );

    const input = {
      dir,
      slots: [original],
      prompt: "question",
      validate: (value: string) => ({ ok: true as const, text: value }),
      sessionRoot: fallbackFixture.session,
    };

    const observer = defined(observe(fallbackFixture, "review run"));

    const fanOutResult6 = await fanOutcomes(input, observer);

    const launched = fanOutResult6.find((row) => row.state === "native");

    assert.ok(launched?.state === "native");

    const next = await fanOutcomes(
      {
        ...input,
        slots: [replacement],
        nativeFailures: [
          {
            attempt: launched.attempt,
            reason: "interrupted",
            reasonHash: "interrupted",
          },
        ],
      },
      observer
    );

    const savedPath = path.join(dir, "slots", `${original.slot}.json`);
    const marked: unknown = JSON.parse(fs.readFileSync(savedPath, "utf-8"));
    assert.ok(isRecord(marked));
    const { slot: savedSlot, state, failure } = marked;
    assert.equal(savedSlot, original.slot);
    assert.ok(typeof state === "string");
    assert.deepEqual(failure, {
      cls: "refusal",
      reason: "refusal: interrupted",
    });

    const newPending = defined(
      next.find((row) => row.slot === replacement.slot)
    );

    observer.finish({
      ok: false,
      exit: 4,
      reason: "native-pending",
      summary: "fallback interrupted",
      value: null,
    });

    const changedOriginal = {
      ...original,
      model: "changed-roster-model",
      effort: "low",
    };

    saveReviewedRound({
      session: fallbackFixture.session,
      review,
      round: 1,
      roster: [changedOriginal, replacement],
      outcomes: [{ ...marked, slot: savedSlot, state }, newPending],
    });

    const row = defined(
      sessionFacts(
        fallbackFixture.session,
        { records: [], lastSeq: 0 },
        "complete"
      ).invocations.find(
        (invocation) =>
          invocation.surface === "native" && invocation.slot === original.slot
      )
    );

    assert.deepEqual(
      [row.model, row.effort, row.nativeState, row.outcome],
      ["saved-model", "high", "failed", "native-failed"]
    );
  } finally {
    fallbackFixture.cleanup();
  }
});

test("recovery offers a stored capture only up to 128 KiB of UTF-8 bytes", () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    writeJson(
      path.join(skill, "config.jsonc"),
      minimalConfig({ diagnostics: true })
    );
    f.deps.skillRoot = skill;
    const target = { base: "a".repeat(40), head: "b".repeat(40) };

    const actual = {
      review: "code-integration" as const,
      target,
      round: 2,
      generation: 1,
    };

    const ref = defined(
      defined(observe(f, "status show")).finish({
        ok: true,
        exit: 0,
        summary: "ok",
        value: { next: "review", reason: "round-pending" },
        recoverySelection: {
          review: actual.review,
          targetHash: recoveryTargetHash(target),
          round: 2,
          generation: 1,
        },
      })
    );

    const stored = onlyCapture(f.session);

    const review = defined(observe(f, "review run", "code"));

    // The pad field rides along unread; only the stored body size decides.
    const offered = (pad: string) => {
      writeCapture(f.session, `${ref}.json`, { ...stored, pad });

      return review.observer.recovery(ref, actual, f.session) !== undefined;
    };

    const limit = 128 * 1024;

    const room =
      limit - Buffer.byteLength(JSON.stringify({ ...stored, pad: "" }));

    assert.equal(offered("a".repeat(room)), true, "exactly at the bound");
    assert.equal(offered("a".repeat(room + 1)), false, "one byte over");
    assert.equal(
      offered("é".repeat(Math.floor(room / 2))),
      true,
      "multi-byte body within the byte bound"
    );
    assert.equal(
      offered("é".repeat(room - 1)),
      false,
      "fewer characters than the bound, more bytes"
    );
  } finally {
    f.cleanup();
  }
});

test("diagnostic storage failure preserves durable attempts and reports one bounded failure", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    writeJson(
      path.join(skill, "config.jsonc"),
      minimalConfig({ diagnostics: true })
    );
    f.deps.skillRoot = skill;
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = reportingDelegate(() =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: "answer",
          sessionId: null,
        },
        invocations: [
          {
            platform: "claude",
            model: "m",
            effort: null,
            mode: "cli",
            launched: true,
            outcome: "ok",
          },
        ],
      })
    );

    const observer = defined(observe(f, "delegate run"));

    const dir = path.join(f.session, "work");
    await observer.deps.delegate(
      "claude",
      slotRequest(dir, "claude[0]"),
      "cli"
    );

    const previous = listCaptures(f.session);
    const restoreWrites = failCaptureWrites(f.session);

    defined(observer).observer.event({
      kind: "routing",
      state: "stop",
      subject: dir,
      slot: "claude[0]",
      platform: "claude",
      model: "m",
      attempt: 1,
    });
    assert.deepEqual(
      listCaptures(f.session).filter(
        ({ name }) => !name.endsWith(".failure.json")
      ),
      previous,
      "failed optional update leaves the durable capture row as it was"
    );
    const fold = { records: [], lastSeq: 0 };
    let facts = sessionFacts(f.session, fold, "complete");
    assert.equal(facts.invocations.length, 1);
    assert.equal(facts.collection?.storageFailed, 1);
    restoreWrites();
    observer.finish({ ok: true, exit: 0, summary: "done", value: null });
    facts = sessionFacts(f.session, fold, "complete");
    assert.equal(facts.invocations.length, 1);
    assert.equal(
      facts.collection?.storageFailed,
      1,
      "capture and marker describe one storage failure"
    );
  } finally {
    f.cleanup();
  }
});

test("diagnostics persist unlaunched failures and CLI fallback consequences independently", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    writeJson(
      path.join(skill, "config.jsonc"),
      minimalConfig({ diagnostics: true })
    );
    f.deps.skillRoot = skill;
    f.deps.modes = () => [];

    const first = defined(observe(f, "delegate run"));

    const mixedRound = {
      dir: path.join(f.session, "unlaunched"),
      slots: [
        rosterSlot("claude[0]", "claude"),
        rosterSlot("codex[0]", "codex", { native: true }),
      ],
      prompt: "question",
      validate: () => ({ ok: true as const }),
    };

    // The first call hands the native slot to the host; the next runs the CLI slot.
    await fanOutcomes(mixedRound, first);
    await fanOutcomes(mixedRound, first);
    first.finish({
      ok: false,
      exit: 4,
      reason: "native-pending",
      summary: "pending",
      value: null,
    });
    const fold = { records: [], lastSeq: 0 };
    let facts = sessionFacts(f.session, fold, "pending");
    const unlaunched = facts.invocations.find((i) => i.surface === "cli");
    assert.equal(unlaunched?.outcome, "not-found");
    assert.equal(unlaunched.launched, false);
    assert.equal(unlaunched.routingOutcome, "stop");
    assert.equal(unlaunched.slotState, "failed");
    assert.equal(unlaunched.usage, undefined);
    assert.equal(unlaunched.durationMs, undefined);
    assert.equal(
      facts.invocations.filter((i) => i.slot === "codex[0]").length,
      1,
      "configured native work does not fabricate a CLI row"
    );
    f.deps.modes = () => ["cli"];

    const cooldown = defined(observe(f, "delegate run"));

    coolQuota(f, { platform: "copilot", model: "model-a", mode: "cli" });
    await fanOutcomes(
      {
        dir: path.join(f.session, "cooldown"),
        slots: [rosterSlot("copilot[0]", "copilot")],
        prompt: "question",
        validate: () => ({ ok: true }),
      },
      cooldown
    );
    cooldown.finish({
      ok: false,
      exit: 2,
      reason: "delegate-failed",
      summary: "failed",
      value: null,
    });

    const skipped = sessionFacts(f.session, fold, "pending").invocations.find(
      (i) => i.platform === "copilot"
    );

    assert.equal(skipped?.outcome, "quota");
    assert.equal(skipped?.launched, false);
    assert.equal(skipped?.routingOutcome, "stop");
    assert.equal(skipped?.slotState, "failed");
    f.deps.modes = () => ["cli"];
    f.caller.host = "agy";
    // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
    f.deps.delegate = reportingDelegate(async () => ({
      outcome: { status: "fail", cls: "auth", detail: "private" },
      invocations: [
        {
          platform: "claude",
          model: "model-a",
          effort: null,
          mode: "cli",
          launched: true,
          outcome: "auth",
          durationMs: 10,
        },
      ],
    }));

    const second = defined(observe(f, "delegate run"));

    await fanOutcomes(
      {
        dir: path.join(f.session, "fallback"),
        slots: [rosterSlot("claude[0]", "claude")],
        prompt: "question",
        validate: () => ({ ok: true }),
      },
      second
    );
    second.finish({
      ok: false,
      exit: 2,
      reason: "delegate-failed",
      summary: "failed",
      value: null,
    });
    facts = sessionFacts(f.session, fold, "pending");
    const cli = facts.invocations.find((i) => i.launched);
    assert.equal(cli?.routingOutcome, "stop");
    assert.equal(cli?.slotState, "failed");

    const report = fs.readFileSync(
      writeDiagnosticsPair(f.session, [facts]).path,
      "utf-8"
    );

    assert.match(report, /not-found.*routing stop.*slot failed.*not launched/u);
    assert.match(report, /auth.*routing stop.*slot failed/u);
  } finally {
    f.cleanup();
  }
});

test("refusal capture keeps refused-request reasons only", () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify(minimalConfig({ diagnostics: true }))
    );
    f.deps.skillRoot = skill;

    const kept = [
      "out-of-scope",
      "prerequisite-pending",
      "caller-moved",
      "fix-review-lite-required",
      "focus-required",
    ];

    const dropped = [
      "coverage-required",
      "review-confirmation-required",
      "missing-confirmation",
      "no-changes",
      "integration-pending",
      "fault",
      "Not A Token",
    ];

    for (const reason of [...kept, ...dropped]) {
      defined(observe(f, "delegate run")).finish({
        ok: false,
        exit: 2,
        reason,
        summary: "private",
        value: null,
      });
    }

    const { rejectedTools } = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    assert.deepEqual(
      rejectedTools?.map(({ cls }) => cls).toSorted(),
      kept.toSorted()
    );

    const sanitized = sanitizeFacts({
      ...EMPTY_RUN,
      rejectedTools: [...kept, ...dropped].map((cls) => ({
        tool: "delegate",
        action: "run",
        cls,
      })),
    }).rejectedTools;

    assert.deepEqual(
      sanitized,
      kept.map((cls) => ({ tool: "delegate", action: "run", cls }))
    );
  } finally {
    f.cleanup();
  }
});

test("enabled toolkit diagnostics retain attempts, normalized usage, time and reserve identity without replay duplication", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify(minimalConfig({ diagnostics: true }))
    );
    f.deps.skillRoot = skill;
    let now = 0;
    f.deps.clock = () => now;
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = reportingDelegate((platform, request, mode) => {
      now += 1200;

      const outcome =
        platform === "claude"
          ? {
              status: "fail" as const,
              cls: "auth" as const,
              detail: "private failure",
            }
          : {
              status: "ok" as const,
              text: "private answer",
              sessionId: null,
            };

      return Promise.resolve({
        outcome,
        invocations: [
          {
            platform,
            model: request.model,
            effort: request.effort,
            mode,
            launched: true,
            durationMs: 1200,
            outcome: outcome.status === "ok" ? "ok" : "auth",
            usage: {
              input: 60,
              cacheRead: 40,
              output: 10,
              provenance: "stdout",
              actualModels: ["actual-model"],
            },
          },
        ],
      });
    });

    const handler: Handler = async ({ deps }) => {
      const value = await fanOutcomes(
        {
          dir: path.join(f.session, ".state", "delegates"),
          slots: [
            { ...rosterSlot("claude[0]", "claude"), index: 0 },
            {
              ...rosterSlot("copilot[0]", "copilot", { reserve: true }),
              index: 0,
            },
          ],
          prompt: "private question",
          validate: () => ({ ok: true }),
        },
        { session: f.session, deps, caller: f.caller }
      );

      return { ok: true, exit: 0, summary: "done", value };
    };

    for (let i = 0; i < 2; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await expectCall(f, 0, ["delegate", "run", "--host", "opencode"], {
        handler,
      });
    }

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    assert.deepEqual(
      facts.invocations.map((i) => [
        i.platform,
        i.model,
        i.outcome,
        i.durationMs,
        i.usage?.input,
        i.usage?.cacheRead,
        i.usage?.output,
      ]),
      [
        ["claude", "model-a", "auth", 1200, 60, 40, 10],
        ["copilot", "model-a", "ok", 1200, 60, 40, 10],
      ]
    );
    assert.deepEqual(
      facts.invocations.map((i) => i.reportedModels),
      [["actual-model"], ["actual-model"]]
    );
    assert.equal(
      facts.phases.reduce((n, p) => n + (p.wallMs ?? 0), 0),
      2400
    );

    const bytes = listCaptures(f.session)
      .map(({ body }) => JSON.stringify(body))
      .join("");

    assert.doesNotMatch(bytes, /private|promptPath|logPath|sessionId/u);
  } finally {
    f.cleanup();
  }
});

test("disabled toolkit diagnostics add no fields or artifacts and diagnostic I/O cannot change a result", async () => {
  for (const enabled of [false, true]) {
    const f = sessionFixture({ memory: true });

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill);
      fs.writeFileSync(
        path.join(skill, "config.jsonc"),
        JSON.stringify(minimalConfig({ diagnostics: enabled }))
      );
      f.deps.skillRoot = skill;

      if (enabled) {
        dropDocs(f.session);
      }

      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      const handler: Handler = async ({ deps }) => {
        assert.equal(deps.delegate === f.deps.delegate, !enabled);

        return {
          ok: false,
          exit: 4,
          reason: "native-pending",
          summary: "pending",
          value: { pending: [] },
        };
      };

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { output } = await expectCall(
        f,
        4,
        ["review", "run", "plan.md", "--host", "codex"],
        { handler }
      );

      assert.equal(output.reason, "native-pending");
      assert.doesNotMatch(JSON.stringify(output), /diagnostic|retro/u);

      if (!enabled) {
        assert.deepEqual(listCaptures(f.session), []);
      }
    } finally {
      f.cleanup();
    }
  }
});

test("diagnostics keep durable attempts across a later crash and exclude cumulative or unlaunched usage", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify(minimalConfig({ diagnostics: true }))
    );
    f.deps.skillRoot = skill;
    let now = 0;
    f.deps.clock = () => now;
    // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
    f.deps.delegate = reportingDelegate(async () => {
      now += 1500;

      return {
        outcome: {
          status: "ok",
          text: "answer",
          sessionId: null,
        },
        invocations: [
          {
            platform: "codex",
            model: "first",
            effort: "high",
            mode: "cli",
            launched: false,
            outcome: "config",
            usage: {
              input: 90,
              output: 10,
              provenance: "stdout",
            },
          },
          {
            platform: "codex",
            model: "second",
            effort: "high",
            mode: "cli",
            launched: true,
            outcome: "ok",
            durationMs: 1500,
          },
        ],
      };
    });

    const handler: Handler = async ({ deps }) => {
      await deps.delegate(
        "codex",
        slotRequest(".", "codex[0]", { model: "second", effort: "high" }),
        "cli"
      );

      const facts = sessionFacts(
        f.session,
        { records: [], lastSeq: 0 },
        "running"
      );

      assert.equal(
        facts.invocations.length,
        2,
        "attempts persisted before handler completion"
      );
      throw new Error("after durable slot boundary");
    };

    await expectCall(
      f,
      2,
      ["review", "run", "example.plan.md", "--host", "codex"],
      { handler }
    );
    writeCapture(f.session, "corrupt.json", { notACapture: true });

    const facts = sessionFacts(f.session, { records: [], lastSeq: 0 }, "fault");

    assert.equal(facts.invocations.length, 2);
    assert.ok(facts.invocations.every((i) => i.usage === undefined));
    assert.deepEqual(
      facts.invocations.map((i) => [i.model, i.mode, i.effort, i.launched]),
      [
        ["first", "cli", "high", false],
        ["second", "cli", "high", true],
      ]
    );
    assert.equal(facts.phases[0]?.name, "plan review");
    assert.equal(facts.phases[0]?.outcome, "fault");

    const report = fs.readFileSync(
      writeDiagnosticsPair(f.session, [facts]).path,
      "utf-8"
    );

    assert.match(report, /delegates 0\/1/u);
    assert.match(report, /Timing scope: summed tool-call durations/u);
  } finally {
    f.cleanup();
  }
});

test("diagnostics preserve exception attempts and durable capture boundaries", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify(minimalConfig({ diagnostics: true }))
    );
    f.deps.skillRoot = skill;

    const error = new Error("private error");

    f.deps.delegate = (_platform, request) => {
      request.onInvocation?.({
        platform: "claude",
        model: "m",
        effort: null,
        mode: "cli",
        launched: true,
        outcome: "ok",
      });
      throw error;
    };

    const observer = defined(observe(f, "delegate run"));

    assert.equal(listCaptures(f.session).length, 1);
    await assert.rejects(
      observer.deps.delegate(
        "claude",
        slotRequest(f.session, "claude[0]"),
        "cli"
      ),
      (e) => e === error
    );
    const opened = onlyCapture(f.session);
    assert.ok(Array.isArray(opened["invocations"]));
    assert.equal(opened["invocations"].length, 1);
    assert.equal(opened["result"], undefined);
    observer.finish({
      ok: false,
      exit: 2,
      reason: "invalid-input",
      summary: "/private/path",
      value: null,
    });
    const completed = onlyCapture(f.session);
    assert.ok(isRecord(completed["result"]));
    assert.deepEqual(
      sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete")
        .rejectedTools,
      [{ tool: "delegate", action: "run", cls: "invalid-input" }]
    );
    assert.doesNotMatch(JSON.stringify(completed), /private/u);
  } finally {
    f.cleanup();
  }
});

test("capture records the raw host id beside an unchanged host thread", () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill, { recursive: true });
    writeJson(
      path.join(skill, "config.jsonc"),
      minimalConfig({ diagnostics: true })
    );
    f.deps.skillRoot = skill;
    f.caller.host = "claude";

    const captureWith = (env: Record<string, string>) => {
      clearCaptures(f.session);
      f.deps.env = env;

      defined(observe(f, "delegate run")).finish({
        ok: true,
        exit: 0,
        summary: "done",
        value: null,
      });

      return onlyCapture(f.session);
    };

    const valid = captureWith({ CLAUDE_CODE_SESSION_ID: "host-thread-1" });
    assert.equal(valid["hostId"], "host-thread-1");

    assert.equal(
      valid["hostThread"],
      hostThreadOf("claude", "host-thread-1", f.session)
    );
    assert.equal(readCaptures(f.session).captures[0]?.hostId, "host-thread-1");

    const malformed = captureWith({ CLAUDE_CODE_SESSION_ID: "../bad-id" });
    assert.equal(malformed["hostId"], undefined);
    assert.equal(malformed["hostThread"], undefined);

    const absent = captureWith({});
    assert.equal(absent["hostId"], undefined);
    assert.equal(absent["hostThread"], undefined);

    for (const hostId of ["../bad-id", "has space", "", 7]) {
      assert.equal(readBack(f.session, { hostId }).hostId, undefined);
    }
  } finally {
    f.cleanup();
  }
});

test("refusal message is captured when enabled and absent when disabled", () => {
  const summary =
    "Unknown value incrementFacts in /Users/alice/Client Acme/plan.md";

  const captureOf = (enabled: boolean) => {
    const f = sessionFixture({ memory: true });

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill);
      writeJson(path.join(skill, "config.jsonc"), { diagnostics: enabled });
      f.deps.skillRoot = skill;

      const observer = observe(f, "delegate run");

      observer?.finish({
        ok: false,
        exit: 2,
        reason: "invalid-input",
        summary,
        value: null,
      });

      return {
        bodies: captureBodies(f.session),
        rejected: sessionFacts(
          f.session,
          { records: [], lastSeq: 0 },
          "complete"
        ).rejectedTools,
      };
    } finally {
      f.cleanup();
    }
  };

  const { bodies, rejected } = captureOf(true);

  assert.deepEqual(rejected, [
    {
      tool: "delegate",
      action: "run",
      cls: "invalid-input",
      message: "Unknown value incrementFacts in <redacted>",
    },
  ]);
  assert.doesNotMatch(JSON.stringify(bodies), /alice|Acme|plan\.md/u);
  assert.deepEqual(captureOf(false), { bodies: [], rejected: [] });

  // A hand-edited capture passes the same allowlist on read.
  assert.deepEqual(
    sanitizeFacts({
      ...EMPTY_RUN,
      rejectedTools: [
        {
          tool: "delegate",
          action: "run",
          cls: "invalid-input",
          message: "ok 42",
        },
        {
          tool: "delegate",
          action: "run",
          cls: "invalid-input",
          message: "/Users/alice/secret",
        },
        { tool: "delegate", action: "run", cls: "invalid-input", message: 7 },
      ],
    }).rejectedTools,
    [
      {
        tool: "delegate",
        action: "run",
        cls: "invalid-input",
        message: "ok <redacted>",
      },
      { tool: "delegate", action: "run", cls: "invalid-input" },
      { tool: "delegate", action: "run", cls: "invalid-input" },
    ]
  );
});

test("a capture whose start no clock can give counts as corrupt, and a start of zero is read", () => {
  const f = sessionFixture({ memory: true });

  try {
    const body = captureBody("lint-run", { start: 0, end: 1 });
    writeCapture(f.session, "zero.json", body);
    writeCapture(f.session, "missing.json", { ...body, start: undefined });
    writeCapture(f.session, "negative.json", { ...body, start: -1 });
    writeCapture(f.session, "past-date.json", { ...body, start: 9e15 });
    const { captures, corrupt } = readCaptures(f.session);

    assert.deepEqual(
      captures.map(({ ref }) => ref),
      ["zero"]
    );
    assert.equal(corrupt, 3);
  } finally {
    f.cleanup();
  }
});

test("a capture that dispatch 0.9.2 stored counts as corrupt, and the report states the loss", () => {
  const f = sessionFixture({ memory: true });

  try {
    writeCapture(f.session, "old.json", {
      os: "linux",
      host: "claude",
      phases: [{ key: "lint-run", name: "implementation", outcome: "ok" }],
      invocations: [],
      reviews: [],
      capture: { state: "completed", start: 1000, end: 1100 },
    });
    writeCapture(
      f.session,
      "new.json",
      captureBody("lint-run", { start: 2000, end: 2100 })
    );

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    assert.equal(facts.collection?.completed, 1);
    assert.equal(facts.collection?.corrupt, 1);
    assert.match(
      renderDiagnostics([facts]).text,
      /Collection health: partial.*corrupt 1/u
    );
  } finally {
    f.cleanup();
  }
});

test("recovery selections follow the start of their call, not the name of its capture", () => {
  const f = sessionFixture({ memory: true });

  try {
    const later = "00000000-0000-4000-8000-000000000000";
    const earlier = "ffffffff-ffff-4fff-8fff-ffffffffffff";

    for (const [ref, start] of [
      [later, 20],
      [earlier, 10],
    ] as const) {
      writeCapture(
        f.session,
        `${ref}.json`,
        captureBody("status-show", {
          start,
          result: {
            end: start + 1,
            outcome: "ok",
            recoverySelection: {
              review: "code-integration",
              targetHash: "a".repeat(64),
              round: 2,
              generation: 1,
            },
          },
        })
      );
    }

    assert.deepEqual(
      sessionFacts(
        f.session,
        { records: [], lastSeq: 0 },
        "complete"
      ).recoverySelections?.map(({ ref }) => ref),
      [earlier, later]
    );
  } finally {
    f.cleanup();
  }
});
