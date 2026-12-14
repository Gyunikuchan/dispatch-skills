// Prepared-state snapshots: a fixture builds its real Git state once per test run, and each case gets a relocated copy.
// NOTE: a Windows Git spawn costs about 50 ms and the host saturates near 80 spawns/s, so rebuilding the same state per case set the e2e wall.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { sha256 } from "../../../skills/dispatch/scripts/lib/hash.ts";
import type { JsonValue } from "../../../skills/dispatch/scripts/lib/json.ts";
import { SESSION_DB } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { canonicalRepositoryRoot } from "../../../skills/dispatch/scripts/lib/session.ts";
import { getSqlite } from "../../../skills/dispatch/scripts/lib/sqlite.ts";
import {
  dictionaryOf,
  listOf,
  narrow,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { TEMP_ROOT_MARKER } from "../../helpers/isolated-temp.ts";
import { openRepo } from "./toolkit-repo.ts";
import type { ToolkitRepo } from "./toolkit-repo.ts";

interface Template {
  /** Directory that holds the built repository. */
  dir: string;
  /** The spellings of the root the build ran at, which the copied files still hold. */
  forms: string[];
  /** The string fields that the build returned beside `r`. */
  fields: Record<string, string>;
}

const templateGuard = withFields({
  dir: text,
  forms: listOf(text),
  fields: dictionaryOf(text),
});

/**
 * The spellings of `root` that files and session databases hold: JSON-escaped, native, forward-slash and the session
 * manifest's canonical form (lower case on Windows).
 */
const rootForms = (root: string) => [
  JSON.stringify(root).slice(1, -1),
  root,
  root.replaceAll("\\", "/"),
  canonicalRepositoryRoot(root),
];

const replaceBytes = (data: Buffer, from: Buffer, to: Buffer): Buffer => {
  const parts: Buffer[] = [];
  let start = 0;

  for (let at = data.indexOf(from); at !== -1; at = data.indexOf(from, start)) {
    parts.push(data.subarray(start, at), to);
    start = at + from.length;
  }

  return start === 0 ? data : Buffer.concat([...parts, data.subarray(start)]);
};

const textColumns = (
  db: InstanceType<ReturnType<typeof getSqlite>["DatabaseSync"]>
) =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .flatMap((row) => {
      const table = narrow(row["name"], text);

      return db
        .prepare(`PRAGMA table_info("${table}")`)
        .all()
        .filter((column) => column["type"] === "TEXT")
        .map((column) => [table, narrow(column["name"], text)] as const);
    });

/** Rewrites `pairs` in every text column of a session database (a byte edit would corrupt its length-prefixed records) and returns the cells that still name `stale`. */
const relocateDb = (
  file: string,
  pairs: readonly (readonly [string, string])[],
  stale: string
) => {
  const db = new (getSqlite().DatabaseSync)(file);

  try {
    db.exec("BEGIN");

    const columns = textColumns(db);

    for (const [table, column] of columns) {
      for (const [from, to] of pairs) {
        db.prepare(
          `UPDATE "${table}" SET "${column}" = replace("${column}", ?, ?) WHERE instr("${column}", ?) > 0`
        ).run(from, to, from);
      }
    }

    db.exec("COMMIT");

    return columns.flatMap(([table, column]) =>
      db
        .prepare(
          `SELECT 1 FROM "${table}" WHERE instr(lower("${column}"), ?) > 0 LIMIT 1`
        )
        .all(stale).length
        ? [`${table}.${column}`]
        : []
    );
  } finally {
    db.close();
  }
};

/** Rewrites a file in place: Git hides a worktree `.git` file on Windows, and creating over a hidden file fails. */
const rewrite = (file: string, data: Buffer) => {
  const fd = fs.openSync(file, "r+");

  try {
    fs.writeSync(fd, data);
    fs.ftruncateSync(fd, data.length);
  } finally {
    fs.closeSync(fd);
  }
};

/**
 * Copies a built repository from `dir` to a new root and rewrites every spelling in `forms` of the root it was built at:
 * worktree links, result files and session databases. Throws when a file or database cell still names the old root, so
 * a copy never acts on the template.
 */
export const restoreRepo = (dir: string, forms: readonly string[]) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "toolkit-git-"));

  fs.cpSync(dir, root, { recursive: true, verbatimSymlinks: true });

  const next = rootForms(root);

  // Equal spellings map to equal targets, so a Map drops the repeats.
  const pairs = [
    ...new Map(forms.map((form, i) => [form, next[i] ?? root])),
  ] as const;

  const bytes = pairs.map(
    ([a, b]) => [Buffer.from(a), Buffer.from(b)] as const
  );

  const stale = path.basename(forms[1] ?? "").toLowerCase();
  const leaks: string[] = [];

  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);

      if (entry.isDirectory()) {
        // NOTE: loose objects hold tracked content, never a root path.
        if (!(entry.name === "objects" && path.basename(current) === ".git")) {
          walk(file);
        }
      } else if (entry.name === SESSION_DB) {
        leaks.push(
          ...relocateDb(file, pairs, stale).map(
            (cell) => `${path.relative(root, file)}:${cell}`
          )
        );
      } else if (entry.isFile()) {
        const data = fs.readFileSync(file);

        let moved: Buffer = data;

        for (const [a, b] of bytes) {
          moved = replaceBytes(moved, a, b);
        }

        if (moved !== data) {
          rewrite(file, moved);
        }

        if (moved.toString("latin1").toLowerCase().includes(stale)) {
          leaks.push(path.relative(root, file));
        }
      }
    }
  };

  walk(root);

  if (leaks.length) {
    throw new Error(`snapshot copy still names ${stale}: ${leaks.join(", ")}`);
  }

  // A copy changes creation times and inodes, so refresh each index to the stat-clean state Git leaves after a build.
  const linked = path.join(root, ".git/worktrees");

  const trees = [
    root,
    ...(fs.existsSync(linked) ? fs.readdirSync(linked) : []).map((name) =>
      path.dirname(
        fs.readFileSync(path.join(linked, name, "gitdir"), "utf-8").trim()
      )
    ),
  ];

  for (const cwd of trees) {
    spawnSync("git", ["update-index", "-q", "--refresh"], {
      cwd,
      windowsHide: true,
    });
  }

  return {
    root,
    rebase: (value: string) => {
      let moved = value;

      for (const [a, b] of pairs) {
        moved = moved.replaceAll(a, b);
      }

      return moved;
    },
  };
};

// SECTION: run-level template store

/** The run's shared temp root holds one store for every test process; without it, templates stay per process. */
const storeDir = () => {
  const shared = process.env[TEMP_ROOT_MARKER];

  const dir = path.join(
    shared === undefined || shared === "" ? os.tmpdir() : shared,
    "repo-snapshots"
  );

  fs.mkdirSync(dir, { recursive: true });

  return dir;
};

/** The published template record, or none while it is absent or a Windows rename holds it. */
const readTemplate = (file: string): Template | undefined => {
  try {
    return readJson(file, templateGuard);
  } catch {
    return undefined;
  }
};

/** What a fixture build returns: its repository and string fields. */
interface Built {
  r: ToolkitRepo;
  [field: string]: ToolkitRepo | string;
}

/** Moves the built root into the store; a held Windows handle can refuse the rename, so a copy stands in. */
const move = (from: string, to: string) => {
  try {
    fs.renameSync(from, to);
  } catch {
    fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  }
};

/**
 * The template for `key`: one that a test process of this run already published, else this process's own build, which
 * it publishes for later processes. Processes that start together each build rather than wait on each other.
 */
const obtain = async (
  key: string,
  build: () => Promise<Built>
): Promise<Template> => {
  const store = storeDir();
  const file = path.join(store, `${key}.json`);
  const published = readTemplate(file);

  if (published) {
    return published;
  }

  const { r, ...rest } = await build();
  const forms = rootForms(r.root);
  const dir = path.join(store, `${key}-${process.pid}`);

  const fields = Object.fromEntries(
    Object.entries(rest).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  );

  move(r.root, dir);

  const template: Template = { dir, forms, fields };
  const staged = `${file}.${process.pid}`;

  // A rename publishes the record whole. Windows refuses it while another process reads or replaces the record, and that record is as valid as this one.
  fs.writeFileSync(staged, JSON.stringify(template));

  try {
    fs.renameSync(staged, file);
  } catch {
    fs.rmSync(staged, { force: true });
  }

  return template;
};

/**
 * Wraps a fixture `build` so the test run builds its state once per `name` and argument list, and each call gets a
 * relocated copy. `build` must not deliver, because a copy starts with no check evidence seeded. String fields beside
 * `r` move with the root; other fields are dropped, so a build returns only `r` and strings.
 */
export const snapshot = <
  A extends JsonValue[],
  T extends { r: ToolkitRepo } & {
    [K in keyof T]: K extends "r" ? ToolkitRepo : string;
  },
>(
  name: string,
  build: (...args: A) => Promise<T>
) => {
  const templates = new Map<string, Promise<Template>>();

  return async (...args: A): Promise<T> => {
    const key = `${name}-${sha256(JSON.stringify(args)).slice(0, 16)}`;
    let template = templates.get(key);

    if (template === undefined) {
      template = obtain(key, async () => await build(...args));
      templates.set(key, template);
    }

    const { dir, forms, fields } = await template;
    const { root, rebase } = restoreRepo(dir, forms);

    const moved = Object.fromEntries(
      Object.entries(fields).map(([field, value]) => [field, rebase(value)])
    );

    // SAFETY: T maps every key but `r` to a string, and the copy holds each string field of the build under its key.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return { ...(moved as T), r: await openRepo(root) };
  };
};
