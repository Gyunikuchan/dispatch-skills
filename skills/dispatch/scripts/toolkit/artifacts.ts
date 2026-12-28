import path from "node:path";

import { canonicalMarkdown } from "../lib/canonical-markdown.ts";
import { sha256 } from "../lib/hash.ts";
import { readRepositoryFile } from "./contained-path.ts";
import { governedText } from "./domain/document-lint.ts";
import { isArtifactReviewKind } from "./domain/ids.ts";
import { parseSpec, splitSpecStatus } from "./domain/spec.ts";

export const ARTIFACT_KINDS = ["spec", "plan", "design"] as const;

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export const isArtifactKind = (value: string): value is ArtifactKind =>
  ARTIFACT_KINDS.some((kind) => kind === value);

const DOCUMENT_KINDS = [...ARTIFACT_KINDS, "context"] as const;

type DocumentKind = (typeof DOCUMENT_KINDS)[number];

const suffixOf = (kind: DocumentKind) => `.${kind}.md`;

export const DOCUMENT_SUFFIXES = DOCUMENT_KINDS.map(suffixOf);

export const artifactKind = (file: string) =>
  DOCUMENT_KINDS.find((kind) => file.endsWith(suffixOf(kind))) ?? null;

const contextMapOf = (artifact: string) =>
  artifact.replace(/\.md$/u, suffixOf("context"));

/** The session holds each map, wherever the artifact lies. */
export const sessionMapOf = (session: string, artifact: string) =>
  path.join(session, contextMapOf(path.basename(artifact)));

export const isSpecContextMap = (file: string) =>
  file.endsWith(contextMapOf(suffixOf("spec")));

export const defaultReviewKind = (target: string) => {
  const kind = artifactKind(target);

  return isArtifactReviewKind(kind) ? kind : "code";
};

/** The approval edit that follows a confirmation keeps the confirmed hash. */
const specWithoutStatus = (source: string) => {
  const parts = splitSpecStatus(source);

  return parts === null
    ? source
    : parts.before + parts.after.replace(/^\r?\n/u, "");
};

export const artifactHash = (kind: DocumentKind, source: string) => {
  // Only plans and designs carry review history.
  const text = kind === "spec" ? specWithoutStatus(source) : source;

  const governed = isArtifactReviewKind(kind) ? governedText(text) : text;

  return `sha256:${sha256(canonicalMarkdown(governed))}`;
};

interface SpecRead {
  hash: string;
  reqIds?: string[];
}

/** Null when unreadable; no `reqIds` when `parseSpec` refuses it. */
export const readSpec = (root: string, relative: string): SpecRead | null => {
  const source = readRepositoryFile(root, relative);

  if (source === null) {
    return null;
  }

  const hash = artifactHash("spec", source);
  const parsed = parseSpec(source);

  return parsed.ok ? { hash, reqIds: parsed.spec.reqIds } : { hash };
};
