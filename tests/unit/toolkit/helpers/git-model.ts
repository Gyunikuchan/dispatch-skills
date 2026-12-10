import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { CliDeps } from "../../../../skills/dispatch/scripts/toolkit/handler.ts";

const sha1 = (data: string | Buffer) =>
  crypto.createHash("sha1").update(data).digest("hex");

const output = (stdout: string, exit = 0) => ({
  exit,
  stdout,
  stderr: exit ? "fatal: unknown revision" : "",
});

// NOTE: memoryFs lowercases Windows keys, and the manifest root is read back through it.
const keyOf = (cwd: string) =>
  process.platform === "win32"
    ? path.resolve(cwd).toLowerCase()
    : path.resolve(cwd);

// Paths whose blob differs between two snapshots, sorted.
const changed = (
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>
) =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((name) => before.get(name) !== after.get(name))
    .toSorted();

// The revision operands of a command: its non-option arguments before `--`.
const operands = (args: readonly string[]) => {
  const end = args.indexOf("--");

  return (end === -1 ? args : args.slice(0, end)).filter(
    (arg) => !arg.startsWith("-")
  );
};

/**
 * A Git repository modelled on the memory FS: each registered checkout has a
 * HEAD, its working tree is the files under it, and commits are content-hashed
 * snapshots in one object store that every checkout shares. Status, diff and
 * rev-parse output is computed from that state, so a test edits the checkout
 * with `fs` as it would a real one. An unmodelled command throws.
 */
export const gitModel = (ignored: readonly string[] = []) => {
  const blobs = new Map<string, Buffer>();
  const trees = new Map<string, ReadonlyMap<string, string>>();
  // Each commit maps to its tree id.
  const commits = new Map<string, string>();
  const heads = new Map<string, string>();

  const isIgnored = (name: string) =>
    ignored.some((prefix) => name === prefix || name.startsWith(`${prefix}/`));

  // The working tree of `cwd`: every file except `.git`, ignored paths and nested checkouts.
  const workingFiles = (cwd: string) => {
    const files = new Map<string, Buffer>();

    const visit = (dir: string, prefix: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const name = `${prefix}${entry.name}`;
        const full = path.join(dir, entry.name);

        if (
          entry.name === ".git" ||
          isIgnored(name) ||
          heads.has(keyOf(full))
        ) {
          continue;
        }

        if (entry.isDirectory()) {
          visit(full, `${name}/`);
        } else {
          files.set(name, fs.readFileSync(full));
        }
      }
    };

    visit(cwd, "");

    return files;
  };

  const blobsOf = (files: ReadonlyMap<string, Buffer>) =>
    new Map(
      [...files].map(([name, bytes]) => {
        const id = sha1(bytes);
        blobs.set(id, bytes);

        return [name, id] as const;
      })
    );

  const writeTree = (files: ReadonlyMap<string, Buffer>) => {
    const entries = blobsOf(files);

    const id = sha1(
      [...entries]
        .toSorted(([left], [right]) => (left < right ? -1 : 1))
        .map(([name, blob]) => `${blob} ${name}`)
        .join("\n")
    );

    trees.set(id, entries);

    return id;
  };

  const headOf = (cwd: string) => heads.get(keyOf(cwd));

  const treeOf = (commit: string) =>
    trees.get(commits.get(commit) ?? "") ?? new Map<string, string>();

  // A ref names HEAD of the checkout or a stored commit; `^{commit}` and `^{tree}` peel it.
  const resolve = (cwd: string, ref: string) => {
    const [name = "", peel] = ref.split("^");
    const commit = name === "HEAD" ? headOf(cwd) : name;
    const tree = commits.get(commit ?? "");
    const peeled = peel === "{tree}" ? tree : commit;

    return tree === undefined ? tree : peeled;
  };

  // Working-tree state against HEAD; the index is modelled as equal to HEAD.
  const status = (cwd: string) => {
    const head = treeOf(headOf(cwd) ?? "");
    const working = blobsOf(workingFiles(cwd));

    return changed(head, working).map((name) => ({
      name,
      blob: head.get(name),
      state: (() => {
        if (!head.has(name)) {
          return "untracked";
        }

        return working.has(name) ? "modified" : "deleted";
      })(),
    }));
  };

  const porcelainV2 = (cwd: string) =>
    status(cwd)
      .map(({ name, blob, state }) => {
        if (state === "untracked") {
          return `? ${name}\0`;
        }

        const [xy, worktreeMode] =
          state === "modified" ? [".M", "100644"] : [".D", "000000"];

        return `1 ${xy} N... 100644 100644 ${worktreeMode} ${blob} ${blob} ${name}\0`;
      })
      .join("");

  const porcelainV1 = (cwd: string) =>
    status(cwd)
      .map(({ name, state }) => {
        const code = { untracked: "??", modified: " M", deleted: " D" }[state];

        return `${code} ${name}\n`;
      })
      .join("");

  const execute = (cwd: string, args: readonly string[]) => {
    const [command, ...rest] = args;

    if (command === "rev-parse") {
      const id = resolve(cwd, operands(rest).at(-1) ?? "");

      return id === undefined ? output("", 128) : output(`${id}\n`);
    }

    if (command === "status" && rest.includes("--porcelain=v2")) {
      return output(porcelainV2(cwd));
    }

    if (command === "status" && rest.includes("--porcelain")) {
      return output(porcelainV1(cwd));
    }

    if (command === "ls-files" && rest.includes("-v")) {
      const tracked = [...treeOf(headOf(cwd) ?? "").keys()].toSorted();

      return output(tracked.map((name) => `H ${name}\0`).join(""));
    }

    if (command === "diff" && rest.includes("--name-only")) {
      const [from = "", to = ""] = operands(rest);
      const before = resolve(cwd, from);
      const after = resolve(cwd, to);

      if (before === undefined || after === undefined) {
        return output("", 128);
      }

      const separator = rest.includes("-z") ? "\0" : "\n";

      return output(
        changed(treeOf(before), treeOf(after))
          .map((name) => `${name}${separator}`)
          .join("")
      );
    }

    throw new Error(`Unmodelled Git argv: ${JSON.stringify(args)}`);
  };

  // oxlint-disable-next-line eslint/require-await -- CliDeps requires a Promise return from synchronous logic.
  const run: CliDeps["run"] = async (argv, { cwd }) => {
    const args = argv.slice(1).filter((arg) => arg !== "--no-optional-locks");

    return execute(cwd, args);
  };

  return {
    run,
    /** Commits the working tree of `cwd` on top of its HEAD and moves HEAD; returns the commit id. */
    commit: (cwd: string) => {
      const parent = headOf(cwd) ?? "";
      const tree = writeTree(workingFiles(cwd));
      const id = sha1(`tree ${tree}\nparent ${parent}`);
      commits.set(id, tree);
      heads.set(keyOf(cwd), id);

      return id;
    },
    /** Checks `commit` out into a new checkout at `cwd`, as `git worktree add` does. */
    worktree: (cwd: string, commit: string) => {
      fs.mkdirSync(cwd, { recursive: true });

      for (const [name, blob] of treeOf(commit)) {
        const file = path.join(cwd, ...name.split("/"));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, blobs.get(blob) ?? Buffer.alloc(0));
      }

      heads.set(keyOf(cwd), commit);
    },
  };
};
