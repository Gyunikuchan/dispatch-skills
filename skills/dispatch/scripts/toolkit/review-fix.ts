import { sha256 } from "../lib/hash.ts";
import { stableValue } from "./domain/stable-value.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { validateReviewFix } from "./records.ts";
import type { ReviewFix } from "./records.ts";

const reviewFixIdentity = (value: ReviewFix) => {
  const canonical = stableValue(value);

  return {
    digest: `sha256:${sha256(canonical)}`,
    data: Buffer.from(canonical).toString("base64url"),
  };
};

// SECTION: Commit trailers
const REVIEW_FIX = "Dispatch-Review-Fix: ";
const FIX_DATA = "Dispatch-Review-Fix-Data: ";
export const TEST_CLEANUP_DATA = "Dispatch-Test-Cleanup-Data: ";

/** The trailer that marks a fix commit of the session. */
export const fixTrailer = (safeSessionId: string) =>
  `Dispatch-Fix: ${safeSessionId}`;

// NOTE: commitlint config-conventional caps body and footer lines at 100 characters, so the data trailer repeats in ordered chunks.
export const dataTrailers = (prefix: string, data: string) =>
  (data.match(new RegExp(`.{1,${100 - prefix.length}}`, "gu")) ?? []).map(
    (chunk) => prefix + chunk
  );

export const reviewFixTrailers = (value: ReviewFix) => {
  const { digest, data } = reviewFixIdentity(value);

  return [`${REVIEW_FIX}${digest}`, ...dataTrailers(FIX_DATA, data)].join("\n");
};

export const reviewFixFromCommit = (message: string) => {
  const digests = message
    .split(/\r?\n/u)
    .filter((line) => line.startsWith(REVIEW_FIX));

  const values = message
    .split(/\r?\n/u)
    .filter((line) => line.startsWith(FIX_DATA));

  if (!digests.length && !values.length) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the absent-trailer and parsed branches.
    return undefined;
  }

  if (digests.length !== 1 || !values.length) {
    throw new ToolError(
      1,
      "invalid-review-fix",
      "Expected one correction digest and its metadata trailers"
    );
  }

  const digest = present(digests[0], "the correction digest").slice(
    REVIEW_FIX.length
  );

  const encoded = values.map((line) => line.slice(FIX_DATA.length)).join("");

  try {
    const parsed = validateReviewFix(
      JSON.parse(Buffer.from(encoded, "base64url").toString("utf-8"))
    );

    if (digest !== reviewFixIdentity(parsed).digest) {
      throw new Error("Correction digest mismatch");
    }

    return parsed;
  } catch {
    throw new ToolError(
      1,
      "invalid-review-fix",
      "Correction metadata is malformed or differs from its digest"
    );
  }
};
