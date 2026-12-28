import { isRecord } from "../../lib/json.ts";
import { COMPONENTS } from "./components.ts";
import { opt } from "./defined.ts";
import {
  FIELD_BYTES,
  ITEM_ID_FORM,
  itemId,
  gatedLine,
} from "./diagnostics-gates.ts";
import { headingSlug, sectionOf } from "./markdown-structure.ts";

/** Key order is severity order. Hosts send the keys; the report renders the labels. */
export const CATEGORIES = {
  correctness: "Correctness / protocol",
  "token-economy": "Token economy",
  speed: "Speed",
  "review-convergence": "Review convergence",
  "instruction-clarity": "Instruction clarity",
  "information-access": "Information access",
} as const;

export type Category = keyof typeof CATEGORIES;

export const MAX_OBSERVATIONS = 20;

interface RetroObservation {
  id: string;
  component: string;
  /** `none`, or `<file>.md#<heading>` of the Dispatch rule that covers the case. */
  rule?: string;
  category: Category;
  evidence: string;
  impact: string;
  proposedFix: string;
}

/** The keys of a note, in the order a repair message lists them. */
export const RETRO_FIELDS = [
  "id",
  "component",
  "rule",
  "category",
  "evidence",
  "impact",
  "proposedFix",
] as const satisfies readonly (keyof RetroObservation)[];

/** Retro gate rejection reasons, in the order the report lists them. */
export const RETRO_REJECTIONS = [
  "over cap",
  "invalid id",
  "duplicate id",
  "unknown component",
  "unknown category",
  "invalid text",
] as const;

export type RetroRejection = (typeof RETRO_REJECTIONS)[number];

/** A path relative to the skill root, also for one given from the repository root. */
export const shippedPathOf = (file: string) =>
  file.replace(/^skills\/dispatch\//u, "");

const componentOf = (v: unknown) =>
  (typeof v === "string" ? [shippedPathOf(v)] : []).find((relative) =>
    COMPONENTS.has(relative)
  );

/** The normalized rule of a note by its form alone: `none`, or a shipped `.md` component and a heading anchor; `undefined` for any other value. */
export const ruleOfForm = (v: unknown) => {
  const text = gatedLine(v);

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

/** Each rejection counts once under the first rule it breaks. */
export const retroObservations = (value: unknown) => {
  /** `position` counts from 1. */
  const rejections: {
    position: number;
    id?: string;
    reason: RetroRejection;
  }[] = [];

  if (!Array.isArray(value)) {
    return { values: [], rejections };
  }

  const items: unknown[] = value;
  const values: RetroObservation[] = [];

  for (const [index, item] of items.entries()) {
    const row = isRecord(item) ? item : {};
    const id = itemId(row["id"]);

    const reject = (reason: RetroRejection) => {
      rejections.push({ position: index + 1, ...opt("id", id), reason });
    };

    const component = componentOf(row["component"]);
    const category = categoryOf(row["category"]);
    const evidence = gatedLine(row["evidence"]);
    const impact = gatedLine(row["impact"]);
    const proposedFix = gatedLine(row["proposedFix"]);

    if (index >= MAX_OBSERVATIONS) {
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

  return { values, rejections };
};

export type RetroNotes = ReturnType<typeof retroObservations>;

/** `undefined` for a friction note. */
export const groundingPhaseOf = ({ id }: { id: string }) =>
  id.startsWith("grounding-") ? id.slice("grounding-".length) : undefined;

/** What the gate accepts for each rejection reason, for a repair message. */
export const RETRO_FORMS: Record<RetroRejection, string> = {
  "over cap": `at most ${MAX_OBSERVATIONS} notes`,
  "invalid id": ITEM_ID_FORM,
  "duplicate id": "each id used once",
  "unknown component":
    "a shipped Dispatch file, relative to the skill root, such as SKILL.md",
  "unknown category": Object.keys(CATEGORIES).join(", "),
  "invalid text": `evidence, impact and proposedFix each non-empty, at most ${FIELD_BYTES} bytes, with no absolute path, URL, email, UUID or secret`,
};
