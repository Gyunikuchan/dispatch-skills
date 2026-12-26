import { sha256 } from "../../lib/hash.ts";
import { sanitizeText } from "./sanitize.ts";

export const BLOCKED_MARKER = "BLOCKED:";

export const isBlockedReply = (text: string) => text.startsWith(BLOCKED_MARKER);

export const parseBlockedReply = (text: string) => {
  const trimmed = text.trim();
  const isBlocked = isBlockedReply(trimmed);

  return {
    isBlocked,
    raw: isBlocked ? trimmed.slice(BLOCKED_MARKER.length).trim() : trimmed,
  };
};

export const failureReasonDisplay = (raw: string) =>
  sanitizeText(raw).slice(0, 200) || "(reason removed by sanitizer)";

export const failureReasonEvidence = (raw: string) => ({
  reason: failureReasonDisplay(raw),
  reasonHash: sha256(raw),
});

export const blockedText = (reason: string) => `blocked: ${reason}`;

export const blockedRejection = (raw: string) => {
  const blocked = failureReasonEvidence(raw);

  return {
    ok: false as const,
    cls: "blocked" as const,
    reason: blockedText(blocked.reason),
    blocked,
  };
};
