import path from "node:path";

import { readManifest } from "../lib/session.ts";
import type { Manifest } from "../lib/session.ts";
import { canonical } from "./contained-path.ts";
import {
  ARTIFACT_REVIEW_KINDS,
  INTEGRATION_REVIEW,
  reviewId,
} from "./domain/ids.ts";
import type { ArtifactReviewKind } from "./domain/ids.ts";
import { integrationRecord, openingBases } from "./integration-state.ts";
import { binding } from "./records.ts";
import type { BoundPaths, Fold } from "./records.ts";
import type { Round } from "./review-state.ts";

export interface BoundReview {
  kind: ArtifactReviewKind;
  artifact: string;
  review: string;
}

/** The plan and design that a bind names, plan first, each with its review ID. */
export const boundReviews = (
  bound: BoundPaths | undefined,
  repositoryRoot: string
) =>
  ARTIFACT_REVIEW_KINDS.flatMap((kind): BoundReview[] => {
    const file = bound?.[kind];

    if (file === undefined) {
      return [];
    }

    const artifact = path.resolve(repositoryRoot, file);

    return [{ kind, artifact, review: reviewId(kind, artifact) }];
  });

/** Whether a round reviewed the bound artifacts rather than an earlier spec, artifact or base. */
type RoundPredicate = (
  round: Pick<Round, "spec" | "artifactPath" | "target">
) => boolean;

export const applicableReviewIds = (
  manifest: Pick<Manifest, "repositoryRoot">,
  fold: Fold
) => {
  const selected = new Map<string, RoundPredicate>();
  const bound = binding(fold);

  if (!bound) {
    return selected;
  }

  const spec = canonical(path.resolve(manifest.repositoryRoot, bound.spec));

  for (const { artifact, review } of boundReviews(
    bound,
    manifest.repositoryRoot
  )) {
    selected.set(
      review,
      (round) =>
        canonical(round.spec.path) === spec &&
        (round.artifactPath === undefined ||
          canonical(round.artifactPath) === canonical(artifact))
    );
  }

  if (integrationRecord(fold)) {
    // A review of an earlier base still applies after a sync moved the base.
    const bases = openingBases(fold);

    selected.set(
      INTEGRATION_REVIEW,
      (round) =>
        canonical(round.spec.path) === spec &&
        typeof round.target !== "string" &&
        bases.includes(round.target.base)
    );
  }

  return selected;
};

/** One review's round predicate under the bound artifacts; without a bind or an entry for the review every round applies. */
export const roundApplies = (
  session: string,
  fold: Fold,
  review: string
): RoundPredicate =>
  applicableReviewIds(readManifest(session), fold).get(review) ?? (() => true);
