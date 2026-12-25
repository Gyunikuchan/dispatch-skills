// Lists the delivered diff file by file, without reading a file whose content the walkthrough must not show.
import path from "node:path";

import { findSensitiveMatch } from "../platforms/sensitive-paths.ts";
import { patchFiles } from "./domain/patch.ts";
import type { PatchHunk } from "./domain/patch.ts";
import { CONTENT_DIFF_FLAGS, gitRaw, readOnlyEnv } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { isDocPath, testTouchedPaths } from "./late-fix-paths.ts";
import type { LateFixScope } from "./late-fix-paths.ts";
import { present } from "./narrow.ts";
import { sessionScope } from "./session-scope.ts";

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

/** The entries of `git diff --name-status -z` without renames: a status, then its path. */
const parseNameStatus = (bytes: string) => {
  const parts = bytes.split("\0").filter(Boolean);
  const changes: { status: string; path: string }[] = [];

  for (let index = 0; index < parts.length; index += 2) {
    changes.push({
      status: present(parts[index], "a name-status token"),
      path: present(parts[index + 1], "a name-status path"),
    });
  }

  return changes;
};

const actionOf = (status: string | undefined): DeliveredFile["action"] => {
  if (status === "A") {
    return "added";
  }

  return status === "D" ? "deleted" : "changed";
};

interface DiffRange {
  /** The main repository: a checkout lies inside the session, so it would match no session path. */
  root: string;
  session: string;
  /** Where Git runs. */
  cwd: string;
  from: string;
  to: string;
  generated: readonly string[];
  /** Absent: every path of the range. */
  paths?: readonly string[];
}

// The content comes from commits, where a link holds only its target's name, so no name resolves on disk.
const NAMES_ONLY = { realpath: () => null, readdir: () => [] };

// NOTE: Windows takes about 32,000 characters per command line, and one call names a path up to twice.
const PATHSPEC_CHARS = 8000;

const literal = (name: string) => `:(literal)${name}`;

const inBatches = (paths: readonly string[]) => {
  const batches: string[][] = [];
  let room = 0;

  for (const name of paths) {
    const size = literal(name).length;

    if (size > room) {
      batches.push([]);
      room = PATHSPEC_CHARS;
    }

    batches.at(-1)?.push(name);
    room -= size;
  }

  return batches;
};

/** The files of the range that `pathspecs` select. */
const diffFiles = async (
  deps: GitDeps,
  { root, session, cwd, from, to, generated }: DiffRange,
  pathspecs: readonly string[],
  statuses: ReadonlyMap<string, string>
): Promise<DeliveredFile[]> => {
  const read = async (args: string[]) =>
    await gitRaw(deps, cwd, args, readOnlyEnv());

  const diff = async (format: string[], excluded: readonly string[]) =>
    await read([
      "diff",
      ...format,
      ...CONTENT_DIFF_FLAGS,
      from,
      to,
      "--",
      ...pathspecs,
      ...excluded.map((name) => `:(exclude,literal)${name}`),
    ]);

  const listed = await diff(["--numstat", "-z"], []);

  const rows = listed
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const [added = "", removed = "", ...rest] = record.split("\t");

      return { added, removed, path: rest.join("\t") };
    });

  const scope = sessionScope(root, session);
  const names = rows.map((row) => row.path);

  const flagged = new Set(
    names.filter(
      (name) =>
        findSensitiveMatch(path.resolve(root, name), NAMES_ONLY) !== null
    )
  );

  const skipped = new Set(generated);

  const excluded = names.filter(
    (name) => skipped.has(name) || flagged.has(name) || scope.inSessions(name)
  );

  // NOTE: a literal pathspec also leaves out what lies below the path, as after a file became a folder.
  const leftOut = (name: string) =>
    excluded.some((entry) => name === entry || name.startsWith(`${entry}/`));

  // The k-th patch group belongs to the k-th row that the patch call did not leave out.
  const groups = patchFiles(await diff(["--submodule=short"], excluded));
  const patched = rows.filter((row) => !leftOut(row.path));
  const files: DeliveredFile[] = [];

  for (const row of rows) {
    const hunks = groups[patched.indexOf(row)] ?? [];
    const binary = row.added === "-";
    let kind: DeliveredFile["kind"];

    if (
      flagged.has(row.path) ||
      scope.inSessions(row.path) ||
      (leftOut(row.path) && !skipped.has(row.path))
    ) {
      kind = "withheld";
    } else if (skipped.has(row.path)) {
      kind = "generated";
    } else if (binary) {
      kind = "binary";
    } else {
      kind = hunks.length > 0 ? "text" : "empty";
    }

    const action = actionOf(statuses.get(row.path));

    const file: DeliveredFile = {
      path: row.path,
      action,
      kind,
      added: binary ? null : Number(row.added),
      removed: binary ? null : Number(row.removed),
      hunks: kind === "text" ? hunks : [],
    };

    if (kind === "binary") {
      const side = action === "deleted" ? from : to;

      file.bytes = Number(
        // oxlint-disable-next-line eslint/no-await-in-loop -- one Git read per binary file.
        await read(["cat-file", "-s", `${side}:${row.path}`])
      );
    }

    files.push(file);
  }

  return files;
};

export const deliveredDiff = async (
  deps: GitDeps,
  range: DiffRange
): Promise<DeliveredFile[]> => {
  const { cwd, from, to, paths } = range;

  const listed = await gitRaw(
    deps,
    cwd,
    ["diff", "--name-status", "--no-renames", "-z", from, to],
    readOnlyEnv()
  );

  const statuses = new Map(
    parseNameStatus(listed).map((change) => [change.path, change.status])
  );

  if (paths === undefined) {
    return await diffFiles(deps, range, ["."], statuses);
  }

  const wanted = new Set(paths);
  const changed = [...statuses.keys()].filter((name) => wanted.has(name));
  const files: DeliveredFile[] = [];

  for (const batch of inBatches(changed)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one batch at a time bounds the diff text in memory.
    const found = await diffFiles(deps, range, batch.map(literal), statuses);

    // NOTE: a literal pathspec also selects what lies below the path, as after a file became a folder.
    files.push(...found.filter((file) => batch.includes(file.path)));
  }

  return files;
};

type FileGroup = "cited" | "source" | "docs" | "tests" | "generated";

const GROUPS: readonly FileGroup[] = [
  "cited",
  "source",
  "docs",
  "tests",
  "generated",
];

/** Each file in one group, the cited ones in citation order; an empty group is left out. */
export const readingOrder = (
  files: readonly DeliveredFile[],
  cited: readonly string[],
  scope: LateFixScope
): { group: FileGroup; files: DeliveredFile[] }[] => {
  const tests = new Set(
    testTouchedPaths(
      files.map((file) => file.path),
      scope
    )
  );

  const groupOf = (file: DeliveredFile): FileGroup => {
    if (cited.includes(file.path)) {
      return "cited";
    }

    if (file.kind === "generated") {
      return "generated";
    }

    if (tests.has(file.path)) {
      return "tests";
    }

    return isDocPath(file.path) ? "docs" : "source";
  };

  return GROUPS.flatMap((group) => {
    const members = files.filter((file) => groupOf(file) === group);

    if (group === "cited") {
      members.sort(
        (left, right) => cited.indexOf(left.path) - cited.indexOf(right.path)
      );
    }

    return members.length > 0 ? [{ group, files: members }] : [];
  });
};
