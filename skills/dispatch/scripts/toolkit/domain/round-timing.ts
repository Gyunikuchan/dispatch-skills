import { defined } from "./defined.ts";
import type { RunFacts } from "./diagnostics-facts.ts";
import type { UnmeasuredReason } from "./diagnostics-types.ts";

export type RoundTiming = NonNullable<RunFacts["roundTiming"]>[number];

const unmeasuredReasonOf = (
  attempts: RoundTiming["slots"][number]["attempts"]
): UnmeasuredReason => {
  if (attempts.some((a) => a.surface === "native")) {
    return "native without timing";
  }

  const started = attempts.filter((a) => a.startMs !== undefined);

  if (started.some((a) => a.wrapUp === true || a.outcome === "timeout")) {
    return "killed";
  }

  return started.length > 0 ? "no end" : "not launched";
};

/** A round with an unmeasured slot makes its critical path a lower bound. */
export const timingSlotsOf = (round: RoundTiming) => {
  const spans = round.slots.map(({ attempts }) => {
    const valid = attempts.flatMap((a) =>
      a.startMs !== undefined && a.endMs !== undefined && a.endMs >= a.startMs
        ? [{ start: a.startMs, end: a.endMs }]
        : []
    );

    return valid.length
      ? {
          start: Math.min(...valid.map((v) => v.start)),
          end: Math.max(...valid.map((v) => v.end)),
        }
      : undefined;
  });

  const timed = spans.flatMap((span) => span ?? []);
  const first = Math.min(...timed.map((span) => span.start));
  const last = Math.max(...timed.map((span) => span.end));
  const latest = spans.findIndex((span) => span?.end === last);

  return round.slots.map((slot, i) => {
    const span = spans[i];
    const critical = i === latest;

    return {
      slot:
        slot.responder === undefined
          ? slot.slot
          : `${slot.slot} → ${slot.responder}`,
      name: slot.slot,
      model: slot.model,
      startOffsetMs: span && span.start - first,
      wallMs: span && span.end - span.start,
      slackMs: span && last - span.end,
      critical,
      lowerBound: critical && timed.length < spans.length,
      unmeasured: span ? undefined : unmeasuredReasonOf(slot.attempts),
    };
  });
};

export const roundSpanOf = (round: RoundTiming) => {
  const slots = timingSlotsOf(round);
  const critical = slots.find((slot) => slot.critical);

  return {
    critical,
    wallMs:
      critical && defined(critical.startOffsetMs) + defined(critical.wallMs),
    lowerBound: slots.some((slot) => slot.unmeasured !== undefined),
  };
};
