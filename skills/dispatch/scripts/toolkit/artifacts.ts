import { canonicalMarkdown } from "../lib/canonical-markdown.ts";
import { sha256 } from "../lib/hash.ts";
import { readRepositoryFile } from "./contained-path.ts";
import { governedText } from "./domain/document-lint.ts";
import { isArtifactReviewKind } from "./domain/ids.ts";
import { parseSpec, splitSpecStatus } from "./domain/spec.ts";

/** The governed artifact kinds: the kinds a bind, an approval and `Hashes` name. */
export const ARTIFACT_KINDS = ["spec", "plan", "design"] as const;

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export const isArtifactKind = (value: string): value is ArtifactKind =>
  ARTIFACT_KINDS.some((kind) => kind === value);

/** A lintable document kind: a governed artifact or a `.context.md` map. */
type DocumentKind = ArtifactKind | "context";

export const artifactKind = (file: string) => {
  for (const kind of [...ARTIFACT_KINDS, "context"] as const) {
    if (file.endsWith(`.${kind}.md`)) {
      return kind;
    }
  }

  return null;
};

/** The name of an artifact's context map, in the directory that `artifact` names. */
export const contextMapOf = (artifact: string) =>
  artifact.replace(/\.md$/u, ".context.md");

export const defaultReviewKind = (target: string) => {
  const kind = artifactKind(target);

  return isArtifactReviewKind(kind) ? kind : "code";
};

/** A spec without its Status line, so the approval edit that follows a confirmation keeps the confirmed hash. */
const specWithoutStatus = (source: string) => {
  const parts = splitSpecStatus(source);

  return parts === null
    ? source
    : parts.before + parts.after.replace(/^\r?\n/u, "");
};

export const artifactHash = (kind: DocumentKind, source: string) => {
  // Only plans and designs carry review history; a context map is fully governed, and a spec is governed except its Status line.
  const text = kind === "spec" ? specWithoutStatus(source) : source;

  const governed =
    kind === "plan" || kind === "design" ? governedText(text) : text;

  return `sha256:${sha256(canonicalMarkdown(governed))}`;
};

interface SpecRead {
  hash: string;
  reqIds?: string[];
}

/** Reads a spec for its governed hash and REQ list: null when unreadable; no `reqIds` when `parseSpec` refuses it. */
export const readSpec = (root: string, relative: string): SpecRead | null => {
  const source = readRepositoryFile(root, relative);

  if (source === null) {
    return null;
  }

  const hash = artifactHash("spec", source);
  const parsed = parseSpec(source);

  return parsed.ok ? { hash, reqIds: parsed.spec.reqIds } : { hash };
};
