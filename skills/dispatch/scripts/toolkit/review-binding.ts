import path from "node:path";

import { readManifest } from "../lib/session.ts";
import type { Manifest } from "../lib/session.ts";
import { INTEGRATION_REVIEW, reviewId } from "./domain/ids.ts";
import { integrationRecord, openingBases } from "./integration-state.ts";
import { latest } from "./records.ts";
import type { Fold } from "./records.ts";
import { canonical } from "./review-state.ts";
import type { Round } from "./review-state.ts";

export interface BoundReview {
  kind: "plan" | "design";
  /** The absolute path of the bound artifact. */
  artifact: string;
  review: string;
}

/** The plan and design that the latest bind names, plan first, each with its review ID. */
export const boundReviews = (fold: Fold, manifest: Manifest): BoundReview[] => {
  const bind = latest(fold, "bind")?.data;

  return (["plan", "design"] as const).flatMap((kind) => {
    const file = bind?.[kind];

    if (file === undefined) {
      return [];
    }

    const artifact = path.resolve(manifest.repositoryRoot, file);

    return [{ kind, artifact, review: reviewId(kind, artifact) }];
  });
};

/** Whether a round reviewed the bound artifacts rather than an earlier spec, artifact or base. */
type RoundPredicate = (
  round: Pick<Round, "spec" | "artifactPath" | "target">
) => boolean;

export const applicableReviewIds = (manifest: Manifest, fold: Fold) => {
  const selected = new Map<string, RoundPredicate>();
  const bind = latest(fold, "bind");

  if (!bind) {
    return selected;
  }

  const spec = canonical(path.resolve(manifest.repositoryRoot, bind.data.spec));

  for (const { artifact, review } of boundReviews(fold, manifest)) {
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
