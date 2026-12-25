import assert from "node:assert/strict";

import { defined } from "../../../helpers/guards.ts";

const cellsOf = (line: string) => line.slice(2, -2).split(" | ");

/** The rows of the first Markdown table after `heading`, each as its cells by column header. */
export const reportTable = (text: string, heading: string) => {
  const lines = defined(text.split(heading)[1], heading).split("\n");
  const start = lines.findIndex((line) => line.startsWith("|"));

  const end = lines.findIndex(
    (line, index) => index > start && !line.startsWith("|")
  );

  const [header, , ...rows] = lines
    .slice(start, end === -1 ? undefined : end)
    .map(cellsOf);

  const columns = defined(header, `table after ${heading}`);
  assert.equal(new Set(columns).size, columns.length, columns.join(" | "));

  return rows.map((cells) => {
    assert.equal(cells.length, columns.length, cells.join(" | "));

    return Object.fromEntries(
      columns.map((column, index) => [column, defined(cells[index])])
    );
  });
};

/** The one row of that table whose cells hold `match`. */
export const reportRow = (
  text: string,
  heading: string,
  match: Record<string, string>
) => {
  const rows = reportTable(text, heading).filter((row) =>
    Object.entries(match).every(([column, cell]) => row[column] === cell)
  );

  assert.equal(rows.length, 1, `${heading}: ${JSON.stringify(match)}`);

  return defined(rows[0]);
};

/** Asserts the `expected` cells of that one row. */
export const assertRow = (
  text: string,
  heading: string,
  match: Record<string, string>,
  expected: Record<string, string>
) => {
  assert.partialDeepStrictEqual(reportRow(text, heading, match), expected);
};
