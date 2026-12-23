import path from "node:path";

import { reviewId } from "./domain/ids.ts";
import type { BoundPaths } from "./records.ts";

/** The document reviews of a binding, plan first: the absolute artifact path and the ID of its review. */
export const boundReviews = (
  bound: BoundPaths | undefined,
  repositoryRoot: string
) =>
  (["plan", "design"] as const).flatMap((kind) => {
    const relative = bound?.[kind];

    if (relative === undefined) {
      return [];
    }

    const artifact = path.resolve(repositoryRoot, relative);

    return [{ kind, artifact, review: reviewId(kind, artifact) }];
  });
