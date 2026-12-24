export const DASH = "—";

/** `1h 4m 12s` | `45s` | `<1s`; unavailable renders `—`. */
export const formatDuration = (ms: number | undefined) => {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return DASH;
  }

  if (ms < 1000) {
    return "<1s";
  }

  const s = Math.floor(ms / 1000);

  const h = Math.floor(s / 3600);

  const m = Math.floor((s % 3600) / 60);

  if (h > 0) {
    return `${h}h ${m}m ${s % 60}s`;
  }

  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
};

/** Marks a visible cell with no meaning, unlike `DASH`, which marks a value that was not measured. */
export const NA = "n/a";

export const pct = (share: number) => `${Math.round(share * 100)}%`;

export const num = (n: number | undefined) =>
  n === undefined
    ? DASH
    : String(Math.round(n)).replaceAll(/\B(?=(?<cap1>\d{3})+(?!\d))/gu, ",");

/** Joins the present warnings into one line; `undefined` when there is none. */
export const joinWarnings = (...parts: readonly (string | undefined)[]) => {
  const kept = parts.filter((part) => part !== undefined && part !== "");

  return kept.length ? kept.join("; ") : undefined;
};
