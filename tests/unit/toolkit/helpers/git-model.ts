import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { CliDeps } from "../../../../skills/dispatch/scripts/toolkit/handler.ts";
import { writeFiles } from "../../../helpers/files.ts";

// SECTION: object ids
// Blob and tree ids are Git's own (SHA-1 over the typed object), so equal content gives the id real Git gives.
const sha1 = (data: string | Buffer) =>
  crypto.createHash("sha1").update(data).digest("hex");

const objectId = (type: string, body: Buffer | string) => {
  const bytes = Buffer.from(body);

  return sha1(Buffer.concat([Buffer.from(`${type} ${bytes.length}\0`), bytes]));
};

const ZERO = "0".repeat(40);
const FULL_ID = /^[0-9a-f]{40}$/u;
const SHORT_ID = /^[0-9a-f]{4,39}$/u;
const SHORT = 7;
const COMMITTER = "committer Model <model@example.test> 0 +0000";

// SECTION: results
interface Result {
  exit: number;
  stdout: string;
  stderr: string;
}

const ok = (stdout = "", stderr = ""): Result => ({
  exit: 0,
  stdout,
  stderr,
});

// Git prints `fatal:` and exits 128 unless a command says otherwise.
const fatal = (message: string, exit = 128, stdout = ""): Result => ({
  exit,
  stdout,
  stderr: `fatal: ${message}\n`,
});

const silent = (exit: number, stdout = ""): Result => ({
  exit,
  stdout,
  stderr: "",
});

const unmodelled = (args: readonly string[]): never => {
  throw new Error(`Unmodelled Git argv: ${JSON.stringify(args)}`);
};

// NOTE: memoryFs lowercases Windows keys, and the manifest root is read back through it.
const keyOf = (cwd: string) =>
  process.platform === "win32"
    ? path.resolve(cwd).toLowerCase()
    : path.resolve(cwd);

// Git prints paths with forward slashes on every OS.
const posix = (file: string) => path.resolve(file).replaceAll("\\", "/");

const changed = (
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>
) =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((name) => before.get(name) !== after.get(name))
    .toSorted();

// Git's tree order compares a directory as `name/`; on full paths that is a plain string order.
const byPath = <T extends { sort: string }>(left: T, right: T) =>
  left.sort < right.sort ? -1 : 1;

// `:<old mode> <new mode> <old id> <new id> <status>`, then the path; `-z` splits the two with NUL.
const rawLines = (
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  zero: boolean
) =>
  changed(before, after)
    .map((name) => {
      const [old, now] = [before.get(name), after.get(name)];
      const kind = old === undefined ? "A" : "M";

      const head = [
        old === undefined ? "000000" : "100644",
        now === undefined ? "000000" : "100644",
        old ?? ZERO,
        now ?? ZERO,
        now === undefined ? "D" : kind,
      ];

      return zero
        ? `:${head.join(" ")}\0${name}\0`
        : `:${head.join(" ")}\t${name}\n`;
    })
    .join("");

interface RevListOptions {
  reverse: boolean;
  firstParent: boolean;
  withParents: boolean;
  limit: number;
  operands: string[];
}

const revListOptions = (
  args: readonly string[]
): RevListOptions | undefined => {
  const options: RevListOptions = {
    reverse: false,
    firstParent: false,
    withParents: false,
    limit: Number.POSITIVE_INFINITY,
    operands: [],
  };

  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? "";

    if (arg === "--reverse") {
      options.reverse = true;
    } else if (arg === "--first-parent") {
      options.firstParent = true;
    } else if (arg === "--parents") {
      options.withParents = true;
    } else if (arg === "-n" && /^\d+$/u.test(args[at + 1] ?? "")) {
      options.limit = Number(args[at + 1]);
      at += 1;
    } else if (arg.startsWith("-") || arg === "") {
      return undefined;
    } else {
      options.operands.push(arg);
    }
  }

  const [spec = ""] = options.operands;
  const bounds = spec.split("..");

  // One commit or one `A..B` range; `A...B` and open ends are out of scope.
  return options.operands.length === 1 &&
    !spec.includes("...") &&
    bounds.length <= 2 &&
    !bounds.includes("")
    ? options
    : undefined;
};

// SECTION: review diffs
const PACKET_OPTIONS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
];

const PACKET_FORMS = {
  names: ["--name-status", "-z", "-M", "-l0"],
  counts: ["--numstat", "-z", ...PACKET_OPTIONS],
  patch: ["--submodule=short", ...PACKET_OPTIONS],
};

// The format, the two revisions, the literal paths (all without one) and the excluding pathspecs of a packet call; undefined for any other argv.
const LITERAL = ":(literal)";

const isLiteral = (spec: string) => spec.startsWith(LITERAL);

const packetCall = (
  args: readonly string[]
):
  | {
      format: string;
      from: string;
      to: string;
      only: string[];
      specs: string[];
    }
  | undefined => {
  const found = Object.entries(PACKET_FORMS).find(([, form]) =>
    form.every((arg, at) => args[at] === arg)
  );

  // An unmatched argv keeps no revision, which the bound below refuses.
  const [format, form] = found ?? ["", []];
  const [from = "-", to = "-", ...rest] = args.slice(form.length);
  const [dashes, ...pathspecs] = rest;
  const only = pathspecs.filter(isLiteral);
  const others = pathspecs.filter((spec) => !isLiteral(spec));
  const specs = only.length > 0 ? others : others.slice(1);

  const bounded =
    format === "names"
      ? rest.length === 0
      : dashes === "--" && (only.length > 0 || others[0] === ".");

  return found !== undefined &&
    bounded &&
    !from.startsWith("-") &&
    !to.startsWith("-")
    ? {
        format,
        from,
        to,
        only: only.map((spec) => spec.slice(LITERAL.length)),
        specs,
      }
    : undefined;
};

// Whether an exclude pathspec drops the path: a literal also drops what lies below it, and a glob "?" is one byte other than "/".
const excluder = (spec: string) => {
  const { magic, value = "" } =
    /^:\(exclude,(?<magic>literal|glob)\)(?<value>[A-Za-z0-9._/@+?-]+)$/u.exec(
      spec
    )?.groups ?? {};

  if (magic === "literal") {
    return (name: string) => name === value || name.startsWith(`${value}/`);
  }

  const pattern = new RegExp(
    `^${value.replaceAll(/[+.]/gu, "\\$&").replaceAll("?", "[^/]")}$`,
    "u"
  );

  return magic === undefined
    ? undefined
    : (name: string) => pattern.test(Buffer.from(name).toString("latin1"));
};

// The one changed block of two texts; undefined when Git could split or place it another way.
const changedBlock = (before: readonly string[], after: readonly string[]) => {
  const limit = Math.min(before.length, after.length);
  let start = 0;
  let tail = 0;

  while (start < limit && before[start] === after[start]) {
    start += 1;
  }

  while (tail < limit - start && before.at(-1 - tail) === after.at(-1 - tail)) {
    tail += 1;
  }

  const removed = before.slice(start, before.length - tail);
  const added = after.slice(start, after.length - tail);

  // Git slides a block along equal neighbours.
  const slides = (lines: readonly string[], size: number) =>
    size > 0 &&
    (lines[start] === lines[start + size] ||
      (start > 0 && lines[start - 1] === lines[start + size - 1]));

  return removed.some((row) => added.includes(row)) ||
    slides(before, removed.length) ||
    slides(after, added.length)
    ? undefined
    : { start, removed, added };
};

// Both sides' text of a base range that two changes overlap in, with the shared text around it; undefined when Git could merge the two or split the conflict.
const conflictText = (
  [base, ours, theirs]: readonly [Buffer, Buffer, Buffer],
  label: string
) => {
  // A change that `changedBlock` cannot place counts as one that overlaps nothing.
  const placed = (side: Buffer) => {
    const lines = linesOf(side);
    const block = changedBlock(linesOf(base), lines);
    const start = block?.start ?? 0;

    return {
      lines,
      start,
      end: start + (block?.removed.length ?? 0),
      grown: (block?.added.length ?? 0) - (block?.removed.length ?? 0),
    };
  };

  const [left, right] = [placed(ours), placed(theirs)];
  const start = Math.min(left.start, right.start);
  const end = Math.max(left.end, right.end);
  const mine = left.lines.slice(start, end + left.grown);
  const other = right.lines.slice(start, end + right.grown);
  const shared = linesOf(base);

  return Math.max(left.start, right.start) < Math.min(left.end, right.end) &&
    !mine.some((row) => other.includes(row)) &&
    [base, ours, theirs].every((side) => !isBinary(side) && side.at(-1) === 10)
    ? [
        ...shared.slice(0, start),
        "<<<<<<< HEAD\n",
        ...mine,
        "=======\n",
        ...other,
        `>>>>>>> ${label}\n`,
        ...shared.slice(end),
      ].join("")
    : undefined;
};

// A commit message as `-m` leaves it: no trailing blanks, no blank lines around it and one between paragraphs.
const cleanMessage = (text: string) =>
  text
    .replaceAll(/[ \t]+$/gmu, "")
    .replaceAll(/\n{3,}/gu, "\n\n")
    .replaceAll(/^\n+|\n+$/gu, "");

const LOG_PATHS = [
  "--no-show-signature",
  "-c",
  "--format=//%H",
  "--name-only",
  "--no-renames",
  "-z",
];

const COMMIT_FLAGS = new Set(["-q", "--amend", "--no-edit", "--allow-empty"]);

const commitOptions = (args: readonly string[]) => {
  const paragraphs = args.filter((_, at) => args[at - 1] === "-m");
  const flags = args.filter((arg, at) => arg !== "-m" && args[at - 1] !== "-m");
  const message = cleanMessage(paragraphs.join("\n\n"));
  const amend = flags.includes("--amend");
  const kept = flags.includes("--no-edit");

  // Exactly one message source: `-m`, or the amended commit under `--no-edit`.
  return args.at(-1) !== "-m" &&
    flags.every((flag) => COMMIT_FLAGS.has(flag)) &&
    (kept ? amend && paragraphs.length === 0 : message !== "")
    ? {
        amend,
        quiet: flags.includes("-q"),
        allowEmpty: flags.includes("--allow-empty"),
        message: kept ? undefined : message,
      }
    : undefined;
};

// Git ends a name that holds a space with a tab.
const headerName = (side: string) => (side.includes(" ") ? `${side}\t` : side);

const linesOf = (bytes: Buffer) =>
  bytes.toString("utf-8").match(/[^\n]*\n|[^\n]+$/gu) ?? [];

const modeOf = (present: boolean) => (present ? "100644" : "000000");

const letterOf = (before: string | undefined, after: string | undefined) => {
  if (before === after) {
    return ".";
  }

  if (before === undefined) {
    return "A";
  }

  return after === undefined ? "D" : "M";
};

const isBinary = (bytes: Buffer) => bytes.subarray(0, 8000).includes(0);

const hunkRange = (start: number, size: number) => {
  const first = size === 0 ? start : start + 1;

  return size === 1 ? String(first) : `${first},${size}`;
};

// The single hunk, with three lines of context and Git's default function name after it.
const hunkText = (
  before: readonly string[],
  block: NonNullable<ReturnType<typeof changedBlock>>
) => {
  const { start, removed, added } = block;
  const from = Math.max(0, start - 3);
  const end = start + removed.length;
  const context = before.slice(from, start);
  const trailing = before.slice(end, end + 3);
  const shared = context.length + trailing.length;

  const title = before
    .slice(0, from)
    .findLast((row) => /^[A-Za-z_$]/u.test(row));

  const rows = [
    ...context.map((row) => ` ${row}`),
    ...removed.map((row) => `-${row}`),
    ...added.map((row) => `+${row}`),
    ...trailing.map((row) => ` ${row}`),
  ];

  return [
    `@@ -${hunkRange(from, shared + removed.length)} +${hunkRange(
      from,
      shared + added.length
    )} @@${title === undefined ? "" : ` ${title.slice(0, 80).trimEnd()}`}\n`,
    ...rows.map((row) =>
      row.endsWith("\n") ? row : `${row}\n\\ No newline at end of file\n`
    ),
  ].join("");
};

// `--name-status -M`; only exact renames are modelled, so an unpaired deletion beside an addition is out of reach.
const nameStatus = (
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  args: readonly string[]
) => {
  const names = changed(before, after);
  const gone = names.filter((name) => !after.has(name));
  const fresh = names.filter((name) => !before.has(name));
  const renamed = new Map<string, string>();

  for (const name of fresh) {
    const sources = gone.filter((old) => before.get(old) === after.get(name));

    const twins = fresh.filter((other) => after.get(other) === after.get(name));

    const [source] = sources;

    if (source !== undefined) {
      if (sources.length > 1 || twins.length > 1) {
        return unmodelled(["diff", ...args]);
      }

      renamed.set(name, source);
    }
  }

  const moved = new Set(renamed.values());

  if (moved.size < gone.length && renamed.size < fresh.length) {
    return unmodelled(["diff", ...args]);
  }

  return ok(
    names
      .filter((name) => !moved.has(name))
      .map((name) => {
        const source = renamed.get(name);

        if (source !== undefined) {
          return `R100\0${source}\0${name}\0`;
        }

        const kind = before.has(name) ? "M" : "A";

        return `${after.has(name) ? kind : "D"}\0${name}\0`;
      })
      .join("")
  );
};

// `block` is undefined for a binary file.
const patchSection = (
  name: string,
  [old, now]: readonly [string | undefined, string | undefined],
  before: readonly string[],
  block: ReturnType<typeof changedBlock>
) => {
  const binary = block === undefined;

  const range = `index ${(old ?? ZERO).slice(0, SHORT)}..${(now ?? ZERO).slice(
    0,
    SHORT
  )}`;

  const head = [`diff --git a/${name} b/${name}`];

  if (old === undefined) {
    head.push("new file mode 100644", range);
  } else if (now === undefined) {
    head.push("deleted file mode 100644", range);
  } else {
    head.push(`${range} 100644`);
  }

  const sides = [
    old === undefined ? "/dev/null" : `a/${name}`,
    now === undefined ? "/dev/null" : `b/${name}`,
  ];

  let body = "";

  if (binary) {
    body = `Binary files ${sides.join(" and ")} differ\n`;
  } else if (
    block !== undefined &&
    block.added.length + block.removed.length > 0
  ) {
    const [minus = "", plus = ""] = sides.map(headerName);

    body = `--- ${minus}\n+++ ${plus}\n${hunkText(before, block)}`;
  }

  return `${head.join("\n")}\n${body}`;
};

// SECTION: state
interface Commit {
  tree: string;
  parents: readonly string[];
  message: string;
}

type Head =
  | { ref: string; commit?: undefined }
  | { ref?: undefined; commit: string };

interface Checkout {
  dir: string;
  linked: boolean;
  // The name of the administrative entry under `.git/worktrees`; it orders `worktree list`.
  admin: string;
  head: Head;
  // The tree the checkout's own index holds; undefined while that is HEAD's tree.
  index?: string | undefined;
  // The paths a stopped pick left unmerged.
  unmerged?: ReadonlySet<string> | undefined;
  // The pick in progress: the commit of `CHERRY_PICK_HEAD` and the message its commit takes.
  pick?: { commit: string; message: string } | undefined;
}

interface Fault {
  match: (args: readonly string[], cwd: string) => boolean;
  result: Result;
  times: number;
}

interface Found {
  id: string;
  kind: "blob" | "commit" | "tree" | undefined;
}

const REV_STEP = /\^\{(?<peel>[a-z]*)\}|\^(?<parent>\d*)|~(?<ancestor>\d*)/uy;

const REV_SPEC = /^(?<base>[^^~]+)(?<steps>.*)$/u;

const PEELED = /^(?<inner>.*)\^\{(?<type>commit|tree)\}$/u;

const shortBranch = (ref: string) => ref.replace(/^refs\/heads\//u, "");

const indexFile = (cwd: string, env: NodeJS.ProcessEnv | undefined) => {
  const file = env?.["GIT_INDEX_FILE"];

  return file === undefined || file === ""
    ? undefined
    : path.resolve(cwd, file);
};

/**
 * A Git repository modelled on the memory FS: each registered checkout has a
 * HEAD (a branch or a commit), its working tree is the files under it, and
 * objects and refs live in one store that every checkout shares. Status, diff
 * and rev-parse output is computed from that state, so a test edits the
 * checkout with `fs` as it would a real one. An index is a tree: each checkout
 * has its own, which follows HEAD until a command stages into it, and a temporary
 * index file (`GIT_INDEX_FILE`) has another. No repository hook runs.
 * Unmodelled commands, options and revision syntax throw.
 * `tests/helpers/git-contract.ts` pins the behaviour against real Git.
 */
export const gitModel = (ignored: readonly string[] = []) => {
  const blobs = new Map<string, Buffer>();
  // A tree maps each file path under it to its blob id.
  const trees = new Map<string, ReadonlyMap<string, string>>();
  const commits = new Map<string, Commit>();
  const refs = new Map<string, string>();
  const checkouts = new Map<string, Checkout>();
  // Temporary index files: the tree each holds.
  const indexes = new Map<string, string>();
  // Temporary indexes whose entries have no stat data yet (after `read-tree`); `diff-files` lists every entry of one until it is refreshed.
  const unrefreshed = new Set<string>();
  // Repository configuration, shared by every checkout; keys are lower case.
  const config = new Map<string, string>();
  const faults: Fault[] = [];

  const isIgnored = (name: string) =>
    ignored.some((prefix) => name === prefix || name.startsWith(`${prefix}/`));

  // SECTION: objects
  const writeTree = (entries: ReadonlyMap<string, string>): string => {
    const level = new Map<
      string,
      { blob: string | undefined; below: Map<string, string> }
    >();

    for (const [name, blob] of entries) {
      const slash = name.indexOf("/");
      const head = slash === -1 ? name : name.slice(0, slash);
      const slot = level.get(head) ?? { blob: undefined, below: new Map() };

      if (slash === -1) {
        slot.blob = blob;
      } else {
        slot.below.set(name.slice(slash + 1), blob);
      }

      level.set(head, slot);
    }

    const body = [...level]
      .map(([name, slot]) => ({
        sort: slot.blob === undefined ? `${name}/` : name,
        mode: slot.blob === undefined ? "40000" : "100644",
        name,
        id: slot.blob ?? writeTree(slot.below),
      }))
      .toSorted(byPath)
      .flatMap((entry) => [
        Buffer.from(`${entry.mode} ${entry.name}\0`),
        Buffer.from(entry.id, "hex"),
      ]);

    const id = objectId("tree", Buffer.concat(body));
    trees.set(id, new Map(entries));

    return id;
  };

  const EMPTY_TREE = writeTree(new Map());

  const writeCommit = (
    tree: string,
    parents: readonly string[],
    message: string
  ) => {
    const text = [
      `tree ${tree}`,
      ...parents.map((parent) => `parent ${parent}`),
      "author Model <model@example.test> 0 +0000",
      COMMITTER,
      "",
      message,
      "",
    ].join("\n");

    const id = objectId("commit", text);
    commits.set(id, { tree, parents, message });

    return id;
  };

  const kindOf = (id: string): Found["kind"] => {
    if (commits.has(id)) {
      return "commit";
    }

    if (trees.has(id)) {
      return "tree";
    }

    return blobs.has(id) ? "blob" : undefined;
  };

  const found = (id: string): Found => ({ id, kind: kindOf(id) });

  const objectIds = () => [...commits.keys(), ...trees.keys(), ...blobs.keys()];

  // SECTION: checkouts
  const checkoutOf = (cwd: string) => checkouts.get(keyOf(cwd));

  const headCommit = (checkout: Checkout) =>
    checkout.head.commit ?? refs.get(checkout.head.ref);

  const treeOf = (commit: string | undefined) =>
    trees.get(commits.get(commit ?? "")?.tree ?? EMPTY_TREE) ??
    new Map<string, string>();

  const headTree = (checkout: Checkout) =>
    commits.get(headCommit(checkout) ?? "")?.tree ?? EMPTY_TREE;

  const advance = (checkout: Checkout, id: string) => {
    if (checkout.head.commit === undefined) {
      refs.set(checkout.head.ref, id);
    } else {
      checkout.head = { commit: id };
    }
  };

  const setIndex = (checkout: Checkout, tree: string) => {
    checkout.index = tree === headTree(checkout) ? undefined : tree;
  };

  const register = (dir: string, head: Head, linked: boolean) => {
    const taken = new Set(
      [...checkouts.values()].flatMap((one) => (one.linked ? [one.admin] : []))
    );

    const base = path.basename(dir);
    let admin = linked ? base : "";

    for (let n = 1; taken.has(admin); n += 1) {
      admin = `${base}${n}`;
    }

    const checkout: Checkout = { dir: posix(dir), linked, admin, head };
    checkouts.set(keyOf(dir), checkout);

    return checkout;
  };

  const mainCheckout = () => {
    const main = [...checkouts.values()].find((one) => !one.linked);

    if (main === undefined) {
      throw new Error("The Git model has no repository yet");
    }

    return main;
  };

  const controlFolder = (name: string) =>
    posix(path.join(mainCheckout().dir, ".git", "worktrees", name));

  /** A linked checkout with its files and the control files that tie it to the repository. Its `HEAD` file keeps the state of this moment. */
  const link = (dir: string, commit: string, head: Head) => {
    checkOut(dir, commit);

    const { admin, dir: checkout } = register(dir, head, true);
    const folder = controlFolder(admin);

    writeFiles(folder, {
      HEAD: head.ref === undefined ? `${head.commit}\n` : `ref: ${head.ref}\n`,
      commondir: "../..\n",
      gitdir: `${checkout}/.git\n`,
    });
    writeFiles(dir, { ".git": `gitdir: ${folder}\n` });
  };

  /** Git also removes the folder of the control files with its last entry. */
  const unlink = ({ dir, admin }: Checkout) => {
    checkouts.delete(keyOf(dir));
    fs.rmSync(controlFolder(admin), { recursive: true, force: true });

    if (![...checkouts.values()].some((one) => one.linked)) {
      fs.rmSync(controlFolder(""), { recursive: true, force: true });
    }
  };

  // The working tree of `cwd`: every file except `.git`, nested checkouts and (unless `withIgnored`) ignored paths.
  const workingFiles = (cwd: string, withIgnored = false) => {
    const files = new Map<string, Buffer>();

    const visit = (dir: string, prefix: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const name = `${prefix}${entry.name}`;
        const full = path.join(dir, entry.name);

        if (
          entry.name === ".git" ||
          (!withIgnored && isIgnored(name)) ||
          checkouts.has(keyOf(full))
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

  // `ls-files --others --ignored --directory`: a folder whose files are all listed shows once, with its entries after it unless the folder is itself ignored; an empty ignored folder shows too.
  const ignoredFolders = (
    cwd: string,
    files: readonly string[],
    listed: (name: string) => boolean
  ) => {
    const shown: string[] = [];

    const visit = (dir: string, prefix: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const name = `${prefix}${entry.name}`;
        const full = path.join(dir, entry.name);

        if (entry.name === ".git" || checkouts.has(keyOf(full))) {
          continue;
        }

        if (!entry.isDirectory()) {
          if (listed(name)) {
            shown.push(name);
          }

          continue;
        }

        const below = files.filter((file) => file.startsWith(`${name}/`));
        const whole = below.every(listed);
        const ignoredFolder = isIgnored(name);

        if (whole && (below.length > 0 || ignoredFolder)) {
          shown.push(`${name}/`);
        }

        if (!(whole && ignoredFolder)) {
          visit(full, `${name}/`);
        }
      }
    };

    visit(cwd, "");

    return shown;
  };

  const blobsOf = (files: ReadonlyMap<string, Buffer>) =>
    new Map(
      [...files].map(([name, bytes]) => {
        const id = objectId("blob", bytes);
        blobs.set(id, bytes);

        return [name, id] as const;
      })
    );

  const snapshot = (cwd: string) => writeTree(blobsOf(workingFiles(cwd)));

  /** Writes the blobs of `names` in `entries` to the checkout, and removes a name it does not hold with the folders that this empties. */
  const writeOut = (
    dir: string,
    entries: ReadonlyMap<string, string>,
    names: readonly string[]
  ) => {
    for (const name of names) {
      const file = path.join(dir, ...name.split("/"));
      const blob = entries.get(name);

      if (blob === undefined) {
        fs.rmSync(file, { force: true });

        for (
          let parent = path.dirname(file);
          keyOf(parent) !== keyOf(dir) &&
          fs.existsSync(parent) &&
          fs.readdirSync(parent).length === 0;
          parent = path.dirname(parent)
        ) {
          fs.rmSync(parent, { recursive: true });
        }
      } else {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, blobs.get(blob) ?? Buffer.alloc(0));
      }
    }
  };

  const checkOut = (dir: string, commit: string | undefined) => {
    fs.mkdirSync(dir, { recursive: true });

    for (const [name, blob] of treeOf(commit)) {
      const file = path.join(dir, ...name.split("/"));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, blobs.get(blob) ?? Buffer.alloc(0));
    }
  };

  // SECTION: revisions
  const lookup = (checkout: Checkout, name: string) => {
    if (/:|@\{|\.\./u.test(name)) {
      return unmodelled([name]);
    }

    if (name === "HEAD") {
      const id = headCommit(checkout);

      return id === undefined ? undefined : found(id);
    }

    if (name === "CHERRY_PICK_HEAD") {
      return checkout.pick === undefined
        ? undefined
        : found(checkout.pick.commit);
    }

    if (FULL_ID.test(name)) {
      return found(name);
    }

    for (const ref of [
      name,
      `refs/${name}`,
      `refs/tags/${name}`,
      `refs/heads/${name}`,
      `refs/remotes/${name}`,
    ]) {
      const id = refs.get(ref);

      if (id !== undefined) {
        return found(id);
      }
    }

    const matches = SHORT_ID.test(name)
      ? objectIds().filter((id) => id.startsWith(name))
      : [];

    return matches.length === 1 && matches[0] !== undefined
      ? found(matches[0])
      : undefined;
  };

  const walk = (start: Found, steps: string) => {
    let at: Found | undefined = start;
    let index = 0;

    while (at !== undefined && index < steps.length) {
      REV_STEP.lastIndex = index;
      const step = REV_STEP.exec(steps);

      if (step?.groups === undefined) {
        at = undefined;
      } else {
        index = REV_STEP.lastIndex;
        at = takeStep(at, step.groups);
      }
    }

    return at;
  };

  const takeStep = (
    at: Found,
    { peel, parent, ancestor }: Record<string, string | undefined>
  ) => {
    const commit = commits.get(at.id);

    if (peel !== undefined) {
      return peelTo(at, commit, peel);
    }

    if (parent !== undefined) {
      const nth = parent === "" ? 1 : Number(parent);
      const id = nth === 0 ? at.id : commit?.parents[nth - 1];

      return id === undefined ? undefined : found(id);
    }

    let id: string | undefined = at.id;

    for (let n = ancestor === "" ? 1 : Number(ancestor); n > 0; n -= 1) {
      id = commits.get(id ?? "")?.parents[0];
    }

    return id === undefined ? undefined : found(id);
  };

  const peelTo = (
    at: Found,
    commit: Commit | undefined,
    peel: string
  ): Found | undefined => {
    if (peel === "tree") {
      if (at.kind === "tree") {
        return at;
      }

      return commit === undefined ? undefined : found(commit.tree);
    }

    if (peel === "commit") {
      return at.kind === "commit" ? at : undefined;
    }

    return peel === "" ? at : unmodelled([`^{${peel}}`]);
  };

  const resolve = (checkout: Checkout, spec: string) => {
    const { base, steps = "" } = REV_SPEC.exec(spec)?.groups ?? {};
    const start = base === undefined ? undefined : lookup(checkout, base);

    return start === undefined ? undefined : walk(start, steps);
  };

  const commitOf = (checkout: Checkout, spec: string) => {
    const at = resolve(checkout, spec);

    return at?.kind === "commit" ? at.id : undefined;
  };

  const ancestors = (id: string) => {
    const seen = new Set<string>();
    const queue = [id];

    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(...(commits.get(next)?.parents ?? []));
      }
    }

    return seen;
  };

  const usedBy = (ref: string) =>
    [...checkouts.values()].find((one) => one.head.ref === ref);

  // A ref may not sit above or below another ref's path.
  const blocker = (ref: string) =>
    [...refs.keys()].find(
      (other) => ref.startsWith(`${other}/`) || other.startsWith(`${ref}/`)
    );

  // SECTION: status
  // HEAD against the index (`staged`) and the index against the working tree (`unstaged`); tracked paths come first, then untracked ones, as Git lists them.
  // Without `all`, a directory that holds no tracked file shows as one `dir/` entry.
  const status = (cwd: string, checkout: Checkout, all = true) => {
    const head = treeOf(headCommit(checkout));
    const index = indexEntries(checkout, undefined);
    const working = blobsOf(workingFiles(cwd, true));

    const collapse = (name: string) => {
      const parts = name.split("/");

      if (all) {
        return name;
      }

      for (let depth = 1; depth < parts.length; depth += 1) {
        const dir = `${parts.slice(0, depth).join("/")}/`;

        if (![...index.keys()].some((tracked) => tracked.startsWith(dir))) {
          return dir;
        }
      }

      return name;
    };

    const names = [...new Set([...head.keys(), ...index.keys()])].toSorted();

    const tracked = names.flatMap((name) => {
      const [old, now] = [head.get(name), index.get(name)];
      const unmerged = checkout.unmerged?.has(name) === true;
      const staged = letterOf(old, now);

      const unstaged =
        now === undefined ? "." : letterOf(now, working.get(name));

      return unmerged || staged !== "." || unstaged !== "."
        ? [{ name, old, now, unmerged, staged, unstaged }]
        : [];
    });

    const untracked = [
      ...new Set(
        [...working.keys()]
          .filter((name) => !index.has(name) && !isIgnored(name))
          .toSorted()
          .map(collapse)
      ),
    ];

    return { tracked, untracked };
  };

  const statusText = (
    cwd: string,
    checkout: Checkout,
    version: "v1" | "v2",
    end: string,
    all: boolean
  ) => {
    const { tracked, untracked } = status(cwd, checkout, all);

    return [
      ...tracked.map(({ name, old, now, unmerged, staged, unstaged }) => {
        const xy = unmerged ? "UU" : `${staged}${unstaged}`;

        if (version === "v1") {
          return `${xy.replaceAll(".", " ")} ${name}${end}`;
        }

        const modes = [
          modeOf(old !== undefined),
          modeOf(now !== undefined),
          modeOf(now !== undefined && unstaged !== "D"),
        ].join(" ");

        return unmerged
          ? unmodelled(["status", "--porcelain=v2"])
          : `1 ${xy} N... ${modes} ${old ?? ZERO} ${now ?? ZERO} ${name}${end}`;
      }),
      ...untracked.map(
        (name) => `${version === "v2" ? "?" : "??"} ${name}${end}`
      ),
    ].join("");
  };

  // SECTION: commands
  const STATUS_OPTIONS = new Set([
    "-z",
    "-uall",
    "--untracked-files=all",
    "--no-renames",
    "--ignore-submodules=none",
  ]);

  const statusCommand = (
    cwd: string,
    checkout: Checkout,
    args: readonly string[]
  ) => {
    const format = args.find((arg) => arg.startsWith("--porcelain"));
    const rest = args.filter((arg) => arg !== format);

    if (
      (format !== "--porcelain" && format !== "--porcelain=v2") ||
      !rest.every((arg) => STATUS_OPTIONS.has(arg))
    ) {
      return unmodelled(["status", ...args]);
    }

    const staged = new Set(
      status(cwd, checkout).tracked.map((one) => one.staged)
    );

    // Git pairs a staged deletion and addition into a rename.
    if (!rest.includes("--no-renames") && staged.has("A") && staged.has("D")) {
      return unmodelled(["status", ...args]);
    }

    return ok(
      statusText(
        cwd,
        checkout,
        format === "--porcelain" ? "v1" : "v2",
        rest.includes("-z") ? "\0" : "\n",
        rest.includes("-uall") || rest.includes("--untracked-files=all")
      )
    );
  };

  // Git names the type mismatch of an object that a `^{commit}` or `^{tree}` peel cannot reach.
  const wrongKind = (checkout: Checkout, spec: string) => {
    const { inner, type } = PEELED.exec(spec)?.groups ?? {};
    const object = inner === undefined ? undefined : resolve(checkout, inner);

    return object?.kind === undefined
      ? ""
      : `error: ${spec}: expected ${type} type, but the object dereferences to ${object.kind} type\n`;
  };

  // oxlint-disable-next-line eslint/complexity -- mirrors the rev-parse option grammar.
  const revParse = (checkout: Checkout, args: readonly string[]) => {
    if (
      args.length === 2 &&
      args[0] === "--path-format=absolute" &&
      args[1] === "--git-common-dir"
    ) {
      return ok(`${mainCheckout().dir}/.git\n`);
    }

    let verify = false;
    let quiet = false;
    let abbrev = false;
    let ended = false;
    const operands: { name: string; abbrev: boolean }[] = [];

    for (const arg of args) {
      if (ended) {
        operands.push({ name: arg, abbrev });
      } else if (arg === "--end-of-options") {
        ended = true;
      } else if (arg === "--verify") {
        verify = true;
      } else if (arg === "--quiet" || arg === "-q") {
        quiet = true;
      } else if (/^--abbrev-ref(?:=loose|=strict)?$/u.test(arg)) {
        abbrev = true;
      } else if (arg.startsWith("-")) {
        return unmodelled(["rev-parse", ...args]);
      } else {
        operands.push({ name: arg, abbrev });
      }
    }

    if (verify) {
      const at =
        operands.length === 1
          ? resolve(checkout, operands[0]?.name ?? "")
          : undefined;

      if (at === undefined) {
        const wrong = wrongKind(checkout, operands[0]?.name ?? "");
        const result = quiet ? silent(1) : fatal("Needed a single revision");

        return { ...result, stderr: `${wrong}${result.stderr}` };
      }

      return ok(`${at.id}\n`);
    }

    let stdout = "";

    for (const { name, abbrev: short } of operands) {
      const at = resolve(checkout, name);

      if (at === undefined) {
        return {
          exit: 128,
          stdout: `${stdout}${name}\n`,
          stderr: `fatal: ambiguous argument '${name}': unknown revision or path not in the working tree.\n`,
        };
      }

      if (short && name === "HEAD") {
        stdout += `${checkout.head.ref === undefined ? "HEAD" : shortBranch(checkout.head.ref)}\n`;
      } else if (short && refs.has(`refs/heads/${name}`)) {
        stdout += `${name}\n`;
      } else {
        stdout += `${at.id}\n`;
      }
    }

    return ok(stdout);
  };

  const symbolicRef = (checkout: Checkout, args: readonly string[]) => {
    const flags = args.filter((arg) => arg.startsWith("-"));
    const operands = args.filter((arg) => !arg.startsWith("-"));
    const quiet = flags.includes("--quiet") || flags.includes("-q");
    const short = flags.includes("--short");

    if (
      flags.some((flag) => !["--quiet", "-q", "--short"].includes(flag)) ||
      operands[0] !== "HEAD" ||
      operands.length > 2
    ) {
      return unmodelled(["symbolic-ref", ...args]);
    }

    const [, target] = operands;

    if (target !== undefined) {
      if (short) {
        return unmodelled(["symbolic-ref", ...args]);
      }

      if (!target.startsWith("refs/")) {
        return fatal("Refusing to point HEAD outside of refs/");
      }

      checkout.head = { ref: target };

      return ok();
    }

    if (checkout.head.ref === undefined) {
      return quiet ? silent(1) : fatal("ref HEAD is not a symbolic ref");
    }

    return ok(
      `${short ? shortBranch(checkout.head.ref) : checkout.head.ref}\n`
    );
  };

  // oxlint-disable-next-line eslint/complexity -- mirrors the update-ref operand grammar and its refusals.
  const updateRef = (checkout: Checkout, args: readonly string[]) => {
    const remove = args[0] === "-d";
    const operands = remove ? args.slice(1) : [...args];
    const [name, value, old] = operands;

    if (
      operands.some((arg) => arg.startsWith("-")) ||
      name === undefined ||
      (!remove && value === undefined) ||
      (remove && operands.length > 2) ||
      operands.length > 3 ||
      !(name === "HEAD" || name.startsWith("refs/"))
    ) {
      return unmodelled(["update-ref", ...args]);
    }

    const ref = name === "HEAD" ? checkout.head.ref : name;
    const current = ref === undefined ? headCommit(checkout) : refs.get(ref);
    const expected = remove ? value : old;

    if (expected !== undefined) {
      const matches =
        expected === ZERO
          ? current === undefined
          : current !== undefined &&
            current === commitOrObject(checkout, expected);

      if (!matches) {
        const lock = `cannot lock ref '${ref ?? "HEAD"}'`;

        if (remove) {
          return {
            exit: 1,
            stdout: "",
            stderr: `error: ${lock}: is at ${current ?? "nothing"} but expected ${expected}\n`,
          };
        }

        return fatal(
          `update_ref failed for ref '${ref ?? "HEAD"}': ${lock}: is at ${current ?? ZERO} but expected ${expected}`
        );
      }
    }

    if (remove) {
      if (ref === undefined) {
        return unmodelled(["update-ref", ...args]);
      }

      refs.delete(ref);

      return ok();
    }

    const at = resolve(checkout, value ?? "");
    const label = `update_ref failed for ref '${ref ?? "HEAD"}'`;

    if (at === undefined || at.kind === undefined) {
      return fatal(
        `${label}: trying to write ref '${ref ?? "HEAD"}' with nonexistent object ${at?.id ?? value}`
      );
    }

    if (ref?.startsWith("refs/heads/") === true && at.kind !== "commit") {
      return fatal(
        `${label}: trying to write non-commit object ${at.id} to branch '${ref}'`
      );
    }

    if (ref !== undefined) {
      const other = blocker(ref);

      if (other !== undefined && other !== ref) {
        return fatal(
          `${label}: cannot lock ref '${ref}': '${other}' exists; cannot create '${ref}'`
        );
      }
    }

    if (ref === undefined) {
      checkout.head = { commit: at.id };
    } else {
      refs.set(ref, at.id);
    }

    return ok();
  };

  const commitOrObject = (checkout: Checkout, spec: string) =>
    resolve(checkout, spec)?.id;

  const showRef = (args: readonly string[]) => {
    const flags = new Set(args.filter((arg) => arg.startsWith("-")));
    const patterns = args.filter((arg) => !arg.startsWith("-"));

    const known = new Set([
      "--verify",
      "--quiet",
      "-q",
      "--heads",
      "--branches",
      "--tags",
      "--hash",
      "-s",
    ]);

    if ([...flags].some((flag) => !known.has(flag))) {
      return unmodelled(["show-ref", ...args]);
    }

    const quiet = flags.has("--quiet") || flags.has("-q");
    const hash = flags.has("--hash") || flags.has("-s");

    const kinds = [
      ...(flags.has("--heads") || flags.has("--branches")
        ? ["refs/heads/"]
        : []),
      ...(flags.has("--tags") ? ["refs/tags/"] : []),
    ];

    const line = (ref: string) =>
      hash ? `${refs.get(ref)}\n` : `${refs.get(ref)} ${ref}\n`;

    if (flags.has("--verify")) {
      const missing = patterns.filter((ref) => !refs.has(ref));

      if (patterns.length === 0 || missing.length > 0) {
        return quiet
          ? silent(1)
          : fatal(`'${missing[0] ?? ""}' - not a valid ref`);
      }

      return ok(quiet ? "" : patterns.map(line).join(""));
    }

    const names = [...refs.keys()]
      .filter(
        (ref) =>
          kinds.length === 0 || kinds.some((kind) => ref.startsWith(kind))
      )
      .filter(
        (ref) =>
          patterns.length === 0 ||
          patterns.some(
            (pattern) => ref === pattern || ref.endsWith(`/${pattern}`)
          )
      )
      .toSorted();

    if (names.length === 0) {
      return silent(1);
    }

    return ok(quiet ? "" : names.map(line).join(""));
  };

  const deleteBranches = (
    checkout: Checkout,
    names: readonly string[],
    force: boolean
  ) => {
    let stdout = "";
    let stderr = "";

    for (const name of names) {
      const ref = `refs/heads/${name}`;
      const tip = refs.get(ref);
      const holder = usedBy(ref);

      if (holder !== undefined) {
        stderr += `error: cannot delete branch '${name}' used by worktree at '${holder.dir}'\n`;
      } else if (tip === undefined) {
        stderr += `error: branch '${name}' not found\n`;
      } else if (!force && !ancestors(headCommit(checkout) ?? "").has(tip)) {
        stderr += `error: the branch '${name}' is not fully merged\n`;
      } else {
        refs.delete(ref);
        stdout += `Deleted branch ${name} (was ${tip.slice(0, SHORT)}).\n`;
      }
    }

    return { exit: stderr === "" ? 0 : 1, stdout, stderr };
  };

  // oxlint-disable-next-line eslint/complexity -- mirrors the branch option grammar.
  const branch = (checkout: Checkout, args: readonly string[]) => {
    const flags = args.filter((arg) => arg.startsWith("-"));
    const operands = args.filter((arg) => !arg.startsWith("-"));

    const has = (...names: string[]) =>
      flags.some((flag) => names.includes(flag));

    if (
      flags.length === 1 &&
      flags[0] === "--show-current" &&
      operands.length === 0
    ) {
      return ok(
        checkout.head.ref === undefined
          ? ""
          : `${shortBranch(checkout.head.ref)}\n`
      );
    }

    if (
      flags.length === 1 &&
      has("-d", "--delete", "-D") &&
      operands.length > 0
    ) {
      return deleteBranches(checkout, operands, has("-D"));
    }

    const [name, start = "HEAD", ...extra] = operands;

    if (
      name === undefined ||
      extra.length > 0 ||
      !(flags.length === 0 || (flags.length === 1 && has("-f", "--force")))
    ) {
      return unmodelled(["branch", ...args]);
    }

    const ref = `refs/heads/${name}`;

    if (name === "HEAD") {
      return fatal("'HEAD' is not a valid branch name");
    }

    if (!has("-f", "--force") && refs.has(ref)) {
      return fatal(`a branch named '${name}' already exists`);
    }

    const holder = usedBy(ref);

    if (holder !== undefined) {
      return fatal(
        `cannot force update the branch '${name}' used by worktree at '${holder.dir}'`
      );
    }

    const tip = commitOf(checkout, start);

    if (tip === undefined) {
      return fatal(`not a valid object name: '${start}'`);
    }

    if (blocker(ref) !== undefined && blocker(ref) !== ref) {
      return fatal(`cannot lock ref '${ref}': '${blocker(ref)}' exists`);
    }

    refs.set(ref, tip);

    return ok();
  };

  const mergeBase = (checkout: Checkout, args: readonly string[]) => {
    const ancestor = args[0] === "--is-ancestor";
    const operands = ancestor ? args.slice(1) : args;

    if (operands.length !== 2 || operands.some((arg) => arg.startsWith("-"))) {
      return unmodelled(["merge-base", ...args]);
    }

    const [left, right] = operands.map((spec) => ({
      spec,
      id: commitOf(checkout, spec),
    }));

    if (left?.id === undefined || right?.id === undefined) {
      const bad = left?.id === undefined ? left?.spec : right?.spec;

      return fatal(`Not a valid object name ${bad ?? ""}`);
    }

    const above = ancestors(right.id);

    if (ancestor) {
      return silent(above.has(left.id) ? 0 : 1);
    }

    const common = [...ancestors(left.id)].filter((id) => above.has(id));

    const best = common.filter(
      (id) => !common.some((other) => other !== id && ancestors(other).has(id))
    );

    if (best.length > 1) {
      return unmodelled(["merge-base", ...args]);
    }

    return best[0] === undefined ? silent(1) : ok(`${best[0]}\n`);
  };

  const catFile = (checkout: Checkout, args: readonly string[]) => {
    const [mode, spec, ...extra] = args;

    if (mode === "-s" && spec?.includes(":") === true && extra.length === 0) {
      return sizeOf(checkout, spec);
    }

    if (
      (mode !== "-e" && mode !== "-t") ||
      spec === undefined ||
      extra.length > 0
    ) {
      return unmodelled(["cat-file", ...args]);
    }

    const at = resolve(checkout, spec);

    if (at === undefined) {
      return fatal(`Not a valid object name ${spec}`);
    }

    if (mode === "-e") {
      return silent(at.kind === undefined ? 1 : 0);
    }

    return at.kind === undefined
      ? fatal("git cat-file: could not get object info")
      : ok(`${at.kind}\n`);
  };

  // Only `cat-file -s <rev>:<path>` is modelled: the byte size of that blob.
  const sizeOf = (checkout: Checkout, spec: string) => {
    const rev = spec.slice(0, spec.indexOf(":"));
    const file = spec.slice(rev.length + 1);
    const entries = treeIshOf(checkout, rev);
    const blob = entries?.get(file);

    return blob === undefined
      ? fatal(`path '${file}' does not exist in '${rev}'`)
      : ok(`${blobs.get(blob)?.length}\n`);
  };

  // Only `show <rev>:<path>` is modelled: it prints that blob.
  const show = (checkout: Checkout, args: readonly string[]) => {
    const [spec, ...extra] = args;
    const colon = spec?.indexOf(":") ?? -1;

    if (spec === undefined || extra.length > 0 || colon < 1) {
      return unmodelled(["show", ...args]);
    }

    const rev = spec.slice(0, colon);
    const file = spec.slice(colon + 1);
    const entries = treeIshOf(checkout, rev);

    if (entries === undefined) {
      return fatal(`invalid object name '${rev}'.`);
    }

    const blob = entries.get(file);

    return blob === undefined
      ? fatal(`path '${file}' does not exist in '${rev}'`)
      : ok(blobs.get(blob)?.toString("utf-8") ?? "");
  };

  const storeIndex = (file: string, tree: string) => {
    indexes.set(keyOf(file), tree);
    fs.writeFileSync(file, "");
  };

  const readTree = (
    cwd: string,
    checkout: Checkout,
    args: readonly string[],
    file: string | undefined
  ) => {
    const [spec, ...extra] = args;

    if (spec === undefined || extra.length > 0 || spec.startsWith("-")) {
      return unmodelled(["read-tree", ...args]);
    }

    const at = resolve(checkout, spec);

    if (at === undefined) {
      return fatal(`Not a valid object name ${spec}`);
    }

    const tree = at.kind === "commit" ? commits.get(at.id)?.tree : at.id;

    if (tree === undefined || kindOf(tree) !== "tree") {
      return fatal(`failed to unpack tree object ${at.id}`);
    }

    if (file === undefined) {
      // Only a read that leaves the checkout's own index as it is.
      return tree === indexTree(checkout, undefined) &&
        checkout.unmerged === undefined
        ? ok()
        : unmodelled(["read-tree", ...args]);
    }

    storeIndex(file, tree);
    unrefreshed.add(keyOf(file));

    return ok();
  };

  // An unmerged path keeps its HEAD blob in the checkout's own index.
  const indexTree = (checkout: Checkout, file: string | undefined) => {
    if (file === undefined) {
      return checkout.index ?? headTree(checkout);
    }

    return fs.existsSync(file)
      ? (indexes.get(keyOf(file)) ?? EMPTY_TREE)
      : EMPTY_TREE;
  };

  const indexEntries = (
    checkout: Checkout,
    file: string | undefined
  ): ReadonlyMap<string, string> =>
    trees.get(indexTree(checkout, file)) ?? new Map<string, string>();

  const writeTreeCommand = (checkout: Checkout, file: string | undefined) =>
    file === undefined && checkout.unmerged !== undefined
      ? fatal("git-write-tree: error building trees")
      : ok(`${indexTree(checkout, file)}\n`);

  const commitTree = (checkout: Checkout, args: readonly string[]) => {
    const [spec, ...rest] = args;
    const parents: string[] = [];
    let message: string | undefined;

    for (let at = 0; at < rest.length; at += 2) {
      const value = rest[at + 1];

      if (value === undefined) {
        return unmodelled(["commit-tree", ...args]);
      }

      if (rest[at] === "-p") {
        const parent = commitOf(checkout, value);

        if (parent === undefined) {
          return fatal(`not a valid object name ${value}`);
        }

        parents.push(parent);
      } else if (rest[at] === "-m" && message === undefined) {
        message = value;
      } else {
        return unmodelled(["commit-tree", ...args]);
      }
    }

    if (spec === undefined || spec.startsWith("-") || message === undefined) {
      return unmodelled(["commit-tree", ...args]);
    }

    const tree = resolve(checkout, spec);

    if (tree === undefined || tree.kind === undefined) {
      return fatal(`${tree?.id ?? spec} is not a valid object`);
    }

    if (tree.kind !== "tree") {
      return fatal(`${tree.id} is not a valid 'tree' object`);
    }

    return ok(`${writeCommit(tree.id, parents, message)}\n`);
  };

  const lsTree = (checkout: Checkout, args: readonly string[]) => {
    const dash = args.indexOf("--");
    const before = dash === -1 ? args : args.slice(0, dash);
    const after = dash === -1 ? [] : args.slice(dash + 1);
    const flags = before.filter((arg) => arg.startsWith("-"));

    const [spec, ...pathspecs] = [
      ...before.filter((arg) => !arg.startsWith("-")),
      ...after,
    ];

    const recursive = flags.includes("-r");

    if (
      flags.some((flag) => !["-r", "-z", "--name-only"].includes(flag)) ||
      spec === undefined ||
      (pathspecs.length > 0 && !recursive)
    ) {
      return unmodelled(["ls-tree", ...args]);
    }

    const at = resolve(checkout, spec);
    const tree = at?.kind === "commit" ? commits.get(at.id)?.tree : at?.id;
    const entries = trees.get(tree ?? "");

    if (at === undefined || entries === undefined) {
      return fatal(`Not a valid object name ${spec}`);
    }

    const end = flags.includes("-z") ? "\0" : "\n";
    const nameOnly = flags.includes("--name-only");

    const rows = new Map<
      string,
      { mode: string; type: string; id: string; sort: string }
    >();

    for (const [name, blob] of entries) {
      const slash = name.indexOf("/");

      if (recursive || slash === -1) {
        rows.set(name, { mode: "100644", type: "blob", id: blob, sort: name });
      } else {
        const dir = name.slice(0, slash);

        const below = new Map(
          [...entries].flatMap(([other, id]) =>
            other.startsWith(`${dir}/`)
              ? [[other.slice(dir.length + 1), id] as const]
              : []
          )
        );

        rows.set(dir, {
          mode: "040000",
          type: "tree",
          id: writeTree(below),
          sort: `${dir}/`,
        });
      }
    }

    return ok(
      [...rows]
        .flatMap(([name, row]) =>
          pathspecs.length === 0 ||
          pathspecs.some(
            (under) => name === under || name.startsWith(`${under}/`)
          )
            ? [{ name, ...row }]
            : []
        )
        .toSorted(byPath)
        .map((row) =>
          nameOnly
            ? `${row.name}${end}`
            : `${row.mode} ${row.type} ${row.id}\t${row.name}${end}`
        )
        .join("")
    );
  };

  const fileDiff = (
    name: string,
    ids: readonly [string | undefined, string | undefined],
    format: string,
    args: readonly string[]
  ) => {
    const [old, now] = ids;

    const before = blobs.get(old ?? "") ?? Buffer.alloc(0);
    const after = blobs.get(now ?? "") ?? Buffer.alloc(0);

    const binary = isBinary(before) || isBinary(after);

    const block = binary
      ? undefined
      : changedBlock(linesOf(before), linesOf(after));

    // Git quotes other names in a patch.
    if (
      (!binary && block === undefined) ||
      (format === "patch" && !/^[ !#-[\]-~]+$/u.test(name))
    ) {
      return unmodelled(["diff", ...args]);
    }

    if (format === "counts") {
      const counts =
        block === undefined
          ? "-\t-"
          : `${block.added.length}\t${block.removed.length}`;

      return `${counts}\t${name}\0`;
    }

    return patchSection(name, ids, linesOf(before), block);
  };

  const packetDiff = (
    checkout: Checkout,
    {
      format,
      from,
      to,
      only,
      specs,
    }: NonNullable<ReturnType<typeof packetCall>>,
    args: readonly string[]
  ) => {
    const before = treeIshOf(checkout, from);
    const after = treeIshOf(checkout, to);

    if (before === undefined || after === undefined) {
      return fatal(
        `ambiguous argument '${
          before === undefined ? from : to
        }': unknown revision or path not in the working tree.`
      );
    }

    if (format === "names") {
      return nameStatus(before, after, args);
    }

    const excluders = specs.map(
      (spec) => excluder(spec) ?? unmodelled(["diff", ...args])
    );

    return ok(
      changed(before, after)
        .filter(
          (name) =>
            (only.length === 0 ||
              only.some(
                (under) => name === under || name.startsWith(`${under}/`)
              )) &&
            !excluders.some((excludes) => excludes(name))
        )
        .map((name) =>
          fileDiff(name, [before.get(name), after.get(name)], format, args)
        )
        .join("")
    );
  };

  const DIFF_FLAGS = new Set([
    "-z",
    "--no-renames",
    "--no-abbrev",
    "--cached",
    "--ita-visible-in-index",
    "--name-only",
    "--name-status",
    "--raw",
    "--diff-filter=D",
  ]);

  const DIFF_FORMATS = ["--name-only", "--name-status", "--raw"];

  const treeIshOf = (checkout: Checkout, spec: string) => {
    const at = resolve(checkout, spec);
    const id = at?.kind === "commit" ? commits.get(at.id)?.tree : at?.id;

    return at?.kind === "commit" || at?.kind === "tree"
      ? trees.get(id ?? "")
      : undefined;
  };

  // `diff --name-only --diff-filter=U` names the unmerged paths.
  const unmergedNames = (checkout: Checkout, args: readonly string[]) => {
    const end = args.includes("-z") ? "\0" : "\n";

    return args.every((arg) =>
      ["--name-only", "--diff-filter=U", "--no-renames", "-z", "--"].includes(
        arg
      )
    ) && args.includes("--name-only")
      ? ok(
          [...(checkout.unmerged ?? [])]
            .toSorted()
            .map((name) => `${name}${end}`)
            .join("")
        )
      : unmodelled(["diff", ...args]);
  };

  // The one `diff-tree` form: the NUL-terminated paths that a single-parent commit changes; a root or merge commit prints none.
  const diffTree = (args: readonly string[]) => {
    const commit = commits.get(args.at(-1) ?? "");

    if (
      commit === undefined ||
      args.slice(0, -1).join(" ") !==
        "--no-commit-id --name-only --no-renames -r -z"
    ) {
      return unmodelled(["diff-tree", ...args]);
    }

    const [parent, ...others] = commit.parents;

    return ok(
      parent === undefined || others.length > 0
        ? ""
        : changed(treeOf(parent), treeOf(args.at(-1)))
            .map((name) => `${name}\0`)
            .join("")
    );
  };

  // oxlint-disable-next-line eslint/complexity -- mirrors the diff comparison modes and their option grammar.
  const diff = (
    cwd: string,
    checkout: Checkout,
    env: NodeJS.ProcessEnv | undefined,
    args: readonly string[]
  ) => {
    const packet = packetCall(args);

    if (packet !== undefined) {
      return packetDiff(checkout, packet, args);
    }

    if (args.includes("--diff-filter=U")) {
      return unmergedNames(checkout, args);
    }

    const stop = args.indexOf("--");
    const options = stop === -1 ? args : args.slice(0, stop);
    const flags = options.filter((arg) => arg.startsWith("-"));
    const operands = options.filter((arg) => !arg.startsWith("-"));
    const cached = flags.includes("--cached");
    const raw = flags.includes("--raw");
    const nameKind = flags.includes("--name-status");
    const deleted = flags.includes("--diff-filter=D");
    const index = indexFile(cwd, env);

    if (
      (stop !== -1 && stop !== args.length - 1) ||
      (operands.length < 2 && checkout.unmerged !== undefined) ||
      (deleted && (raw || nameKind || !flags.includes("--no-renames"))) ||
      flags.some((flag) => !DIFF_FLAGS.has(flag)) ||
      DIFF_FORMATS.filter((format) => flags.includes(format)).length !== 1 ||
      (nameKind && !flags.includes("--no-renames")) ||
      (raw && !flags.includes("--no-abbrev")) ||
      (flags.includes("--ita-visible-in-index") && !cached) ||
      operands.length > (cached ? 1 : 2) ||
      (!cached && operands.length === 0) ||
      (!cached && operands.length === 1 && (raw || index !== undefined))
    ) {
      return unmodelled(["diff", ...args]);
    }

    const unknown = operands.find(
      (spec) => treeIshOf(checkout, spec) === undefined
    );

    if (
      unknown !== undefined &&
      !(cached && headCommit(checkout) === undefined)
    ) {
      return fatal(
        `ambiguous argument '${unknown}': unknown revision or path not in the working tree.`
      );
    }

    const [first] = operands;

    const before =
      first === undefined
        ? treeOf(headCommit(checkout))
        : (treeIshOf(checkout, first) ?? new Map<string, string>());

    let after: ReadonlyMap<string, string>;

    if (cached) {
      after = indexEntries(checkout, index);
    } else if (operands.length === 2) {
      after =
        treeIshOf(checkout, operands[1] ?? "") ?? new Map<string, string>();
    } else {
      // Only paths the index tracks are compared; an untracked file is not part of the diff.
      const tracked = indexEntries(checkout, undefined);

      const working = blobsOf(workingFiles(cwd, true));

      after = new Map([...working].filter(([name]) => tracked.has(name)));
    }

    const zero = flags.includes("-z");

    if (raw) {
      return ok(rawLines(before, after, zero));
    }

    const end = zero ? "\0" : "\n";

    if (nameKind) {
      const kindOfChange = (name: string) => {
        if (!before.has(name)) {
          return "A";
        }

        return after.has(name) ? "M" : "D";
      };

      return ok(
        changed(before, after)
          .map(
            (name) => `${kindOfChange(name)}${zero ? "\0" : "\t"}${name}${end}`
          )
          .join("")
      );
    }

    return ok(
      changed(before, after)
        .filter((name) => !deleted || !after.has(name))
        .map((name) => `${name}${end}`)
        .join("")
    );
  };

  // SECTION: index commands
  // `add -A` makes the index match the working tree: tracked files follow their working copy, new files join unless ignored, missing files leave.
  const add = (
    cwd: string,
    checkout: Checkout,
    args: readonly string[],
    file: string | undefined
  ) => {
    const before = indexEntries(checkout, file);

    const working = blobsOf(workingFiles(cwd, true));

    if (args.length !== 1 || args[0] !== "-A") {
      return file === undefined
        ? addFiles(checkout, args, before, working)
        : unmodelled(["add", ...args]);
    }

    const next = new Map(
      [...working].filter(([name]) => before.has(name) || !isIgnored(name))
    );

    if (file === undefined) {
      setIndex(checkout, writeTree(next));
      checkout.unmerged = undefined;
    } else {
      storeIndex(file, writeTree(next));
      unrefreshed.delete(keyOf(file));
    }

    return ok();
  };

  // `add <file>...` stages the working copy or the removal of each named file; folders and patterns are out of scope.
  const addFiles = (
    checkout: Checkout,
    names: readonly string[],
    before: ReadonlyMap<string, string>,
    working: ReadonlyMap<string, string>
  ) => {
    const next = new Map(before);
    const unmerged = new Set(checkout.unmerged);

    if (
      names.length === 0 ||
      names.some(
        (name) => !(before.has(name) || (working.has(name) && !isIgnored(name)))
      )
    ) {
      return unmodelled(["add", ...names]);
    }

    for (const name of names) {
      const blob = working.get(name);
      unmerged.delete(name);

      if (blob === undefined) {
        next.delete(name);
      } else {
        next.set(name, blob);
      }
    }

    setIndex(checkout, writeTree(next));
    checkout.unmerged = unmerged.size === 0 ? undefined : unmerged;

    return ok();
  };

  const updateIndex = (args: readonly string[], file: string | undefined) => {
    if (args.length !== 2 || args[0] !== "-q" || args[1] !== "--refresh") {
      return unmodelled(["update-index", ...args]);
    }

    if (file !== undefined) {
      unrefreshed.delete(keyOf(file));
    }

    return ok();
  };

  // Index entries whose working file differs or is missing; an unrefreshed index lists every entry.
  const diffFiles = (
    cwd: string,
    checkout: Checkout,
    args: readonly string[],
    file: string | undefined
  ) => {
    if (
      !args.includes("--name-only") ||
      args.some((arg) => arg !== "--name-only" && arg !== "-z")
    ) {
      return unmodelled(["diff-files", ...args]);
    }

    if (file === undefined && checkout.unmerged !== undefined) {
      return unmodelled(["diff-files", ...args]);
    }

    const entries = indexEntries(checkout, file);

    const working = blobsOf(workingFiles(cwd, true));
    const stale = file !== undefined && unrefreshed.has(keyOf(file));
    const end = args.includes("-z") ? "\0" : "\n";

    return ok(
      [...entries]
        .flatMap(([name, blob]) =>
          stale || working.get(name) !== blob ? [name] : []
        )
        .toSorted()
        .map((name) => `${name}${end}`)
        .join("")
    );
  };

  const LS_OTHERS = new Set([
    "--others",
    "-o",
    "-z",
    "--exclude-standard",
    "--ignored",
    "--directory",
  ]);

  const lsFiles = (
    cwd: string,
    checkout: Checkout,
    env: NodeJS.ProcessEnv | undefined,
    args: readonly string[]
  ) => {
    const end = args.includes("-z") ? "\0" : "\n";

    if (
      args.includes("-v") &&
      args.every((arg) => arg === "-v" || arg === "-z")
    ) {
      return ok(
        [...indexEntries(checkout, undefined).keys()]
          .toSorted()
          .map((name) => `H ${name}${end}`)
          .join("")
      );
    }

    const staged = args.includes("--stage") || args.includes("-s");

    if (
      staged &&
      checkout.unmerged === undefined &&
      args.every((arg) => arg === "--stage" || arg === "-s" || arg === "-z")
    ) {
      return ok(
        [...indexEntries(checkout, indexFile(cwd, env))]
          .toSorted(([left], [right]) => (left < right ? -1 : 1))
          .map(([name, blob]) => `100644 ${blob} 0\t${name}${end}`)
          .join("")
      );
    }

    const standard = args.includes("--exclude-standard");
    const only = args.includes("--ignored");
    const folders = args.includes("--directory");

    if (
      !(args.includes("--others") || args.includes("-o")) ||
      (only && !standard) ||
      (folders && !only) ||
      args.some((arg) => !LS_OTHERS.has(arg))
    ) {
      return unmodelled(["ls-files", ...args]);
    }

    // Without `--exclude-standard` no ignore rule applies, so ignored files show as untracked too.
    const all = workingFiles(cwd, true);
    const kept = workingFiles(cwd);
    const tracked = trees.get(indexTree(checkout, indexFile(cwd, env)));

    const wanted = (name: string) => {
      if (!standard) {
        return true;
      }

      return only ? !kept.has(name) : kept.has(name);
    };

    const listed = (name: string) =>
      tracked?.has(name) !== true && wanted(name);

    const names = folders
      ? ignoredFolders(cwd, [...all.keys()], listed)
      : [...all.keys()].filter(listed);

    return ok(
      names
        .toSorted()
        .map((name) => `${name}${end}`)
        .join("")
    );
  };

  const BOOLEANS = new Map([
    ["true", "true"],
    ["yes", "true"],
    ["on", "true"],
    ["1", "true"],
    ["false", "false"],
    ["no", "false"],
    ["off", "false"],
    ["0", "false"],
    ["", "false"],
  ]);

  // Reads `[--bool] <key>` and writes `<key> <value>`; an unset key exits 1 and prints nothing.
  const configCommand = (args: readonly string[]) => {
    const bool = args[0] === "--bool";
    const [key, value, ...extra] = bool ? args.slice(1) : args;

    if (
      key === undefined ||
      key.startsWith("-") ||
      !key.includes(".") ||
      extra.length > 0 ||
      (bool && value !== undefined)
    ) {
      return unmodelled(["config", ...args]);
    }

    const name = key.toLowerCase();

    if (value !== undefined) {
      config.set(name, value);

      return ok();
    }

    const stored = config.get(name);

    if (stored === undefined) {
      return silent(1);
    }

    if (!bool) {
      return ok(`${stored}\n`);
    }

    const normal = BOOLEANS.get(stored.toLowerCase());

    return normal === undefined
      ? fatal(`bad boolean config value '${stored}' for '${name}'`)
      : ok(`${normal}\n`);
  };

  // SECTION: history walks
  // Commits of `A..B` (or all of `B`), newest first. Merges make Git's order depend on dates, so only `--first-parent` or a linear history is modelled.
  const revList = (checkout: Checkout, args: readonly string[]) => {
    const parsed = revListOptions(args);

    if (parsed === undefined) {
      return unmodelled(["rev-list", ...args]);
    }

    const { reverse, firstParent, withParents, limit, operands } = parsed;
    const spec = operands[0] ?? "";
    const bounds = spec.split("..");

    const [from, to] = bounds.length === 2 ? bounds : [undefined, spec];
    const hide = from === undefined ? undefined : commitOf(checkout, from);
    const top = commitOf(checkout, to ?? "");

    if (top === undefined || (from !== undefined && hide === undefined)) {
      return fatal(
        `ambiguous argument '${spec}': unknown revision or path not in the working tree.`
      );
    }

    const hidden = hide === undefined ? new Set<string>() : ancestors(hide);
    const chain: string[] = [];

    for (
      let at: string | undefined = top;
      at !== undefined && !hidden.has(at);
      at = commits.get(at)?.parents[0]
    ) {
      chain.push(at);
    }

    const covered = [...ancestors(top)].filter((id) => !hidden.has(id));

    if (
      !firstParent &&
      limit !== 1 &&
      (chain.length !== covered.length ||
        covered.some((id) => (commits.get(id)?.parents.length ?? 0) > 1))
    ) {
      return unmodelled(["rev-list", ...args]);
    }

    const picked = chain.slice(0, limit);
    const ordered = reverse ? picked.toReversed() : picked;

    return ok(
      ordered
        .map((id) =>
          [id, ...(withParents ? (commits.get(id)?.parents ?? []) : [])].join(
            " "
          )
        )
        .map((line) => `${line}\n`)
        .join("")
    );
  };

  // `--contains` with one ref prefix: the first ref, by name, that reaches the commit.
  const forEachRef = (checkout: Checkout, args: readonly string[]) => {
    const [count, format, contains, commit = "", prefix = "", ...more] = args;
    const wanted = commitOf(checkout, commit);

    if (
      count !== "--count=1" ||
      format !== "--format=%(refname)" ||
      contains !== "--contains" ||
      wanted === undefined ||
      prefix.startsWith("-") ||
      prefix === "" ||
      more.length > 0
    ) {
      return unmodelled(["for-each-ref", ...args]);
    }

    const [found] = [...refs]
      .flatMap(([name, id]) =>
        name.startsWith(`${prefix}/`) && ancestors(id).has(wanted) ? [name] : []
      )
      .toSorted();

    return ok(found === undefined ? "" : `${found}\n`);
  };

  // SECTION: commits
  // The first line Git prints for a new commit; the change counts below it are left out.
  const committed = (checkout: Checkout, id: string) => {
    const [subject = ""] = (commits.get(id)?.message ?? "").split("\n");

    const branchName =
      checkout.head.ref === undefined
        ? "detached HEAD"
        : shortBranch(checkout.head.ref);

    return `[${branchName} ${id.slice(0, SHORT)}] ${subject}\n`;
  };

  const commitIndex = (
    checkout: Checkout,
    parents: readonly string[],
    message: string
  ) => {
    const id = writeCommit(indexTree(checkout, undefined), parents, message);

    advance(checkout, id);
    checkout.index = undefined;
    checkout.pick = undefined;

    return id;
  };

  const commitCommand = (checkout: Checkout, args: readonly string[]) => {
    const options = commitOptions(args);
    const head = headCommit(checkout);

    // A commit in the middle of a pick takes its author and state from the pick.
    if (options === undefined || checkout.pick !== undefined) {
      return unmodelled(["commit", ...args]);
    }

    const { amend, quiet, allowEmpty, message } = options;
    const amended = amend ? commits.get(head ?? "") : undefined;

    if (amend && amended === undefined) {
      return fatal("You have nothing to amend.");
    }

    if (!amend && !allowEmpty && checkout.index === undefined) {
      return silent(1, "nothing to commit\n");
    }

    const id = commitIndex(
      checkout,
      amended?.parents ?? (head === undefined ? [] : [head]),
      message ?? amended?.message ?? ""
    );

    return ok(quiet ? "" : committed(checkout, id));
  };

  // `log -c --format=//%H --name-only --no-renames -z` of one linear range after `--topo-order`, or of the named commits in their order after `--no-walk=unsorted`: each commit with the paths that differ from all its parents.
  const logPaths = (
    checkout: Checkout,
    revisions: readonly string[]
  ): Result => {
    const [first = "", ...more] = revisions;
    const named = first === "--no-walk=unsorted";

    if (!named && first !== "--topo-order") {
      return unmodelled(["log", ...revisions]);
    }

    let ids = more;

    if (!named) {
      const range = revList(checkout, more);

      if (range.exit !== 0) {
        return range;
      }

      ids = range.stdout.split("\n").filter(Boolean);
    }

    if (named ? ids.length === 0 : more.length !== 1) {
      return unmodelled(["log", ...revisions]);
    }

    return ok(
      ids
        .map((id) => {
          const parents = commits.get(id)?.parents;

          if (parents === undefined) {
            return unmodelled(["log", ...revisions]);
          }

          const [names = [], ...others] = (
            parents.length === 0 ? [undefined] : parents
          ).map((parent) => changed(treeOf(parent), treeOf(id)));

          const paths = names.filter((name) =>
            others.every((list) => list.includes(name))
          );

          const gap = others.length > 0 ? "\0" : "\n";

          return `//${id}\0${paths.length > 0 ? gap : ""}${paths
            .map((name) => `${name}\0`)
            .join("")}`;
        })
        .join("")
    );
  };

  // `log -1` prints the whole message or the subject of HEAD.
  const log = (checkout: Checkout, args: readonly string[]) => {
    if (args.slice(0, LOG_PATHS.length).join(" ") === LOG_PATHS.join(" ")) {
      return logPaths(checkout, args.slice(LOG_PATHS.length));
    }

    const [count, format, ...extra] = args.filter(
      (arg) => arg !== "--no-show-signature"
    );

    const message = commits.get(headCommit(checkout) ?? "")?.message;

    if (
      count !== "-1" ||
      (format !== "--format=%B" && format !== "--format=%s") ||
      extra.length > 0
    ) {
      return unmodelled(["log", ...args]);
    }

    if (message === undefined) {
      return fatal("your current branch does not have any commits yet");
    }

    const [paragraph = ""] = message.split("\n\n");

    return ok(
      format === "--format=%B"
        ? `${message}\n\n`
        : `${paragraph.replaceAll("\n", " ")}\n`
    );
  };

  // `reset --soft` moves HEAD and leaves the index and the files.
  const reset = (checkout: Checkout, args: readonly string[]) => {
    const [mode, spec, ...extra] = args;

    if (
      mode !== "--soft" ||
      spec === undefined ||
      extra.length > 0 ||
      checkout.pick !== undefined
    ) {
      return unmodelled(["reset", ...args]);
    }

    const id = commitOf(checkout, spec);

    if (id === undefined) {
      return fatal(`ambiguous argument '${spec}': unknown revision`);
    }

    const index = indexTree(checkout, undefined);

    advance(checkout, id);
    setIndex(checkout, index);

    return ok();
  };

  // `cherry-pick -x`: a path that only the pick changed takes its blob; a path both sides changed stops the pick when the changes overlap.
  // oxlint-disable-next-line eslint/complexity -- one branch per outcome of a path.
  const pick = (cwd: string, checkout: Checkout, spec: string) => {
    const argv = ["cherry-pick", "-x", spec];
    const id = commitOf(checkout, spec);
    const picked = commits.get(id ?? "");
    const head = headCommit(checkout);

    if (id === undefined || picked === undefined) {
      return fatal(`bad revision '${spec}'`);
    }

    const ours = treeOf(head);
    const base = treeOf(picked.parents[0]);
    const theirs = treeOf(id);
    const touched = changed(base, theirs);
    const working = blobsOf(workingFiles(cwd, true));

    if (
      head === undefined ||
      picked.parents.length !== 1 ||
      picked.message.includes("\n") ||
      checkout.pick !== undefined ||
      checkout.index !== undefined ||
      touched.some((name) => working.get(name) !== ours.get(name))
    ) {
      return unmodelled(argv);
    }

    const [subject = ""] = picked.message.split("\n");
    const label = `${id.slice(0, SHORT)} (${subject})`;
    const next = new Map(ours);
    const conflicts = new Map<string, string>();

    for (const name of touched) {
      const [old, mine, other] = [base, ours, theirs].map((side) =>
        side.get(name)
      );

      if (mine === old) {
        if (other === undefined) {
          next.delete(name);
        } else {
          next.set(name, other);
        }
      } else if (mine !== other) {
        const [one, two, three] = [old, mine, other].map((blob) =>
          blobs.get(blob ?? "")
        );

        const body =
          one === undefined || two === undefined || three === undefined
            ? undefined
            : conflictText([one, two, three], label);

        conflicts.set(name, body ?? unmodelled(argv));
      }
    }

    const message = `${picked.message}\n\n(cherry picked from commit ${id})`;

    writeOut(cwd, next, changed(ours, next));
    setIndex(checkout, writeTree(next));

    if (conflicts.size > 0) {
      for (const [name, body] of conflicts) {
        fs.writeFileSync(path.join(cwd, ...name.split("/")), body);
      }

      checkout.unmerged = new Set(conflicts.keys());
      checkout.pick = { commit: id, message };

      return {
        exit: 1,
        stdout: [...conflicts.keys()]
          .map(
            (name) =>
              `Auto-merging ${name}\nCONFLICT (content): Merge conflict in ${name}\n`
          )
          .join(""),
        stderr: `error: could not apply ${id.slice(0, SHORT)}... ${subject}\n`,
      };
    }

    // A pick that changes nothing stops for the user to decide.
    if (checkout.index === undefined) {
      checkout.pick = { commit: id, message };

      return {
        exit: 1,
        stdout: "nothing to commit\n",
        stderr: "The previous cherry-pick is now empty\n",
      };
    }

    return ok(committed(checkout, commitIndex(checkout, [head], message)));
  };

  const cherryPick = (
    cwd: string,
    checkout: Checkout,
    args: readonly string[]
  ) => {
    const [mode = "", spec, ...extra] = args;
    const head = headCommit(checkout);

    if (mode === "-x" && spec !== undefined && extra.length === 0) {
      return pick(cwd, checkout, spec);
    }

    if (args.length !== 1 || !["--continue", "--abort"].includes(mode)) {
      return unmodelled(["cherry-pick", ...args]);
    }

    if (checkout.pick === undefined || head === undefined) {
      return fatal("no cherry-pick or revert in progress");
    }

    if (mode === "--abort") {
      const index = indexEntries(checkout, undefined);

      const before = treeOf(head);

      writeOut(cwd, before, [
        ...new Set([...changed(before, index), ...(checkout.unmerged ?? [])]),
      ]);

      checkout.index = undefined;
      checkout.unmerged = undefined;
      checkout.pick = undefined;

      return ok();
    }

    if (checkout.unmerged !== undefined) {
      return fatal("Exiting because of an unresolved conflict.");
    }

    if (checkout.index === undefined) {
      return unmodelled(["cherry-pick", ...args]);
    }

    return ok(
      committed(checkout, commitIndex(checkout, [head], checkout.pick.message))
    );
  };

  // SECTION: worktrees
  // oxlint-disable-next-line eslint/complexity -- mirrors the three `worktree add` forms and their refusals.
  const worktreeAdd = (
    cwd: string,
    checkout: Checkout,
    args: readonly string[]
  ) => {
    const detach = args[0] === "--detach";
    const named = args[0] === "-b";
    const wanted = named ? args[1] : undefined;
    const skipped = named ? 2 : Number(detach);
    const rest = args.slice(skipped);
    const [target, start, ...extra] = rest;

    if (
      target === undefined ||
      extra.length > 0 ||
      rest.some((arg) => arg.startsWith("-")) ||
      (named && wanted === undefined)
    ) {
      return unmodelled(["worktree", "add", ...args]);
    }

    const dir = path.resolve(cwd, target);
    const base = path.basename(dir);
    const tip = commitOf(checkout, start ?? "HEAD");
    const branchRef = start === undefined ? undefined : `refs/heads/${start}`;
    let ref: string | undefined;
    let commit = tip;

    // `-b` creates a branch; a bare branch name is checked out; any other revision is checked out detached; no revision names the branch after the path.
    if (named) {
      ref = `refs/heads/${wanted}`;
    } else if (!detach && branchRef !== undefined && refs.has(branchRef)) {
      ref = branchRef;
      commit = refs.get(branchRef);
    } else if (!detach && start === undefined) {
      ref = `refs/heads/${base}`;
      commit = refs.get(ref) ?? tip;
    }

    if (commit === undefined) {
      return fatal(`invalid reference: ${start ?? "HEAD"}`);
    }

    const exists = ref !== undefined && refs.has(ref);

    const preparing = (() => {
      if (ref === undefined) {
        return `detached HEAD ${commit.slice(0, SHORT)}`;
      }

      return exists && !named
        ? `checking out '${shortBranch(ref)}'`
        : `new branch '${shortBranch(ref)}'`;
    })();

    const stderr = `Preparing worktree (${preparing})\n`;

    const refuse = (message: string, exit = 128) => ({
      exit,
      stdout: "",
      stderr: `${stderr}fatal: ${message}\n`,
    });

    if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
      return refuse(`'${posix(dir)}' already exists`);
    }

    if (named && exists) {
      return refuse(`a branch named '${wanted}' already exists`, 255);
    }

    const holder = ref === undefined ? undefined : usedBy(ref);

    if (holder !== undefined) {
      return refuse(
        `'${shortBranch(ref ?? "")}' is already used by worktree at '${holder.dir}'`
      );
    }

    if (ref !== undefined) {
      refs.set(ref, commit);
    }

    link(dir, commit, ref === undefined ? { commit } : { ref });

    const [subject] = (commits.get(commit)?.message ?? "").split("\n");

    return {
      exit: 0,
      stdout: `HEAD is now at ${commit.slice(0, SHORT)} ${subject}\n`,
      stderr,
    };
  };

  const worktreeList = () => {
    const linked = [...checkouts.values()]
      .filter((one) => one.linked)
      .toSorted((a, b) => (a.admin < b.admin ? -1 : 1));

    return ok(
      [mainCheckout(), ...linked]
        .map((one) => {
          const lines = [
            `worktree ${one.dir}`,
            `HEAD ${headCommit(one) ?? ZERO}`,
            one.head.ref === undefined ? "detached" : `branch ${one.head.ref}`,
          ];

          if (one.linked && !fs.existsSync(one.dir)) {
            lines.push("prunable gitdir file points to non-existent location");
          }

          return `${lines.join("\n")}\n\n`;
        })
        .join("")
    );
  };

  const worktreeRemove = (cwd: string, args: readonly string[]) => {
    const force = args[0] === "-f" || args[0] === "--force";
    const operands = force ? args.slice(1) : args;
    const [target, ...extra] = operands;

    if (target === undefined || target.startsWith("-") || extra.length > 0) {
      return unmodelled(["worktree", "remove", ...args]);
    }

    const dir = path.resolve(cwd, target);
    const registered = checkouts.get(keyOf(dir));

    if (registered === undefined || !registered.linked) {
      return fatal(
        registered === undefined
          ? `'${posix(dir)}' is not a working tree`
          : `'${posix(dir)}' is a main working tree`
      );
    }

    if (!force && statusText(dir, registered, "v1", "", true) !== "") {
      return fatal(
        `'${posix(dir)}' contains modified or untracked files, use --force to delete it`
      );
    }

    fs.rmSync(dir, { recursive: true, force: true });
    unlink(registered);

    return ok();
  };

  const worktree = (
    cwd: string,
    checkout: Checkout,
    args: readonly string[]
  ) => {
    const [sub, ...rest] = args;

    if (sub === "add") {
      return worktreeAdd(cwd, checkout, rest);
    }

    if (sub === "list" && rest.length === 1 && rest[0] === "--porcelain") {
      return worktreeList();
    }

    if (sub === "remove") {
      return worktreeRemove(cwd, rest);
    }

    if (sub === "prune" && rest.length === 0) {
      for (const one of checkouts.values()) {
        if (one.linked && !fs.existsSync(one.dir)) {
          unlink(one);
        }
      }

      return ok();
    }

    return unmodelled(["worktree", ...args]);
  };

  // SECTION: dispatch
  // oxlint-disable-next-line eslint/complexity -- one case per modelled command.
  const execute = (
    cwd: string,
    env: NodeJS.ProcessEnv | undefined,
    args: readonly string[]
  ): Result => {
    // An editor that accepts the message as it is changes nothing here.
    const [command = "", ...rest] =
      args[0] === "-c" && args[1] === "core.editor=true" ? args.slice(2) : args;

    const checkout = checkoutOf(cwd);

    if (checkout === undefined) {
      return fatal(
        "not a git repository (or any of the parent directories): .git"
      );
    }

    switch (command) {
      case "rev-parse": {
        return revParse(checkout, rest);
      }

      case "status": {
        return statusCommand(cwd, checkout, rest);
      }

      case "ls-files": {
        return lsFiles(cwd, checkout, env, rest);
      }

      case "add": {
        return add(cwd, checkout, rest, indexFile(cwd, env));
      }

      case "update-index": {
        return updateIndex(rest, indexFile(cwd, env));
      }

      case "diff-files": {
        return diffFiles(cwd, checkout, rest, indexFile(cwd, env));
      }

      case "config": {
        return configCommand(rest);
      }

      case "rev-list": {
        return revList(checkout, rest);
      }

      case "for-each-ref": {
        return forEachRef(checkout, rest);
      }

      case "diff": {
        return diff(cwd, checkout, env, rest);
      }

      case "diff-tree": {
        return diffTree(rest);
      }

      case "commit": {
        return commitCommand(checkout, rest);
      }

      case "log": {
        return log(checkout, rest);
      }

      case "reset": {
        return reset(checkout, rest);
      }

      case "cherry-pick": {
        return cherryPick(cwd, checkout, rest);
      }

      case "commit-tree": {
        return commitTree(checkout, rest);
      }

      case "update-ref": {
        return updateRef(checkout, rest);
      }

      case "show-ref": {
        return showRef(rest);
      }

      case "symbolic-ref": {
        return symbolicRef(checkout, rest);
      }

      case "branch": {
        return branch(checkout, rest);
      }

      case "merge-base": {
        return mergeBase(checkout, rest);
      }

      case "cat-file": {
        return catFile(checkout, rest);
      }

      case "show": {
        return show(checkout, rest);
      }

      case "read-tree": {
        return readTree(cwd, checkout, rest, indexFile(cwd, env));
      }

      case "write-tree": {
        return rest.length === 0
          ? writeTreeCommand(checkout, indexFile(cwd, env))
          : unmodelled(args);
      }

      case "ls-tree": {
        return lsTree(checkout, rest);
      }

      case "worktree": {
        return worktree(cwd, checkout, rest);
      }

      default: {
        return unmodelled(args);
      }
    }
  };

  const run: CliDeps["run"] = async (argv, { cwd, env }) => {
    const args = argv.slice(1).filter((arg) => arg !== "--no-optional-locks");
    const fault = faults.find((one) => one.times > 0 && one.match(args, cwd));

    if (fault !== undefined) {
      fault.times -= 1;

      return fault.result;
    }

    return execute(cwd, env, args);
  };

  const init = (cwd: string, branchName = "main") => {
    fs.mkdirSync(cwd, { recursive: true });

    return register(cwd, { ref: `refs/heads/${branchName}` }, false);
  };

  return {
    run,
    /**
     * Makes the next `times` runs whose Git arguments (without the leading `git` and `--no-optional-locks`) satisfy
     * `match` end with `result` and change nothing; model state stays the oracle for every other run.
     */
    fail: (
      match: Fault["match"],
      result: { exit?: number; stdout?: string; stderr?: string },
      times = Number.POSITIVE_INFINITY
    ) => {
      faults.push({
        match,
        times,
        result: {
          exit: result.exit ?? 1,
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
        },
      });
    },
    /** Registers an empty repository whose checkout is `cwd`, on an unborn `branch`. */
    init,
    /** Commits the working tree of `cwd` on top of its HEAD and moves HEAD (or its branch); returns the commit id. */
    commit: (cwd: string, message = "") => {
      const checkout = checkoutOf(cwd) ?? init(cwd);
      const parent = headCommit(checkout);

      const id = writeCommit(
        snapshot(cwd),
        parent === undefined ? [] : [parent],
        message
      );

      advance(checkout, id);
      checkout.index = undefined;
      checkout.unmerged = undefined;
      checkout.pick = undefined;

      return id;
    },
    /** Checks `commit` out into a new detached checkout at `cwd`, as `git worktree add --detach` does. */
    worktree: (cwd: string, commit: string) => {
      link(cwd, commit, { commit });
    },
  };
};
