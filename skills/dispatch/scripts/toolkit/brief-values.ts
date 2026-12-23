import { isNonBlank, isRecord } from "../lib/json.ts";
import type { HandlerContext } from "./handler.ts";
import { readJsonPayload } from "./input.ts";
import type { DirectFieldSpec } from "./input.ts";
import { ToolError } from "./output.ts";

/** How one brief value is read: its text, or undefined for a malformed value, whose refusal states what the field accepts. */
interface ValueForm {
  readonly accepts: string;
  readonly read: (value: unknown) => string | undefined;
}

export const TEXT: ValueForm = {
  accepts: "a non-blank string is required",
  read: (value) => (isNonBlank(value) ? value : undefined),
};

/** One value of a brief: its direct flag, its JSON key and its form, which is `TEXT` unless named. */
export type BriefField = DirectFieldSpec & { readonly form?: ValueForm };

type BriefValues<Field extends BriefField> = {
  [
    Item in Field as Item extends { optional: true } ? never : Item["key"]
  ]: string;
} & {
  [
    Item in Field as Item extends { optional: true } ? Item["key"] : never
  ]?: string;
};

const refusal = (message: string) => new ToolError(1, "invalid-input", message);

/** Validates parsed brief values; an unknown, missing or malformed value refuses before anything is written. */
const checkValues = <const Field extends BriefField>(
  parsed: unknown,
  fields: readonly Field[]
) => {
  if (!isRecord(parsed)) {
    throw refusal("Values payload must hold a JSON object");
  }

  const allowed = fields.map(({ key }) => key);

  for (const key of Object.keys(parsed)) {
    if (!allowed.includes(key)) {
      throw refusal(
        `Unknown value ${key}; allowed values: ${allowed.join(", ")}`
      );
    }
  }

  const out: Record<string, string> = {};

  for (const { key, optional, form = TEXT } of fields) {
    const given = parsed[key];
    const value = form.read(given);

    if (value !== undefined) {
      out[key] = value;
    } else if (given !== undefined || optional !== true) {
      throw refusal(
        `${given === undefined ? "Missing" : "Malformed"} value ${key}; ${form.accepts}`
      );
    }
  }

  // The loop above refused every missing or malformed value; this only carries that proof into the type.
  const isComplete = (
    values: typeof out
  ): values is typeof out & BriefValues<Field> =>
    fields.every(({ key, optional }) => optional === true || key in values);

  if (!isComplete(out)) {
    throw refusal("Missing value");
  }

  return out;
};

const payloadSpec = (label: string, fields: readonly BriefField[]) => ({
  positional: "values",
  inlineFlag: "json",
  direct: fields,
  label,
});

/** The brief values of a call, given as a JSON payload or as the fields' direct flags; a call may give none when every field is optional. */
export const readBriefValues = <const Field extends BriefField>(
  ctx: HandlerContext,
  label: string,
  fields: readonly Field[]
) => {
  const payload = readJsonPayload(ctx, {
    ...payloadSpec(label, fields),
    optional: fields.every(({ optional }) => optional === true),
  });

  // Strict `undefined` only: a JSON `null` stays a malformed payload.
  return checkValues(payload === undefined ? {} : payload, fields);
};

/** As `readBriefValues`, but undefined for a call that gives no values. */
export const readGivenBriefValues = <const Field extends BriefField>(
  ctx: HandlerContext,
  label: string,
  fields: readonly Field[]
) => {
  const payload = readJsonPayload(ctx, {
    ...payloadSpec(label, fields),
    optional: true,
  });

  return payload === undefined ? undefined : checkValues(payload, fields);
};
