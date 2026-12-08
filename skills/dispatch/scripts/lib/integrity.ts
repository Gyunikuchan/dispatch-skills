// Skill-hash integrity check before dispatch. A drifted, missing, or extra
// hashed file is a violation; a missing manifest disables the check with a warning.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { canonicalMarkdown } from "./canonical-markdown.ts";

export const MANIFEST_NAME = "skill-hashes.json";
const SCRIPT_EXTENSION = /\.ts$/u;
const REFERENCE_EXTENSION = /\.(?:md|json)$/u;

/** Hex SHA-256 of text or bytes. */
export const sha256 = (data: string | Uint8Array) =>
  crypto.createHash("sha256").update(data).digest("hex");

// SECTION: JSON shapes

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | JsonObject;

/** A parsed JSON object; absent keys read as undefined. */
export interface JsonObject {
  [key: string]: JsonValue | undefined;
}

/** `JSON.parse` without a reviver produces exactly a JsonValue. */
export const parseJson: (text: string) => JsonValue = JSON.parse;

// SECTION: skill file hashing

const isObjectValue = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object";

// Key-sorted re-serialization so JSON key order and whitespace do not change the hash.
export const sortedJson: (value: unknown) => string = (value) => {
  if (Array.isArray(value)) {
    return `[${value.map(sortedJson).join(",")}]`;
  }

  if (isObjectValue(value)) {
    return `{${Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${sortedJson(value[key])}`)
      .join(",")}}`;
  }

  return JSON.stringify(value);
};

// NOTE: unparseable JSON hashes as CRLF-normalized text so it still drifts deterministically.
const jsonForm = (text: string) => {
  try {
    return sortedJson(JSON.parse(text));
  } catch {
    return text.replaceAll("\r\n", "\n");
  }
};

// Markdown and JSON formatter rewrites are not meaning changes, so they hash canonically. `.ts` stays exact
// (CRLF-normalized only) because whitespace there can be meaningful and must not be hidden by a formatter.
// `.gitattributes` checks out LF while `core.autocrlf` checkouts hold CRLF, so CRLF always normalizes to LF.
export const hashSkillFile = (file: string) => {
  const text = fs.readFileSync(file, "utf-8");

  if (file.endsWith(".md")) {
    return sha256(canonicalMarkdown(text));
  }

  if (file.endsWith(".json")) {
    return sha256(jsonForm(text));
  }

  return sha256(text.replaceAll("\r\n", "\n"));
};

const forward = (value: string) => value.split(path.sep).join("/");

const collect = (
  skillDir: string,
  sub: string,
  pattern: RegExp,
  into: Map<string, fs.Stats>
) => {
  const root = path.join(skillDir, sub);

  if (!fs.existsSync(root)) {
    return;
  }

  for (const entry of fs.readdirSync(root, { recursive: true })) {
    const relative = `${sub}/${forward(String(entry))}`;

    if (!pattern.test(relative)) {
      continue;
    }

    const stats = fs.statSync(path.join(skillDir, relative));

    if (stats.isFile()) {
      into.set(relative, stats);
    }
  }
};

// One walker for the hashed file set, so hashing and fingerprinting never disagree on inclusion.
const skillFiles = (skillDir: string) => {
  const entries = new Map<string, fs.Stats>();

  for (const file of ["SKILL.md", "scripts/package.json"]) {
    const absolute = path.join(skillDir, file);

    if (fs.existsSync(absolute)) {
      entries.set(file, fs.statSync(absolute));
    }
  }

  collect(skillDir, "scripts", SCRIPT_EXTENSION, entries);
  collect(skillDir, "references", REFERENCE_EXTENSION, entries);

  return new Map([...entries].toSorted(([a], [b]) => (a < b ? -1 : 1)));
};

/** Hashes SKILL.md, scripts (.ts plus the package manifest), and references (.md/.json), sorted by path. */
export const generateSkillHashes = (skillDir: string) =>
  Object.fromEntries(
    [...skillFiles(skillDir).keys()].map((relative) => [
      relative,
      hashSkillFile(path.join(skillDir, relative)),
    ])
  );

/** Stat-only identity of the hashed file set: changes when a file is added, removed, resized, or rewritten. */
// `ctimeMs` catches a same-size rewrite whose `mtimeMs` is coarse or restored.
export const skillFingerprint = (skillDir: string) =>
  sha256(
    [
      skillDir,
      ...[...skillFiles(skillDir)].map(
        ([relative, stats]) =>
          `${relative}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`
      ),
    ].join("\n")
  );

// `fault` comes only from a caller that caught a throwing check; `checkIntegrity` never returns it.
type IntegrityResult =
  | { status: "ok" }
  | { status: "missing-manifest"; warning: string }
  | { status: "drift"; violations: string[] }
  | { status: "fault"; error: string };

/** Compares the manifest with a fresh hash of the skill; run before any dispatch. */
export const checkIntegrity = (skillDir: string) => {
  const manifestPath = path.join(skillDir, MANIFEST_NAME);

  if (!fs.existsSync(manifestPath)) {
    return {
      status: "missing-manifest",
      warning: `Skill integrity manifest '${MANIFEST_NAME}' not found in ${skillDir}; integrity verification is disabled.`,
    };
  }

  let manifest: unknown;

  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch {
    return { status: "drift", violations: [MANIFEST_NAME] };
  }

  if (
    typeof manifest !== "object" ||
    manifest === null ||
    Array.isArray(manifest)
  ) {
    return { status: "drift", violations: [MANIFEST_NAME] };
  }

  // `$`-prefixed keys carry build metadata (`$version`), not file hashes.
  const recorded = Object.fromEntries(
    Object.entries(manifest).filter(([key]) => !key.startsWith("$"))
  );

  const actual = generateSkillHashes(skillDir);

  const violations = [
    ...new Set([...Object.keys(recorded), ...Object.keys(actual)]),
  ]
    .filter((key) => recorded[key] !== actual[key])
    .toSorted();

  return violations.length ? { status: "drift", violations } : { status: "ok" };
};

/** The dispatch version recorded in the manifest (`$version`), or undefined when absent or unreadable. */
export const readVersion = (skillDir: string) => {
  let version: unknown;

  try {
    const manifest: unknown = JSON.parse(
      fs.readFileSync(path.join(skillDir, MANIFEST_NAME), "utf-8")
    );

    version = isObjectValue(manifest) ? manifest["$version"] : undefined;
  } catch {
    version = undefined;
  }

  return typeof version === "string" ? version : undefined;
};

/** One-line INTEGRITY_VIOLATION or INTEGRITY_FAULT diagnostic, or null when clean or unmanifested. */
export const integrityDiagnostic = (result: IntegrityResult) => {
  switch (result.status) {
    case "drift": {
      return `INTEGRITY_VIOLATION: skill integrity check failed for ${result.violations.join(", ")}; reinstall the skills, or for intended edits in the Dispatch repository run npm run hashes.`;
    }

    case "fault": {
      return `INTEGRITY_FAULT: skill integrity check failed: ${result.error}`;
    }

    case "ok":
    case "missing-manifest": {
      return null;
    }

    default: {
      throw new Error(
        `unhandled integrity status: ${String(result satisfies never)}`
      );
    }
  }
};
