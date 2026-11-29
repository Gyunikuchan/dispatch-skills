import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { canonicalMarkdown } from "../lib/canonical-markdown.ts";
import { governedDesignText } from "./domain/design.ts";
import { governedPlanText } from "./domain/plan.ts";
import { governedSpecText, parseSpec } from "./domain/spec.ts";

export type ArtifactKind = "spec" | "plan" | "design";

export const artifactKind = (file: string) => {
  for (const kind of ["spec", "plan", "design"] as const) {
    if (file.endsWith(`.${kind}.md`)) {
      return kind;
    }
  }

  return null;
};

export const artifactHash = (kind: ArtifactKind, source: string) => {
  const governed = {
    spec: governedSpecText,
    plan: governedPlanText,
    design: governedDesignText,
  }[kind](source);

  return `sha256:${crypto
    .createHash("sha256")
    .update(canonicalMarkdown(governed))
    .digest("hex")}`;
};

/** The real path of a regular file inside the real repository root; undefined for a missing, unreadable or escaping path. */
export const repositoryFile = (root: string, relative: string) => {
  let file: string | undefined;

  try {
    const realRoot = fs.realpathSync(root);
    const target = fs.realpathSync(path.resolve(root, relative));
    const remainder = path.relative(realRoot, target);

    if (
      remainder !== ".." &&
      !remainder.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(remainder) &&
      fs.statSync(target).isFile()
    ) {
      file = target;
    }
  } catch {
    /* A missing, escaping or unreadable path leaves `file` unset. */
  }

  return file;
};

export interface SpecRead {
  hash: string;
  reqIds?: string[];
}

/** Reads a spec for its governed hash and REQ list: null when unreadable; no `reqIds` when `parseSpec` refuses it. */
export const readSpec = (root: string, relative: string): SpecRead | null => {
  const file = repositoryFile(root, relative);

  if (file === undefined) {
    return null;
  }

  let source: string;

  try {
    source = fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }

  const hash = artifactHash("spec", source);
  const parsed = parseSpec(source);

  return "spec" in parsed ? { hash, reqIds: parsed.spec.reqIds } : { hash };
};

export const readArtifact = (root: string, relative: string) => {
  try {
    const file = path.resolve(root, relative);

    if (!fs.statSync(file).isFile()) {
      return null;
    }

    return fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }
};
