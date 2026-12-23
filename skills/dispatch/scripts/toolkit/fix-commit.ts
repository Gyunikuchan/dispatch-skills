import { sha256 } from "../lib/hash.ts";
import type { CleanupCounts } from "./cleanup-lanes.ts";
import { stableValue } from "./domain/stable-value.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { validateReviewFix } from "./records.ts";
import type { ReviewFix } from "./records.ts";

const HEADER = "fix(dispatch): ";
const SESSION = "Dispatch-Fix: ";
const REVIEW_FIX = "Dispatch-Review-Fix: ";
const FIX_DATA = "Dispatch-Review-Fix-Data: ";
const TEST_CLEANUP_DATA = "Dispatch-Test-Cleanup-Data: ";

const encode = (text: string) => Buffer.from(text).toString("base64url");

const decode = (data: string) =>
  Buffer.from(data, "base64url").toString("utf-8");

const digestOf = (value: ReviewFix) => `sha256:${sha256(stableValue(value))}`;

/** The header text of `why`: whitespace collapses and the text clips to 85 characters. */
const headerReason = (why: string) =>
  why
    .replaceAll(/\s+/gu, " ")
    .slice(0, 85)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd();

// NOTE: commitlint config-conventional caps body and footer lines at 100 characters, so the data trailer repeats in ordered chunks.
const dataTrailers = (prefix: string, text: string) =>
  (
    encode(text).match(new RegExp(`.{1,${100 - prefix.length}}`, "gu")) ?? []
  ).map((chunk) => prefix + chunk);

/** The message of a `fix(dispatch)` commit, one entry per paragraph. */
export const formatFixCommit = ({
  session,
  why,
  cleanup,
  reviewFix,
}: {
  session: string;
  why: string;
  cleanup?: CleanupCounts;
  reviewFix?: ReviewFix | undefined;
}) => [
  `${HEADER}${headerReason(why)}`,
  `${SESSION}${session}`,
  ...(cleanup
    ? [dataTrailers(TEST_CLEANUP_DATA, stableValue(cleanup)).join("\n")]
    : []),
  ...(reviewFix
    ? [
        [
          `${REVIEW_FIX}${digestOf(reviewFix)}`,
          ...dataTrailers(FIX_DATA, stableValue(reviewFix)),
        ].join("\n"),
      ]
    : []),
];

const parseReviewFix = (
  digests: readonly string[],
  chunks: readonly string[]
) => {
  if (digests.length !== 1 || chunks.length === 0) {
    throw new ToolError(
      1,
      "invalid-review-fix",
      "Expected one correction digest and its metadata trailers"
    );
  }

  try {
    const parsed = validateReviewFix(JSON.parse(decode(chunks.join(""))));

    if (present(digests[0], "the correction digest") !== digestOf(parsed)) {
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

interface FixCommit {
  session: string;
  /** The header text: the reason, clipped. */
  reason: string;
  /** The canonical JSON of a test cleanup's counts; empty when its trailer is malformed. */
  cleanup?: string;
  reviewFix?: ReviewFix;
}

/** The parts of a commit message that `formatFixCommit` wrote, with LF or CRLF line ends; undefined for any other message. */
export const parseFixCommit = (message: string): FixCommit | undefined => {
  const lines = message.split(/\r?\n/u);

  const values = (prefix: string) =>
    lines
      .filter((line) => line.startsWith(prefix))
      .map((line) => line.slice(prefix.length));

  const [header = ""] = lines;
  const [session] = values(SESSION);

  if (!header.startsWith(HEADER) || session === undefined) {
    return undefined;
  }

  const cleanup = values(TEST_CLEANUP_DATA);
  const digests = values(REVIEW_FIX);
  const chunks = values(FIX_DATA);
  const counts = decode(cleanup.join(""));

  return {
    session,
    reason: header.slice(HEADER.length),
    ...(cleanup.length > 0 && {
      cleanup: encode(counts) === cleanup.join("") ? counts : "",
    }),
    ...((digests.length > 0 || chunks.length > 0) && {
      reviewFix: parseReviewFix(digests, chunks),
    }),
  };
};

/** Whether `commit` is this session's fix for `why`. */
export const isFixFor = (
  commit: FixCommit | undefined,
  session: string,
  why: string
): commit is FixCommit =>
  commit?.session === session && commit.reason === headerReason(why);
