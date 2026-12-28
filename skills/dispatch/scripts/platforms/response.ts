import type { FailureClass } from "../lib/failure-class.ts";
import { validSessionId } from "../lib/session-id.ts";
import type {
  AttemptIds,
  Fault,
  LaunchRequest,
  ProcessResult,
  RunOutcome,
  StdoutReport,
} from "./types.ts";

/** The session that a launch's report names; null for none and for an id that is unsafe on argv. */
export const reportedSession = (report: StdoutReport, ids: AttemptIds) =>
  validSessionId(report.session(ids));

export const classifyFailure = (text: string): FailureClass | null => {
  if (!text) {
    return null;
  }

  // A missing or lapsed plan needs user action, so it is auth and takes precedence over quota wording.
  if (
    /(?<rg1>no (?<rg2>active )?subscription|subscription (?<rg3>is )?(?<rg4>required|expired|inactive|not found)|payment required|\b402\b)/iu.test(
      text
    )
  ) {
    return "auth";
  }

  if (
    /\b(?<rg1>usage limit|rate limit|rate_limit|quota|credit balance|insufficient[_ ]quota|too many requests|\b429\b)/iu.test(
      text
    )
  ) {
    return "quota";
  }

  if (
    /(?<rg1>context (?<rg2>window|length)|prompt is too long|maximum context|token limit|context_length_exceeded|too many tokens)/iu.test(
      text
    )
  ) {
    return "context-overflow";
  }

  if (
    /(?<rg1>unauthorized|not authenticated|authentication failed|no authentication|invalid api key|please (?<rg2>log|sign) in|access denied by policy|policy settings may be preventing access|\b401\b|\b403\b)/iu.test(
      text
    )
  ) {
    return "auth";
  }

  if (/no models loaded|model (?<rg1>is )?not loaded/iu.test(text)) {
    return "model-not-loaded";
  }

  if (
    /(?<rg1>command not found|is not recognized|ENOENT|no such file or directory)/iu.test(
      text
    )
  ) {
    return "not-found";
  }

  if (/(?<rg1>timed out|timeout|ETIMEDOUT)/iu.test(text)) {
    return "timeout";
  }

  return null;
};

const SANDBOX_FAILURES = [
  "unknown",
  "unrecognized",
  "unsupported",
  "invalid",
  "ignored",
  "unavailable",
  "not available",
  "not supported",
  "disabled",
  "cannot",
  "can't",
  "requires",
];

/** Whether `text` says that the sandbox failed: one of `reasons` near the word sandbox or near one of the CLI's `flags`. */
export const isSandboxUnsupported = (
  text: string,
  flags: readonly string[],
  reasons: readonly string[] = SANDBOX_FAILURES
) => {
  const flag = String.raw`--(?:${flags.join("|")})|\bsandbox(?:ing)?\b`;
  const reason = reasons.join("|");

  return new RegExp(
    `(?:(?:${flag}).{0,80}(?:${reason})|(?:${reason}).{0,80}(?:${flag}))`,
    "iu"
  ).test(text);
};

export const failOutcome = (cls: FailureClass, detail: string) =>
  ({
    status: "fail",
    cls,
    detail,
  }) satisfies Extract<RunOutcome, { status: "fail" }>;

const faultOf = (
  report: StdoutReport,
  out: ProcessResult,
  req: LaunchRequest
): Fault => {
  const cls = classifyFailure(report.diagnostics(out));

  return cls === null
    ? (report.unnamed?.(out, req) ?? { cls: "empty-output" })
    : { cls };
};

/** The one rule for every platform of what counts as success, for a launch that ended by itself. */
export const launchOutcome = (
  id: string,
  report: StdoutReport,
  out: ProcessResult,
  req: LaunchRequest
): RunOutcome => {
  const early = report.fault?.(out, req) ?? null;

  if (early === null && out.exit === 0 && report.answer !== "") {
    return { status: "ok", text: report.answer };
  }

  const { cause, ...fault } = early ?? faultOf(report, out, req);
  const shown = report.shown?.(out) ?? out.stderrTail;
  const detail = `${id} exit ${String(out.exit)}: ${shown.trim().slice(0, 300)}`;

  return {
    status: "fail",
    ...fault,
    detail: cause === undefined ? detail : `${cause}; ${detail}`,
  };
};
