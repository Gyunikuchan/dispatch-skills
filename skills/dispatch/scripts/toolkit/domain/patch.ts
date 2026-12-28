export interface PatchHunk {
  header: string;
  body: string;
}

export interface DeliveredFile {
  path: string;
  action: "added" | "changed" | "deleted";
  kind: "text" | "binary" | "generated" | "withheld" | "empty";
  added: number | null;
  removed: number | null;
  /** Binary files only. */
  bytes?: number;
  /** Text files only. */
  hunks: PatchHunk[];
}

interface NumberedRow {
  mark: "+" | "-" | " ";
  old?: number;
  new?: number;
  text: string;
}

// NOTE: split after `\n` only: the `m` flag also breaks at `\r` and U+2028, which file content may hold.
const hunksOf = (section: string): PatchHunk[] => {
  const [head = "", ...bodies] = section.split(/(?<=\n)(?=@@ )/u);

  const header = head
    .split("\n")
    .filter((row) => /^(?:---|\+\+\+) /u.test(row))
    .join("\n");

  return bodies.map((body) => ({ header, body: body.replace(/\n$/u, "") }));
};

/** The hunks of each file of a patch, in patch order; a type change prints two sections under one title. */
export const patchFiles = (patch: string) => {
  const files: PatchHunk[][] = [];
  let previous = "";

  for (const section of patch.split(/(?<=\n)(?=diff --git )/u)) {
    const [title = ""] = section.split("\n", 1);

    if (title !== previous) {
      files.push([]);
      previous = title;
    }

    files.at(-1)?.push(...hunksOf(section));
  }

  return files;
};

/** The files of `git diff --numstat -z`, in patch order; null counts mark a binary file. */
export const numstatRows = (numstat: string) =>
  numstat
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const [added, removed, ...rest] = record.split("\t");

      return {
        path: rest.join("\t"),
        added: added === "-" ? null : Number(added),
        removed: removed === "-" ? null : Number(removed),
      };
    });

/** The k-th group of a patch belongs to the k-th row, so both must come from the same selection of files. */
export const withHunks = <T extends { path: string }>(
  rows: readonly T[],
  patch: string
) => {
  const groups = patchFiles(patch);

  if (groups.length !== rows.length) {
    throw new Error(
      `The patch holds ${groups.length} files and the list ${rows.length}`
    );
  }

  return rows.map((row, index) => ({ ...row, hunks: groups[index] ?? [] }));
};

export const numberedRows = ({ body }: PatchHunk): NumberedRow[] => {
  const [head = "", ...rows] = body.split("\n");

  const starts = /^@@ -(?<old>\d+)(?:,\d+)? \+(?<new>\d+)/u.exec(head)?.groups;

  let before = Number(starts?.["old"]);
  let after = Number(starts?.["new"]);

  return rows.map((row): NumberedRow => {
    // The "No newline at end of file" row is no line of either side.
    if (row.startsWith("\\")) {
      return { mark: " ", text: row };
    }

    const [first] = row;

    const numbered: NumberedRow = {
      mark: first === "+" || first === "-" ? first : " ",
      text: row.slice(1),
    };

    if (numbered.mark !== "+") {
      numbered.old = before;
      before += 1;
    }

    if (numbered.mark !== "-") {
      numbered.new = after;
      after += 1;
    }

    return numbered;
  });
};
