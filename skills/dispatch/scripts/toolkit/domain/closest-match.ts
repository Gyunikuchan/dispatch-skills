// An edit is an inserted, removed or replaced character, or a swap of two neighbours.
const isWithin = (left: string, right: string, edits: number): boolean => {
  if (left === "" || right === "") {
    return left.length + right.length <= edits;
  }

  if (left.startsWith(right.charAt(0))) {
    return isWithin(left.slice(1), right.slice(1), edits);
  }

  return (
    edits > 0 &&
    (isWithin(left.slice(1), right, edits - 1) ||
      isWithin(left, right.slice(1), edits - 1) ||
      isWithin(left.slice(1), right.slice(1), edits - 1) ||
      (left.startsWith(right.charAt(1) + right.charAt(0)) &&
        isWithin(left.slice(2), right.slice(2), edits - 1)))
  );
};

/** The one valid name closest to `given`, ignoring case; undefined when none is close enough or two are equally close. A given name of up to 5 characters allows one edit, a longer one two, so that a suggestion is seldom wrong. */
export const closestName = (
  given: string,
  valid: readonly string[]
): string | undefined => {
  const typed = given.toLowerCase();

  const nearest = (given.length > 5 ? [0, 1, 2] : [0, 1])
    .map((edits) =>
      valid.filter((name) => isWithin(typed, name.toLowerCase(), edits))
    )
    .find((names) => names.length > 0);

  return nearest?.length === 1 ? nearest[0] : undefined;
};
