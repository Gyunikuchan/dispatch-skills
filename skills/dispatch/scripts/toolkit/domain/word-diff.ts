// The words that differ between removed rows and the added rows that replace them.

export interface RowPart {
  text: string;
  changed: boolean;
}

/** Below this share of the shorter side's visible characters, the line colours say enough. */
const MIN_SHARED_TENTHS = 3;

/** Larger comparisons cost too much time and memory for a page. */
const MAX_WORD_PAIRS = 1_000_000;

const WORD = /[\p{L}\p{N}\p{M}_]+|[^\p{L}\p{N}\p{M}_\s]/gu;

interface Word {
  row: number;
  start: number;
  end: number;
  text: string;
  /** Characters, not UTF-16 units. */
  size: number;
  matched: boolean;
}

const wordsOf = (rows: readonly string[], at: readonly number[]) =>
  at.flatMap((row) =>
    [...(rows[row] ?? "").slice(1).matchAll(WORD)].map(
      ({ 0: text, index }): Word => ({
        row,
        // One more for the cut-off row mark.
        start: index + 1,
        end: index + 1 + text.length,
        text,
        size: Array.from(text).length,
        matched: false,
      })
    )
  );

/** Marks both words as matched when they exist and read the same. */
const match = (a: Word | undefined, b: Word | undefined) => {
  if (a === undefined || b === undefined || a.text !== b.text) {
    return false;
  }

  a.matched = true;
  b.matched = true;

  return true;
};

/** Matches the words of the two lists, whose start and end already differ. */
const matchMiddle = (a: readonly Word[], b: readonly Word[]) => {
  const ids = new Map<string, number>();

  const idOf = ({ text }: Word) => {
    const id = ids.get(text) ?? ids.size;
    ids.set(text, id);

    return id;
  };

  const left = Int32Array.from(a, idOf);
  const right = Int32Array.from(b, idOf);
  const width = b.length + 1;
  // best[i * width + j] is the most characters that a[i..] and b[j..] can share.
  const best = new Int32Array((a.length + 1) * width);

  for (let i = a.length - 1; i >= 0; i -= 1) {
    const id = left[i];
    const size = a[i]?.size ?? 0;
    const row = i * width;
    // The neighbours to the right, kept out of the table for speed.
    let across = 0;
    let diagonal = 0;

    for (let j = b.length - 1; j >= 0; j -= 1) {
      const down = best[row + width + j] ?? 0;

      // Equal words weigh the same, so matching them here never loses to skipping one.
      across = id === right[j] ? diagonal + size : Math.max(down, across);
      diagonal = down;
      best[row + j] = across;
    }
  }

  let i = 0;
  let j = 0;

  while (i < a.length && j < b.length) {
    const at = i * width + j;

    if (match(a[i], b[j])) {
      i += 1;
      j += 1;
    } else if (best[at] === best[at + width]) {
      i += 1;
    } else {
      j += 1;
    }
  }
};

/** Matches the two lists in order with the most matched characters; false when that costs too much. */
const matchWords = (before: readonly Word[], after: readonly Word[]) => {
  let head = 0;

  while (match(before[head], after[head])) {
    head += 1;
  }

  let tail = 0;

  while (
    tail < before.length - head &&
    tail < after.length - head &&
    match(before.at(-1 - tail), after.at(-1 - tail))
  ) {
    tail += 1;
  }

  const a = before.slice(head, before.length - tail);
  const b = after.slice(head, after.length - tail);

  if (a.length * b.length > MAX_WORD_PAIRS) {
    return false;
  }

  matchMiddle(a, b);

  return true;
};

const characters = (words: readonly Word[]) =>
  words.reduce((sum, { size }) => sum + size, 0);

/** The words to mark in one group; none when the marks would not help. */
const changedWords = (before: readonly Word[], after: readonly Word[]) => {
  if (!matchWords(before, after)) {
    return [];
  }

  const shared = characters(before.filter((word) => word.matched));
  const shorter = Math.min(characters(before), characters(after));

  return shared === 0 || shared * 10 < shorter * MIN_SHARED_TENTHS
    ? []
    : [...before, ...after].filter((word) => !word.matched);
};

/** The row cut at the changed words; white space between two of them joins their mark. */
const partsOf = (row: string, changed: readonly Word[]): RowPart[] => {
  const spans: { start: number; end: number }[] = [];

  for (const { start, end } of changed) {
    const last = spans.at(-1);

    if (last && row.slice(last.end, start).trim() === "") {
      last.end = end;
    } else {
      spans.push({ start, end });
    }
  }

  const parts: RowPart[] = [];
  let done = 0;

  for (const { start, end } of spans) {
    parts.push(
      { text: row.slice(done, start), changed: false },
      { text: row.slice(start, end), changed: true }
    );
    done = end;
  }

  if (done < row.length || parts.length === 0) {
    parts.push({ text: row.slice(done), changed: false });
  }

  return parts;
};

/** The parts of each row, in row order; the texts of a row's parts join to the row. */
export const markedRows = (rows: readonly string[]): RowPart[][] => {
  const changed = new Map<number, Word[]>();
  let at = 0;

  // The "No newline at end of file" row neither joins nor splits a group.
  const take = (mark: string) => {
    const taken: number[] = [];

    for (; at < rows.length; at += 1) {
      if (rows[at]?.startsWith(mark) === true) {
        taken.push(at);
      } else if (rows[at]?.startsWith("\\") !== true) {
        break;
      }
    }

    return taken;
  };

  while (at < rows.length) {
    if (rows[at]?.startsWith("-") !== true) {
      at += 1;
      continue;
    }

    const removed = take("-");
    const added = take("+");

    if (added.length > 0) {
      for (const word of changedWords(
        wordsOf(rows, removed),
        wordsOf(rows, added)
      )) {
        const found = changed.get(word.row);

        if (found) {
          found.push(word);
        } else {
          changed.set(word.row, [word]);
        }
      }
    }
  }

  return rows.map((row, index) => partsOf(row, changed.get(index) ?? []));
};
