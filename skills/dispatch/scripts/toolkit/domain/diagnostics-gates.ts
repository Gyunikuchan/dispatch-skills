import { isCount, isNonBlank, isRecord } from "../../lib/json.ts";
import { isIsoDate } from "../../lib/pricing.ts";
import { validSessionId } from "../../lib/session.ts";
import { HOST_ROLES, MAX_RESPONSE_AGENTS } from "../../lib/usage/rows.ts";
import { COMPONENTS } from "./components.ts";
import { opt } from "./defined.ts";
import {
  DELEGATE_AGENT,
  isActorAgent,
  REVIEW_KEY,
  SUBJECT_ID,
} from "./diagnostic-events.ts";
import { CATEGORIES, DIAGNOSTIC_LIMITS } from "./diagnostics-types.ts";
import type {
  Category,
  RetroObservation,
  RetroRejection,
} from "./diagnostics-types.ts";
import type { Gate } from "./gate.ts";
import { headingSlug, sectionOf } from "./markdown-structure.ts";

// SECTION: Field gates

// Host text may name dispatch files and slash commands, never machine, network, or identity locators.
const PROHIBITED: readonly RegExp[] = [
  // POSIX absolute or home path
  /(?:^|[\s"'`(<[=,;])(?:~|\/[^\s/"'`]+)\/[^\s/"'`]/u,
  // drive letter or UNC share
  /\b[A-Za-z]:[\\/]|\\\\[^\s\\]+\\/u,
  // URL host
  /\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|io|dev|ai|app|cloud|internal|corp)\b/iu,
  // email
  /[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/u,
  // UUID-like or long hex id
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[0-9a-f]{32,}\b/iu,
];

const locatorFree = (v: string) => !PROHIBITED.some((re) => re.test(v));

// A refusal word is a plain word, an option name, a quoted key or one `data.<field>` or `record.<field>` token (the ledger names the rejected field): no digit, slash, backslash, `@`, `_`, `=`, second dot segment or other symbol, so no locator, host or credential shape matches.
const REFUSAL_WORD =
  /^[`'"(]?(?:-{0,2}[A-Za-z][A-Za-z-]{0,23}|(?:data|record)\.[A-Za-z][A-Za-z-]{0,23})[`'")]?[.,;:]?$/u;

export const REFUSAL_REDACTED = "<redacted>";
const REFUSAL_MESSAGE_BYTES = 160;

/**
 * The refusal summary's leading allowlisted words; from the first other token to the end, one `<redacted>`, so no word after an echoed value survives. Clips at a word boundary; `undefined` when no word is kept.
 */
export const refusalMessage = (text: string) => {
  const tokens = text.split(/\s+/u).filter(Boolean);
  const stop = tokens.findIndex((token) => !REFUSAL_WORD.test(token));
  let kept = stop === -1 ? tokens : tokens.slice(0, stop);
  let redacted = stop !== -1;

  const render = () =>
    [...kept, ...(redacted ? [REFUSAL_REDACTED] : [])].join(" ");

  if (Buffer.byteLength(render()) > REFUSAL_MESSAGE_BYTES) {
    const words = kept;
    let bytes = 0;

    kept = [];
    redacted = true;

    for (const word of words) {
      const size = bytes + (kept.length > 0 ? 1 : 0) + Buffer.byteLength(word);

      if (size + 1 + REFUSAL_REDACTED.length > REFUSAL_MESSAGE_BYTES) {
        break;
      }

      kept.push(word);
      bytes = size;
    }
  }

  const message = render();

  return kept.length > 0 && locatorFree(message) ? message : undefined;
};

export const refusalText: Gate<string> = (v) =>
  typeof v === "string" ? refusalMessage(v) : undefined;

// Every rendered identifier and alias passes the locator gate too: a well-formed id can still be a UUID or a host name.
const match =
  (re: RegExp): Gate<string> =>
  (v) =>
    typeof v === "string" && re.test(v) && locatorFree(v) ? v : undefined;

// A raw host id stays a shell-safe session id, the form adapters accept; it never renders.
export const hostId: Gate<string> = (v) =>
  typeof v === "string" ? (validSessionId(v) ?? undefined) : undefined;

const RESPONSE_AGENT = /^(?<role>[a-z]+)-(?<serial>[1-9]\d*)$/u;

// Producer: `lib/usage/index.ts` numbers agents `<role>-<serial>` up to `MAX_RESPONSE_AGENTS`.
export const responseAgent: Gate<string> = (v) => {
  const text = typeof v === "string" ? v : "";
  const { role, serial } = RESPONSE_AGENT.exec(text)?.groups ?? {};

  return HOST_ROLES.some((r) => r === role) &&
    Number(serial) <= MAX_RESPONSE_AGENTS &&
    locatorFree(text)
    ? text
    : undefined;
};

export const actorAgent: Gate<string> = (v) =>
  typeof v === "string" && isActorAgent(v) && locatorFree(v) ? v : undefined;

export const delegateAgent = match(DELEGATE_AGENT);
export const subjectId = match(SUBJECT_ID);
export const reviewId = match(REVIEW_KEY);
export const itemId = match(/^[A-Za-z0-9_-]{1,48}$/u);
export const targetSlot = match(/^[A-Za-z0-9_-]{1,40}\[\d{1,3}\]$/u);
export const configKey = match(/^[A-Za-z0-9_-]{1,40}$/u);
export const version = match(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,32})?$/u);

export const yieldIssueKey = match(
  /^review-[0-9a-f]{16}\/[0-9]{1,6}\/g[0-9]{1,6}\/[A-Za-z0-9._-]{1,40}$/u
);

export const slotLabel = match(/^[A-Za-z0-9_.-]{1,40}(?:\[\d{1,3}\])?$/u);
export const token = match(/^[a-z][a-z0-9-]{0,39}$/u);
export const phaseKey = match(/^[a-z0-9][a-z0-9/._-]{0,127}$/u);

const modelNameOf = (v: string) => {
  // A qualified model's UUID namespace is configuration, while its suffix still passes every locator gate.
  const name = v.replace(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//iu,
    ""
  );

  return name !== "" && locatorFree(name) ? v : undefined;
};

export const modelName: Gate<string> = (v) =>
  typeof v === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9_.:/@[\]-]{0,95}$/u.test(v) &&
  !/^[A-Za-z]:|\/\//u.test(v)
    ? modelNameOf(v)
    : undefined;

/** A build hash, exempt from the long-hex locator rule; only its 12-character prefix is kept. */
export const build: Gate<string> = (v) =>
  typeof v === "string" && /^[a-f0-9]{12,64}$/u.test(v)
    ? v.slice(0, 12)
    : undefined;

// A target hash, exempt from the long-hex locator rule; it links records and never renders.
export const digest: Gate<string> = (v) =>
  typeof v === "string" && /^[0-9a-f]{64}$/u.test(v) ? v : undefined;

// Only the UUID v4 minted for a capture is eligible for correlation.
export const recoveryRef: Gate<string> = (v) =>
  typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
    v
  )
    ? v
    : undefined;

export const count: Gate<number> = (v) => (isCount(v) ? v : undefined);

export const positive: Gate<number> = (v) =>
  isCount(v) && v > 0 ? v : undefined;

export const factor: Gate<number> = (v) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

export const millis: Gate<number> = (v) => {
  const ms = factor(v);

  return ms === undefined ? undefined : Math.round(ms);
};

export const isoDate: Gate<string> = (v) =>
  typeof v === "string" && isIsoDate(v) ? v : undefined;

// A UTC instant that survives a `Date` round trip, so no calendar overflow or offset form passes.
export const isoInstant: Gate<string> = (v) => {
  const ms =
    typeof v === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(v)
      ? Date.parse(v)
      : Number.NaN;

  return typeof v === "string" &&
    Number.isFinite(ms) &&
    new Date(ms).toISOString() === v
    ? v
    : undefined;
};

/** One-line host or validator text, or undefined when empty, oversized, or carrying a prohibited locator. */
const safeText = (v: unknown) =>
  isNonBlank(v) &&
  Buffer.byteLength(v) <= DIAGNOSTIC_LIMITS.fieldBytes &&
  locatorFree(v)
    ? v.replaceAll(/\s+/gu, " ").trim()
    : undefined;

const componentOf = (v: unknown) =>
  (typeof v === "string" ? [v.replace(/^skills\/dispatch\//u, "")] : []).find(
    (relative) => COMPONENTS.has(relative)
  );

/** The normalized rule of a note by its form alone: `none`, or a shipped `.md` component and a heading anchor; `undefined` for any other value. */
export const ruleOfForm = (v: unknown) => {
  const text = safeText(v);

  if (text === undefined || text === "none") {
    return text;
  }

  const at = text.indexOf("#");
  const file = componentOf(text.slice(0, at));
  const anchor = text.slice(at + 1);

  return at > 0 &&
    file?.endsWith(".md") === true &&
    anchor !== "" &&
    headingSlug(anchor) === anchor
    ? `${file}#${anchor}`
    : undefined;
};

/** A rule of the right form when it is `none` or its shipped file, as `readShipped` gives it, has its heading. */
export const shippedRule = (
  rule: string,
  readShipped: (component: string) => string | null
) => {
  if (rule === "none") {
    return rule;
  }

  const [file = "", anchor = ""] = rule.split("#");
  const text = readShipped(file);

  return text !== null && sectionOf(text, anchor) !== null ? rule : undefined;
};

const isCategory = (key: string): key is Category =>
  Object.hasOwn(CATEGORIES, key);

const categoryOf = (v: unknown) =>
  Object.keys(CATEGORIES)
    .filter(isCategory)
    .find((key) => v === key || v === CATEGORIES[key]);

// SECTION: Retro gate

/** Gates host retro items: at most `DIAGNOSTIC_LIMITS.observations`, valid id, dispatch-owned component, known category, bounded locator-free text. Each rejection counts once under the first rule it breaks. */
export const retroObservations = (value: unknown) => {
  const rejectedBy: Partial<Record<RetroRejection, number>> = {};

  /** One entry per refused note, in input order; `position` counts from 1. */
  const rejections: {
    position: number;
    id?: string;
    reason: RetroRejection;
  }[] = [];

  if (!Array.isArray(value)) {
    return {
      state: "invalid",
      values: [],
      rejected: 0,
      rejectedBy,
      rejections,
    };
  }

  const items: unknown[] = value;
  const values: RetroObservation[] = [];

  for (const [index, item] of items.entries()) {
    const row = isRecord(item) ? item : {};
    const id = itemId(row["id"]);

    const reject = (reason: RetroRejection) => {
      rejections.push({ position: index + 1, ...opt("id", id), reason });
      rejectedBy[reason] = (rejectedBy[reason] ?? 0) + 1;
    };

    const component = componentOf(row["component"]);
    const category = categoryOf(row["category"]);
    const evidence = safeText(row["evidence"]);
    const impact = safeText(row["impact"]);
    const proposedFix = safeText(row["proposedFix"]);

    if (index >= DIAGNOSTIC_LIMITS.observations) {
      reject("over cap");
    } else if (id === undefined) {
      reject("invalid id");
    } else if (values.some((v) => v.id === id)) {
      reject("duplicate id");
    } else if (component === undefined) {
      reject("unknown component");
    } else if (category === undefined) {
      reject("unknown category");
    } else if (
      evidence === undefined ||
      impact === undefined ||
      proposedFix === undefined
    ) {
      reject("invalid text");
    } else {
      values.push({
        id,
        component,
        ...opt("rule", ruleOfForm(row["rule"])),
        category,
        evidence,
        impact,
        proposedFix,
      });
    }
  }

  return {
    state: items.length ? "collected" : "empty",
    values,
    rejected: rejections.length,
    rejectedBy,
    rejections,
  };
};
