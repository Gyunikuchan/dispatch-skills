import { isRecord } from "../../lib/json.ts";
import type { JsonObject } from "../../lib/json.ts";

/** Returns the clean value, or `undefined` when it refuses the raw one. */
export type Gate<T> = (raw: unknown) => T | undefined;

interface Optional<T> {
  readonly optional: Gate<T>;
}

type Fields = Readonly<Record<string, Gate<unknown> | Optional<unknown>>>;

type OptionalKey<F> = {
  [K in keyof F]: F[K] extends Optional<unknown> ? K : never;
}[keyof F];

type ObjectOf<F> = {
  [K in Exclude<keyof F, OptionalKey<F>>]: Infer<F[K]>;
} & {
  [K in OptionalKey<F>]?: F[K] extends Optional<infer T> ? T : never;
};

type Flat<T> = { [K in keyof T]: T[K] };

/** The clean value of a gate. */
export type Infer<G> = G extends (raw: unknown) => infer T
  ? Exclude<T, undefined>
  : never;

/** The fields a gate for `T` must name: a key of `T` without a gate does not compile. */
export type FieldsOf<T> = {
  [K in keyof T]-?: Partial<Pick<T, K>> extends Pick<T, K>
    ? Optional<Exclude<T[K], undefined>>
    : Gate<T[K]>;
};

/** A field that may be absent; a refused value drops the field, where any other field drops the record. */
export const optional = <T>(gate: Gate<T>): Optional<T> => ({ optional: gate });

const accepts = <F extends Fields>(
  fields: F,
  value: unknown
): value is Flat<ObjectOf<F>> =>
  isRecord(value) &&
  Object.entries(fields).every(
    ([key, field]) => typeof field !== "function" || value[key] !== undefined
  );

const cleanField = (field: Fields[string], raw: unknown) => {
  if (typeof field === "function") {
    return field(raw);
  }

  return raw === undefined ? undefined : field.optional(raw);
};

/** Keeps the named fields only. */
export const object =
  <F extends Fields>(fields: F): Gate<Flat<ObjectOf<F>>> =>
  (raw) => {
    const source = isRecord(raw) ? raw : undefined;

    const clean =
      source &&
      Object.fromEntries(
        Object.entries(fields)
          .map(([key, field]) => [key, cleanField(field, source[key])] as const)
          .filter(([, value]) => value !== undefined)
      );

    return accepts(fields, clean) ? clean : undefined;
  };

/** Rules over more than one field; `undefined` drops the record. */
export const refine =
  <T, U>(
    gate: Gate<T>,
    next: (clean: T, raw: JsonObject) => U | undefined
  ): Gate<U> =>
  (raw) => {
    const clean = gate(raw);

    return clean === undefined || !isRecord(raw) ? undefined : next(clean, raw);
  };

export const orElse =
  <T, F extends string | number | boolean | object | null>(
    gate: Gate<T>,
    fallback: F
  ) =>
  (raw: unknown): T | F =>
    gate(raw) ?? fallback;

export const oneOf =
  <const T extends readonly unknown[]>(values: T): Gate<T[number]> =>
  (raw) =>
    values.find((value) => value === raw);

/** A marker that is present only when true. */
export const flag: Gate<true> = oneOf([true]);

export const boolean: Gate<boolean> = oneOf([true, false]);

/** The accepted items, at most `max`; no list reads as an empty one. */
export const listOf =
  <T>(item: Gate<T>, max = Infinity) =>
  (raw: unknown): T[] => {
    const clean: T[] = [];

    for (const value of Array.isArray(raw) ? raw : []) {
      const kept = item(value);

      if (kept !== undefined && clean.length < max) {
        clean.push(kept);
      }
    }

    return clean;
  };

/** `listOf`, refused when no item is left. */
export const someOf = <T>(item: Gate<T>, max?: number): Gate<T[]> => {
  const list = listOf(item, max);

  return (raw) => {
    const clean = list(raw);

    return clean.length > 0 ? clean : undefined;
  };
};

/** The accepted values of the named keys; refused when none is left. */
export const keyed =
  <K extends string, T>(
    keys: readonly K[],
    gate: Gate<T>
  ): Gate<Partial<Record<K, T>>> =>
  (raw) => {
    const clean: Partial<Record<K, T>> = {};
    const source = isRecord(raw) ? raw : {};

    for (const key of keys) {
      const value = source[key] === undefined ? undefined : gate(source[key]);

      if (value !== undefined) {
        clean[key] = value;
      }
    }

    return Object.keys(clean).length > 0 ? clean : undefined;
  };
