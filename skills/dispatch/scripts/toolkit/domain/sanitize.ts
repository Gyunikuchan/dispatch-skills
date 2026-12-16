// Delegate text sanitization before relay or render,
// plus comment-marker neutralisation so delegate text can never open hidden Markdown/HTML regions.

const TOOL_CALL_LINE =
  /^\s*(?:<\/?(?:invoke|parameter|function_calls|tool_use)\b|(?:invoke|parameter|function_calls|tool_use)\s*\(|[A-Z][A-Za-z]*\(.*\)\s*$|\$\s|>\s*\$)/u;

const TOOL_MARKUP = /<\/?(?:invoke|parameter|function_calls|tool_use)\b.*$/u;

// ANSI CSI/OSC sequences and C0/C1 controls other than tab and newline.
// Matching control characters is the purpose, so the pattern is assembled from their escape spellings.
const ESC = String.raw`\u001b`;
const BEL = String.raw`\u0007`;
const CSI = String.raw`${ESC}\[[0-?]*[ -/]*[@-~]`;
const OSC = String.raw`${ESC}\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\)`;
const OTHER_CONTROLS = String.raw`[\u0000-\u0008\u000b-\u001f\u007f-\u009f]`;
const CONTROL = new RegExp(`${CSI}|${OSC}|${OTHER_CONTROLS}`, "gu");

/** Drops ANSI CSI/OSC sequences and C0/C1 controls other than tab and newline. */
export const stripControls = (text: string) => text.replaceAll(CONTROL, "");

/** Replaces HTML comment delimiters with inert entities so rendered Markdown never hides text. */
export const neutralizeComments = (text: string) =>
  text.replaceAll("<!--", "&lt;!--").replaceAll(/--!?>/gu, "--&gt;");

/** One rendered Markdown line: newlines become spaces and comment markers are neutralised. */
export const line = (value: unknown) =>
  neutralizeComments(
    // oxlint-disable-next-line typescript/no-base-to-string -- renderer input is a scalar string or nullish; String renders its scalar text.
    String(value ?? "")
      .replaceAll(/\r\n?/gu, "\n")
      .replaceAll("\n", " ")
      .trim()
  );

/** One Markdown table cell: a `line` that also escapes backslashes and pipes. */
export const cell = (value: unknown) =>
  neutralizeComments(
    // oxlint-disable-next-line typescript/no-base-to-string -- renderer input is a scalar string or nullish; String renders its scalar text.
    String(value ?? "")
      .replaceAll(/\r\n?/gu, "\n")
      .replaceAll("\n", " ")
      .replaceAll("\\", String.raw`\\`)
      .replaceAll("|", String.raw`\|`)
      .trim()
  );

/**
 * One-line relay text: drops fenced blocks, tool-call lines, embedded tool markup, and control sequences;
 * keeps code-span contents without delimiters; neutralises comment markers.
 */
export const sanitizeText = (text: string) => {
  const kept: string[] = [];
  let fence: string | null = null;

  for (const row of stripControls(text)
    .replaceAll(/\r\n?/gu, "\n")
    .split("\n")) {
    const marker = /^\s*(?<cap1>`{3,}|~{3,})/u.exec(row)?.[1];

    if (marker !== undefined) {
      // A fence closes only on a bare line of the same character with at least the opener's length (CommonMark).
      if (fence === null) {
        fence = marker;
      } else if (
        marker.startsWith(fence.charAt(0)) &&
        marker.length >= fence.length &&
        /^\s*(?<cap1>`+|~+)\s*$/u.test(row)
      ) {
        fence = null;
      }

      continue;
    }

    if (fence !== null || TOOL_CALL_LINE.test(row)) {
      continue;
    }

    kept.push(row.replace(TOOL_MARKUP, ""));
  }

  const collapsed = kept
    .join(" ")
    .replaceAll("`", "")
    .replaceAll("→", "->")
    .replaceAll(/\s+/gu, " ")
    .trim();

  return neutralizeComments(collapsed);
};

const pluralSuffix = (word: string) =>
  /(?:s|sh|ch|x)$/u.test(word) ? "es" : "s";

export const plural = (n: number, word: string) =>
  `${n} ${word}${n === 1 ? "" : pluralSuffix(word)}`;
