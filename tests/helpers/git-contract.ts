// One table of Git scenarios that runs against both `git-model` (unit tier) and real `git` (e2e tier), so the model cannot drift from the behaviour the toolkit relies on.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { escapeRegExp } from "../../skills/dispatch/scripts/lib/escape-regexp.ts";

// SECTION: types
export interface GitResult {
  exit: number;
  stdout: string;
  stderr: string;
}

export interface GitDriver {
  /** Absolute directory of this scenario, with forward slashes. */
  root: string;
  /** An empty repository whose checkout is `dir`, on the unborn branch `main`; `ignored` lists root paths its ignore rules cover. */
  init: (dir: string, ignored: readonly string[]) => Promise<void> | void;
  /** Commits the whole working tree of `dir` on top of its HEAD, and returns the commit id. */
  commit: (dir: string, message: string) => Promise<string> | string;
  /** Runs `git <args>` in `cwd`; `env` adds to the scenario environment. */
  run: (
    args: string[],
    options: { cwd: string; env: Record<string, string> }
  ) => Promise<GitResult> | GitResult;
}

/**
 * A Git command and what it must give. Paths are relative to the scenario root, and `main` is the first checkout.
 * Placeholders: `<name>` is an object id; the first use binds it to the output, so later uses must equal that id and
 * two names never share one id. `<name:7>` is its first seven digits. `<@dir>` is the absolute path of `dir`.
 */
interface GitStep {
  git: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  /** Defaults to 0. */
  exit?: number;
  /** The whole stdout; omit it to leave stdout unchecked. */
  stdout?: string;
  /** Whether Git writes diagnostics; defaults to "text" for a non-zero exit and "empty" otherwise. */
  stderr?: "empty" | "text";
}

export type Step =
  | GitStep
  | { write: string; content: string }
  | { remove: string }
  /** Commits the working tree of `main` on top of its HEAD; `as` binds the new commit id. */
  | { commit: string; as: string }
  /** A file under the root holds `content`, whose placeholders are known by then, or is absent when `content` is null. */
  | { file: string; content: string | null };

export interface Scenario {
  name: string;
  /** Paths under `main` (a file or a directory, from its root) that the repository ignores. */
  ignored?: readonly string[];
  steps: readonly Step[];
}

// SECTION: placeholders
// Splitting on it yields [literal, name, digits, literal, name, digits, ..., literal].
const PLACEHOLDER = /<(?<name>@?[A-Za-z][\w./-]*)(?::(?<digits>\d+))?>/u;
const ID = "[0-9a-f]{40}";

const parts = (template: string) => template.split(PLACEHOLDER);

const run = async (scenario: Scenario, driver: GitDriver) => {
  const bound = new Map<string, string>();

  const bind = (name: string, id: string, where: string) => {
    const known = bound.get(name);

    if (known !== undefined) {
      assert.equal(id, known, `${where}: <${name}> changed`);

      return;
    }

    for (const [other, value] of bound) {
      assert.notEqual(
        id,
        value,
        `${where}: <${name}> and <${other}> are one id`
      );
    }

    bound.set(name, id);
  };

  const dir = (name: string) => `${driver.root}/${name}`;

  const known = (name: string, digits: string | undefined, where: string) => {
    const id = bound.get(name);

    assert.notEqual(id, undefined, `${where}: <${name}> is not bound yet`);

    return digits === undefined
      ? (id ?? "")
      : (id ?? "").slice(0, Number(digits));
  };

  const expand = (template: string, where: string) =>
    parts(template)
      .map((part, at) => {
        if (at % 3 !== 1) {
          return at % 3 === 0 ? part : "";
        }

        return part.startsWith("@")
          ? dir(part.slice(1))
          : known(part, parts(template)[at + 1], where);
      })
      .join("");

  const match = (template: string, actual: string, where: string) => {
    const pieces = parts(template);
    const captures: string[] = [];
    let pattern = "";

    for (let at = 0; at < pieces.length; at += 3) {
      pattern += escapeRegExp(pieces[at] ?? "");
      const name = pieces[at + 1];

      if (name === undefined) {
        continue;
      }

      if (name.startsWith("@")) {
        pattern += escapeRegExp(dir(name.slice(1)));
      } else if (bound.has(name) || pieces[at + 2] !== undefined) {
        pattern += escapeRegExp(known(name, pieces[at + 2], where));
      } else {
        captures.push(name);
        pattern += `(${ID})`;
      }
    }

    const found = new RegExp(`^${pattern}$`, "u").exec(actual);

    assert.notEqual(
      found,
      null,
      `${where}: stdout ${JSON.stringify(actual)} does not match ${JSON.stringify(template)}`
    );

    for (const [at, name] of captures.entries()) {
      bind(name, found?.[at + 1] ?? "", where);
    }
  };

  await driver.init(dir("main"), scenario.ignored ?? []);

  for (const [index, step] of scenario.steps.entries()) {
    const where = `${scenario.name}, step ${index}`;

    if ("write" in step) {
      const file = dir(step.write);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, step.content);
    } else if ("remove" in step) {
      fs.rmSync(dir(step.remove), { recursive: true, force: true });
    } else if ("commit" in step) {
      const head = await driver.commit(dir("main"), step.commit);

      bind(step.as, head, where);
    } else if ("file" in step) {
      const file = dir(step.file);

      if (step.content === null) {
        assert.equal(
          fs.existsSync(file),
          false,
          `${where}: ${step.file} exists`
        );
      } else {
        assert.equal(
          fs.readFileSync(file, "utf-8"),
          expand(step.content, where),
          where
        );
      }
    } else {
      const args = step.git.map((arg) => expand(arg, where));

      const env = Object.fromEntries(
        Object.entries(step.env ?? {}).map(([key, value]) => [
          key,
          expand(value, where),
        ])
      );

      const result = await driver.run(args, {
        cwd: dir(step.cwd ?? "main"),
        env,
      });

      const label = `${where}: git ${args.join(" ")}`;
      const exit = step.exit ?? 0;

      assert.equal(
        result.exit,
        exit,
        `${label}: exit ${result.exit}, want ${exit}; stderr ${JSON.stringify(result.stderr)}`
      );

      const stderr = step.stderr ?? (exit === 0 ? "empty" : "text");

      assert.equal(
        result.stderr === "" ? "empty" : "text",
        stderr,
        `${label}: stderr ${JSON.stringify(result.stderr)}`
      );

      if (step.stdout !== undefined) {
        match(step.stdout, result.stdout, label);
      }
    }
  }
};

export const runScenario = run;

// SECTION: scenario table
const ZERO = "0".repeat(40);

const ABSENT = "1".repeat(40);
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const HELLO_BLOB = "ce013625030ba8dba906f756967f9e9ca394464a";

// The temporary index file scenarios build under `scratch`, outside the checkout.
const TEMP = { GIT_INDEX_FILE: "<@scratch/index>" };

const git = (
  args: readonly string[],
  expected: Omit<GitStep, "git"> = {}
): GitStep => ({ git: args, ...expected });

const write = (file: string, content: string): Step => ({
  write: `main/${file}`,
  content,
});

const commit = (as: string, message: string): Step => ({
  commit: message,
  as,
});

const fails = (exit: number, stdout?: string): Omit<GitStep, "git"> =>
  stdout === undefined ? { exit } : { exit, stdout };

const no = (exit = 1): Omit<GitStep, "git"> => ({
  exit,
  stdout: "",
  stderr: "empty",
});

const twoCommits: readonly Step[] = [
  write("a.txt", "one\n"),
  commit("c1", "one"),
  write("a.txt", "two\n"),
  write("b.txt", "bee\n"),
  commit("c2", "two"),
];

const threeCommits: readonly Step[] = [
  ...twoCommits,
  write("c.txt", "sea\n"),
  commit("c3", "three"),
];

const LOG_PATHS = [
  "--no-show-signature",
  "-c",
  "--format=//%H",
  "--name-only",
  "--no-renames",
  "-z",
];

// Real Git's patch of the packet scenario below.
const PACKET_PATCH = [
  "diff --git a/a.txt b/a.txt\n",
  "index 5626abf..1946f04 100644\n",
  "--- a/a.txt\n",
  "+++ b/a.txt\n",
  "@@ -1 +1,2 @@\n",
  "-one\n",
  "+two\n",
  "+three\n",
  "diff --git a/bin.dat b/bin.dat\n",
  "new file mode 100644\n",
  "index 0000000..1a23e4b\n",
  "Binary files /dev/null and b/bin.dat differ\n",
  "diff --git a/code.ts b/code.ts\n",
  "index 11e4775..e038cb3 100644\n",
  "--- a/code.ts\n",
  "+++ b/code.ts\n",
  "@@ -3,5 +3,5 @@ function f() {\n",
  "   2;\n",
  "   3;\n",
  "   4;\n",
  "-  old;\n",
  "+  new;\n",
  " }\n",
  "diff --git a/empty.txt b/empty.txt\n",
  "new file mode 100644\n",
  "index 0000000..e69de29\n",
  "diff --git a/gone.txt b/gone.txt\n",
  "deleted file mode 100644\n",
  "index 286c5f5..0000000\n",
  "--- a/gone.txt\n",
  "+++ /dev/null\n",
  "@@ -1 +0,0 @@\n",
  "-gone\n",
  "diff --git a/moved.txt b/moved.txt\n",
  "deleted file mode 100644\n",
  "index 5494772..0000000\n",
  "--- a/moved.txt\n",
  "+++ /dev/null\n",
  "@@ -1 +0,0 @@\n",
  "-moved\n",
  "diff --git a/skip/s.txt b/skip/s.txt\n",
  "index b478595..6766ad0 100644\n",
  "--- a/skip/s.txt\n",
  "+++ b/skip/s.txt\n",
  "@@ -1 +1 @@\n",
  "-s\n",
  "+s two\n",
  "diff --git a/sp ace.txt b/sp ace.txt\n",
  "index e32b0df..b8196b3 100644\n",
  "--- a/sp ace.txt\t\n",
  "+++ b/sp ace.txt\t\n",
  "@@ -1 +1 @@\n",
  "-end\n",
  "\\ No newline at end of file\n",
  "+end two\n",
  "\\ No newline at end of file\n",
  "diff --git a/to.txt b/to.txt\n",
  "new file mode 100644\n",
  "index 0000000..5494772\n",
  "--- /dev/null\n",
  "+++ b/to.txt\n",
  "@@ -0,0 +1 @@\n",
  "+moved\n",
].join("");

const REF_HOLDING = [
  "for-each-ref",
  "--count=1",
  "--format=%(refname)",
  "--contains",
];

export const scenarios: readonly Scenario[] = [
  {
    name: "revisions resolve and peel",
    steps: [
      ...twoCommits,
      git(["rev-parse", "HEAD"], { stdout: "<c2>\n" }),
      git(["rev-parse", "main", "refs/heads/main"], {
        stdout: "<c2>\n<c2>\n",
      }),
      git(["rev-parse", "HEAD^"], { stdout: "<c1>\n" }),
      git(["rev-parse", "HEAD~1", "HEAD~0"], { stdout: "<c1>\n<c2>\n" }),
      git(["rev-parse", "HEAD^0", "HEAD^{commit}"], {
        stdout: "<c2>\n<c2>\n",
      }),
      git(["rev-parse", "HEAD^{tree}", "HEAD"], {
        stdout: "<t2>\n<c2>\n",
      }),
      git(["rev-parse", "<c1>^{tree}", "<t2>^{tree}"], {
        stdout: "<t1>\n<t2>\n",
      }),
      git(["rev-parse", "<c2:7>"], { stdout: "<c2>\n" }),
      git(["rev-parse", "HEAD", "--abbrev-ref", "HEAD"], {
        stdout: "<c2>\nmain\n",
      }),
      git(["rev-parse", "--abbrev-ref", "HEAD"], { stdout: "main\n" }),
      git(["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], {
        stdout: "<c2>\n",
      }),
      // A full id is echoed whether or not the object exists, until it is peeled.
      git(["rev-parse", "--verify", ABSENT], { stdout: `${ABSENT}\n` }),
      git(["rev-parse", "--verify", `${ABSENT}^{commit}`], fails(128, "")),
      git(["rev-parse", "--verify", "nope"], fails(128, "")),
      git(["rev-parse", "--verify", "--quiet", "nope"], no()),
      git(
        [
          "rev-parse",
          "--verify",
          "--quiet",
          "--end-of-options",
          "nope^{commit}",
        ],
        no()
      ),
      git(
        [
          "rev-parse",
          "--verify",
          "--quiet",
          "--end-of-options",
          "<t1>^{commit}",
        ],
        { exit: 1, stdout: "", stderr: "text" }
      ),
      git(["rev-parse", "<c1>^{tree}", "HEAD^2"], fails(128, "<t1>\nHEAD^2\n")),
      git(["rev-parse", "HEAD~2"], fails(128, "HEAD~2\n")),
      git(["rev-parse", "nope"], fails(128, "nope\n")),
    ],
  },
  {
    name: "an unborn branch has a name and no commit",
    steps: [
      write("a.txt", "one\n"),
      git(["rev-parse", "HEAD"], fails(128, "HEAD\n")),
      git(["rev-parse", "--verify", "HEAD"], fails(128, "")),
      git(["rev-parse", "--verify", "--quiet", "HEAD"], no()),
      git(["symbolic-ref", "HEAD"], { stdout: "refs/heads/main\n" }),
      git(["symbolic-ref", "--quiet", "--short", "HEAD"], {
        stdout: "main\n",
      }),
      git(["branch", "--show-current"], { stdout: "main\n" }),
      git(["write-tree"], { stdout: `${EMPTY_TREE}\n` }),
      git(["status", "--porcelain", "--untracked-files=all"], {
        stdout: "?? a.txt\n",
      }),
      git(["show-ref"], no()),
      git(["worktree", "list", "--porcelain"], {
        stdout: `worktree <@main>\nHEAD ${ZERO}\nbranch refs/heads/main\n\n`,
      }),
    ],
  },
  {
    name: "tree listings and object kinds",
    steps: [
      write("top.txt", "hello\n"),
      write("d/g.txt", "gee\n"),
      write("d/e/f.txt", "eff\n"),
      commit("c1", "one"),
      git(["ls-tree", "-r", "HEAD"], {
        stdout: `100644 blob <bf>\td/e/f.txt\n100644 blob <bg>\td/g.txt\n100644 blob ${HELLO_BLOB}\ttop.txt\n`,
      }),
      git(["ls-tree", "HEAD"], {
        stdout: `040000 tree <td>\td\n100644 blob ${HELLO_BLOB}\ttop.txt\n`,
      }),
      git(["ls-tree", "<td>"], {
        stdout: "040000 tree <te>\te\n100644 blob <bg>\tg.txt\n",
      }),
      git(["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
        stdout: "d/e/f.txt\0d/g.txt\0top.txt\0",
      }),
      git(["ls-tree", "-r", "HEAD", "--", "d"], {
        stdout: "100644 blob <bf>\td/e/f.txt\n100644 blob <bg>\td/g.txt\n",
      }),
      git(["ls-tree", "-r", "HEAD", "--", "d/g.txt", "top.txt"], {
        stdout: `100644 blob <bg>\td/g.txt\n100644 blob ${HELLO_BLOB}\ttop.txt\n`,
      }),
      git(["ls-tree", "-r", "HEAD", "--", "nothing"], { stdout: "" }),
      git(["ls-tree", "nope"], fails(128, "")),
      git(["write-tree"], { stdout: "<t1>\n" }),
      git(["rev-parse", "HEAD^{tree}"], { stdout: "<t1>\n" }),
      git(["cat-file", "-t", "HEAD"], { stdout: "commit\n" }),
      git(["cat-file", "-t", "HEAD^{tree}"], { stdout: "tree\n" }),
      git(["cat-file", "-t", "<bf>"], { stdout: "blob\n" }),
      git(["cat-file", "-e", "HEAD"], { stdout: "" }),
      git(["cat-file", "-e", ABSENT], no()),
      git(["cat-file", "-e", "nope"], fails(128, "")),
      git(["cat-file", "-t", ABSENT], fails(128, "")),
    ],
  },
  {
    name: "show prints a file as it stands at a revision",
    steps: [
      write("a.txt", "one\n"),
      write("d/g.txt", "gee\n"),
      commit("c1", "one"),
      write("a.txt", "two\n"),
      commit("c2", "two"),
      git(["show", "HEAD:a.txt"], { stdout: "two\n" }),
      git(["show", "<c1>:a.txt"], { stdout: "one\n" }),
      git(["show", "HEAD:d/g.txt"], { stdout: "gee\n" }),
      git(["show", "<c1>:missing.txt"], fails(128, "")),
      git(["cat-file", "-s", "HEAD:a.txt"], { stdout: "4\n" }),
      git(["cat-file", "-s", "<c1>:d/g.txt"], { stdout: "4\n" }),
      git(["cat-file", "-s", "<c1>:missing.txt"], fails(128, "")),
      git(["show", "nope:a.txt"], fails(128, "")),
    ],
  },
  {
    name: "blob and tree ids are Git's",
    steps: [
      write("top.txt", "hello\n"),
      write("d/g.txt", "gee\n"),
      write("d/e/f.txt", "eff\n"),
      commit("c1", "one"),
      git(["rev-parse", "HEAD^{tree}"], {
        stdout: "a3d15746a1244241689b34111bc6a7251fed4955\n",
      }),
      git(["ls-tree", "HEAD"], {
        stdout: `040000 tree 0c11571e5e5fbfab72ba5692dfc1267151d4cb24\td\n100644 blob ${HELLO_BLOB}\ttop.txt\n`,
      }),
      git(["ls-tree", "-r", "HEAD"], {
        stdout: `100644 blob 8adea077e2077066fb4f5185158112cfd8a44dc3\td/e/f.txt\n100644 blob 5dc279d69ed4353f03f1b53e299d1d9c44301abf\td/g.txt\n100644 blob ${HELLO_BLOB}\ttop.txt\n`,
      }),
    ],
  },
  {
    name: "a temporary index holds the tree last read into it",
    steps: [
      ...twoCommits,
      git(["rev-parse", "<c1>^{tree}", "<c2>^{tree}"], {
        stdout: "<t1>\n<t2>\n",
      }),
      { write: "scratch/keep", content: "" },
      git(["write-tree"], { stdout: "<t2>\n" }),
      git(["read-tree", "HEAD"]),
      git(["write-tree"], { stdout: "<t2>\n" }),
      git(["write-tree"], {
        env: { GIT_INDEX_FILE: "<@scratch/index>" },
        stdout: `${EMPTY_TREE}\n`,
      }),
      git(["read-tree", "<c1>"], {
        env: { GIT_INDEX_FILE: "<@scratch/index>" },
      }),
      git(["write-tree"], {
        env: { GIT_INDEX_FILE: "<@scratch/index>" },
        stdout: "<t1>\n",
      }),
      git(["write-tree"], { stdout: "<t2>\n" }),
      git(["read-tree", "<t2>"], {
        env: { GIT_INDEX_FILE: "<@scratch/index>" },
      }),
      git(["write-tree"], {
        env: { GIT_INDEX_FILE: "<@scratch/index>" },
        stdout: "<t2>\n",
      }),
      git(["read-tree", "nope"], {
        env: { GIT_INDEX_FILE: "<@scratch/index>" },
        exit: 128,
      }),
      git(["read-tree", ABSENT], {
        env: { GIT_INDEX_FILE: "<@scratch/index>" },
        exit: 128,
      }),
      { remove: "scratch/index" },
      git(["write-tree"], {
        env: { GIT_INDEX_FILE: "<@scratch/index>" },
        stdout: `${EMPTY_TREE}\n`,
      }),
    ],
  },
  {
    name: "commit-tree writes commits with parents and a message",
    steps: [
      ...twoCommits,
      git(["rev-parse", "<c1>^{tree}", "<c2>^{tree}"], {
        stdout: "<t1>\n<t2>\n",
      }),
      git(["commit-tree", "<t2>", "-p", "<c1>", "-m", "side"], {
        stdout: "<s>\n",
      }),
      git(["commit-tree", "<t2>", "-p", "<c1>", "-m", "side"], {
        stdout: "<s>\n",
      }),
      git(["commit-tree", "<t2>", "-p", "<c1>", "-m", "other"], {
        stdout: "<s2>\n",
      }),
      git(["commit-tree", "<t2>", "-m", "root"], { stdout: "<r>\n" }),
      git(["rev-parse", "<s>^", "<s>^{tree}"], {
        stdout: "<c1>\n<t2>\n",
      }),
      git(["rev-parse", "<r>^"], fails(128, "<r>^\n")),
      git(["commit-tree", "<t1>", "-p", "<c1>", "-p", "<c2>", "-m", "merge"], {
        stdout: "<m>\n",
      }),
      git(["rev-parse", "<m>^1", "<m>^2", "<m>~1"], {
        stdout: "<c1>\n<c2>\n<c1>\n",
      }),
      git(["rev-parse", "<m>^3"], fails(128, "<m>^3\n")),
      git(["merge-base", "--is-ancestor", "<c2>", "<m>"], no(0)),
      git(["cat-file", "-t", "<s>"], { stdout: "commit\n" }),
      git(["commit-tree", "<t1>", "-p", "nope", "-m", "x"], fails(128, "")),
      git(["commit-tree", "<c1>", "-m", "x"], fails(128, "")),
      git(["commit-tree", ABSENT, "-m", "x"], fails(128, "")),
    ],
  },
  {
    name: "update-ref moves refs under an old-value check",
    steps: [
      ...threeCommits,
      git(["rev-parse", "<c1>^{tree}"], { stdout: "<t1>\n" }),
      git(["update-ref", "refs/heads/x", "<c2>", ZERO]),
      git(["show-ref", "--verify", "refs/heads/x"], {
        stdout: "<c2> refs/heads/x\n",
      }),
      git(["update-ref", "refs/heads/x", "<c1>", ZERO], fails(128)),
      git(["update-ref", "refs/heads/x", "<c1>", "<c3>"], fails(128)),
      git(["update-ref", "refs/heads/x", "<c1>", "<c2>"]),
      git(["rev-parse", "refs/heads/x", "x"], { stdout: "<c1>\n<c1>\n" }),
      git(["update-ref", "refs/heads/x/y", "<c1>"], fails(128)),
      git(["update-ref", "refs/heads/x", "<t1>"], fails(128)),
      git(["update-ref", "refs/heads/x", ABSENT], fails(128)),
      git(["update-ref", "refs/tags/t1", "<c1>"]),
      git(["rev-parse", "t1", "refs/tags/t1"], { stdout: "<c1>\n<c1>\n" }),
      git(["update-ref", "-d", "refs/heads/x", "<c2>"], fails(1)),
      git(["rev-parse", "x"], { stdout: "<c1>\n" }),
      git(["update-ref", "-d", "refs/heads/x", "<c1>"]),
      git(["show-ref", "--verify", "--quiet", "refs/heads/x"], no()),
      git(["update-ref", "-d", "refs/heads/gone"]),
      git(["update-ref", "HEAD", "<c1>"]),
      git(["rev-parse", "main", "HEAD"], { stdout: "<c1>\n<c1>\n" }),
      git(["update-ref", "HEAD", "<c3>", "<c1>"]),
      git(["rev-parse", "main", "HEAD"], { stdout: "<c3>\n<c3>\n" }),
    ],
  },
  {
    name: "private refs under refs/dispatch",
    steps: [
      ...twoCommits,
      git(["update-ref", "refs/dispatch/launch/one", "<c1>"]),
      git(["rev-parse", "--verify", "--quiet", "refs/dispatch/launch/one"], {
        stdout: "<c1>\n",
      }),
      git(
        ["rev-parse", "--verify", "--quiet", "refs/dispatch/launch/two"],
        no()
      ),
      git(["update-ref", "refs/dispatch/launch/one", "<c2>", "<c1>"]),
      git(
        ["update-ref", "refs/dispatch/launch/one", "<c1>", "<c1>"],
        fails(128)
      ),
      git(["show-ref", "refs/dispatch/launch/one"], {
        stdout: "<c2> refs/dispatch/launch/one\n",
      }),
      git(["update-ref", "-d", "refs/dispatch/launch/one"]),
      git(
        ["rev-parse", "--verify", "--quiet", "refs/dispatch/launch/one"],
        no()
      ),
      git(["update-ref", "-d", "refs/dispatch/launch/one"]),
    ],
  },
  {
    name: "show-ref lists refs by name",
    steps: [
      ...twoCommits,
      git(["update-ref", "refs/heads/x", "<c1>"]),
      git(["update-ref", "refs/tags/t1", "<c1>"]),
      git(["show-ref"], {
        stdout: "<c2> refs/heads/main\n<c1> refs/heads/x\n<c1> refs/tags/t1\n",
      }),
      git(["show-ref", "--heads"], {
        stdout: "<c2> refs/heads/main\n<c1> refs/heads/x\n",
      }),
      git(["show-ref", "--tags"], { stdout: "<c1> refs/tags/t1\n" }),
      git(["show-ref", "x", "main"], {
        stdout: "<c2> refs/heads/main\n<c1> refs/heads/x\n",
      }),
      git(["show-ref", "heads/x"], { stdout: "<c1> refs/heads/x\n" }),
      git(["show-ref", "nope"], no()),
      git(["show-ref", "--quiet", "main"], { stdout: "", stderr: "empty" }),
      git(["show-ref", "--verify", "refs/heads/main"], {
        stdout: "<c2> refs/heads/main\n",
      }),
      git(["show-ref", "--verify", "refs/heads/main", "refs/tags/t1"], {
        stdout: "<c2> refs/heads/main\n<c1> refs/tags/t1\n",
      }),
      git(["show-ref", "--verify", "main"], fails(128, "")),
      git(["show-ref", "--verify", "--quiet", "refs/heads/nope"], no()),
      git(["show-ref", "--hash", "refs/heads/main"], { stdout: "<c2>\n" }),
      git(["show-ref", "-s", "--verify", "refs/heads/main"], {
        stdout: "<c2>\n",
      }),
    ],
  },
  {
    name: "branches and HEAD",
    steps: [
      ...twoCommits,
      git(["rev-parse", "HEAD^{tree}"], { stdout: "<t2>\n" }),
      git(["symbolic-ref", "--quiet", "--short", "HEAD"], {
        stdout: "main\n",
      }),
      git(["symbolic-ref", "HEAD"], { stdout: "refs/heads/main\n" }),
      git(["branch", "--show-current"], { stdout: "main\n" }),
      git(["branch", "y", "<c1>"]),
      git(["branch", "y", "<c2>"], fails(128, "")),
      git(["branch", "-f", "y", "<c2>"]),
      git(["rev-parse", "y"], { stdout: "<c2>\n" }),
      git(["branch", "z", "nope"], fails(128, "")),
      git(["branch", "HEAD"], fails(128, "")),
      git(["branch", "main2"]),
      git(["branch", "-d", "main2"], {
        stdout: "Deleted branch main2 (was <c2:7>).\n",
      }),
      git(["commit-tree", "<t2>", "-p", "<c1>", "-m", "side"], {
        stdout: "<s>\n",
      }),
      git(["branch", "side", "<s>"]),
      git(["branch", "-d", "side"], fails(1, "")),
      git(["branch", "-D", "side"], {
        stdout: "Deleted branch side (was <s:7>).\n",
      }),
      git(["branch", "-d", "nope"], fails(1, "")),
      git(["branch", "-d", "main"], fails(1, "")),
      git(["branch", "-D", "main"], fails(1, "")),
      git(["branch", "-f", "main", "<c1>"], fails(128, "")),
      git(["branch", "-d", "y"], {
        stdout: "Deleted branch y (was <c2:7>).\n",
      }),
      git(["symbolic-ref", "HEAD", "refs/heads/other"]),
      git(["symbolic-ref", "HEAD"], { stdout: "refs/heads/other\n" }),
      git(["branch", "--show-current"], { stdout: "other\n" }),
      git(["rev-parse", "HEAD"], fails(128, "HEAD\n")),
      git(["symbolic-ref", "HEAD", "refs/heads/main"]),
      git(["symbolic-ref", "HEAD", "other"], fails(128, "")),
      git(["worktree", "add", "--detach", "<@wd>", "<c1>"], {
        stdout: "HEAD is now at <c1:7> one\n",
        stderr: "text",
      }),
      git(["symbolic-ref", "--quiet", "--short", "HEAD"], {
        cwd: "wd",
        ...no(),
      }),
      git(["symbolic-ref", "HEAD"], { cwd: "wd", ...fails(128, "") }),
      git(["branch", "--show-current"], { cwd: "wd", stdout: "" }),
      git(["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: "wd",
        stdout: "HEAD\n",
      }),
    ],
  },
  {
    name: "merge-base and ancestry",
    steps: [
      ...threeCommits,
      git(["rev-parse", "<c1>^{tree}"], { stdout: "<t1>\n" }),
      git(["commit-tree", "<t1>", "-p", "<c1>", "-m", "side"], {
        stdout: "<s>\n",
      }),
      git(["commit-tree", "<t1>", "-m", "orphan"], { stdout: "<o>\n" }),
      git(["merge-base", "--is-ancestor", "<c1>", "<c3>"], no(0)),
      git(["merge-base", "--is-ancestor", "<c3>", "<c1>"], no()),
      git(["merge-base", "--is-ancestor", "<c1>", "<c1>"], no(0)),
      git(["merge-base", "--is-ancestor", "<s>", "<c3>"], no()),
      git(["merge-base", "--is-ancestor", "<o>", "<c3>"], no()),
      git(["merge-base", "--is-ancestor", "<c1>", "nope"], fails(128, "")),
      git(["merge-base", "<c3>", "<s>"], { stdout: "<c1>\n" }),
      git(["merge-base", "HEAD", "<s>"], { stdout: "<c1>\n" }),
      git(["merge-base", "<c1>", "<c3>"], { stdout: "<c1>\n" }),
      git(["merge-base", "<c3>", "<c1>"], { stdout: "<c1>\n" }),
      git(["merge-base", "<c3>", "<o>"], no()),
      git(["merge-base", "<c3>", "nope"], fails(128, "")),
    ],
  },
  {
    name: "worktrees register, check out and unregister",
    steps: [
      ...twoCommits,
      git(["worktree", "list", "--porcelain"], {
        stdout: "worktree <@main>\nHEAD <c2>\nbranch refs/heads/main\n\n",
      }),
      git(["worktree", "add", "--detach", "<@wd>", "<c1>"], {
        stdout: "HEAD is now at <c1:7> one\n",
        stderr: "text",
      }),
      { file: "wd/a.txt", content: "one\n" },
      { file: "wd/b.txt", content: null },
      git(["worktree", "add", "-b", "nb", "<@wnb>"], {
        stdout: "HEAD is now at <c2:7> two\n",
        stderr: "text",
      }),
      { file: "wnb/b.txt", content: "bee\n" },
      git(["worktree", "add", "<@wmain2>", "main"], fails(128, "")),
      git(["worktree", "add", "-b", "nb", "<@wnb2>"], fails(255, "")),
      git(["worktree", "add", "<@wd>", "<c2>"], fails(128, "")),
      git(["worktree", "add", "<@wnope>", "nope"], fails(128, "")),
      git(["worktree", "add", "<@wdefault>"], {
        stdout: "HEAD is now at <c2:7> two\n",
        stderr: "text",
      }),
      git(["branch", "ex2"]),
      git(["worktree", "add", "<@wex2>", "ex2"], {
        stdout: "HEAD is now at <c2:7> two\n",
        stderr: "text",
      }),
      git(["worktree", "add", "<@wex2b>", "ex2"], fails(128, "")),
      git(["worktree", "list", "--porcelain"], {
        stdout:
          "worktree <@main>\nHEAD <c2>\nbranch refs/heads/main\n\n" +
          "worktree <@wd>\nHEAD <c1>\ndetached\n\n" +
          "worktree <@wdefault>\nHEAD <c2>\nbranch refs/heads/wdefault\n\n" +
          "worktree <@wex2>\nHEAD <c2>\nbranch refs/heads/ex2\n\n" +
          "worktree <@wnb>\nHEAD <c2>\nbranch refs/heads/nb\n\n",
      }),
      git(["rev-parse", "HEAD"], { cwd: "wd", stdout: "<c1>\n" }),
      git(["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: "wnb",
        stdout: "nb\n",
      }),
      git(["symbolic-ref", "--quiet", "--short", "HEAD"], {
        cwd: "wnb",
        stdout: "nb\n",
      }),
      git(["symbolic-ref", "--quiet", "--short", "HEAD"], {
        cwd: "wd",
        ...no(),
      }),
      git(["branch", "-d", "nb"], fails(1, "")),
      git(["branch", "-D", "nb"], fails(1, "")),
      git(["branch", "-f", "nb", "<c1>"], fails(128, "")),
      git(["status", "--porcelain", "--untracked-files=all"], {
        cwd: "wex2",
        stdout: "",
      }),
      { write: "wex2/n.txt", content: "new\n" },
      git(["status", "--porcelain", "--untracked-files=all"], {
        cwd: "wex2",
        stdout: "?? n.txt\n",
      }),
      git(["status", "--porcelain", "--untracked-files=all"], { stdout: "" }),
      { write: "wnb/dirty.txt", content: "dirty\n" },
      git(["worktree", "remove", "<@wnb>"], fails(128, "")),
      { file: "wnb/dirty.txt", content: "dirty\n" },
      git(["worktree", "remove", "--force", "<@wnb>"]),
      { file: "wnb/b.txt", content: null },
      git(["worktree", "remove", "<@main>"], fails(128, "")),
      git(["worktree", "remove", "<@nowhere>"], fails(128, "")),
      git(["worktree", "remove", "<@wex2>"], fails(128, "")),
      git(["worktree", "remove", "<@wdefault>"]),
      git(["branch", "-d", "nb"], {
        stdout: "Deleted branch nb (was <c2:7>).\n",
      }),
      { remove: "wd" },
      git(["worktree", "list", "--porcelain"], {
        stdout:
          "worktree <@main>\nHEAD <c2>\nbranch refs/heads/main\n\n" +
          "worktree <@wd>\nHEAD <c1>\ndetached\n" +
          "prunable gitdir file points to non-existent location\n\n" +
          "worktree <@wex2>\nHEAD <c2>\nbranch refs/heads/ex2\n\n",
      }),
      git(["worktree", "add", "--detach", "<@wgone>", "<c1>"], {
        stdout: "HEAD is now at <c1:7> one\n",
        stderr: "text",
      }),
      { remove: "wgone" },
      git(["worktree", "remove", "--force", "<@wgone>"]),
      git(["worktree", "list", "--porcelain"], {
        stdout:
          "worktree <@main>\nHEAD <c2>\nbranch refs/heads/main\n\n" +
          "worktree <@wd>\nHEAD <c1>\ndetached\n" +
          "prunable gitdir file points to non-existent location\n\n" +
          "worktree <@wex2>\nHEAD <c2>\nbranch refs/heads/ex2\n\n",
      }),
      git(["worktree", "prune"]),
      git(["worktree", "list", "--porcelain"], {
        stdout:
          "worktree <@main>\nHEAD <c2>\nbranch refs/heads/main\n\n" +
          "worktree <@wex2>\nHEAD <c2>\nbranch refs/heads/ex2\n\n",
      }),
    ],
  },
  {
    name: "a linked worktree and the repository name each other in control files",
    steps: [
      write("a.txt", "one\n"),
      commit("c1", "one"),
      git(["worktree", "add", "-b", "nb", "<@w>"], { stderr: "text" }),
      // A second folder of the same name takes the next free entry.
      git(["worktree", "add", "--detach", "<@deep/w>", "<c1>"], {
        stderr: "text",
      }),
      { file: "w/.git", content: "gitdir: <@main/.git/worktrees/w>\n" },
      { file: "main/.git/worktrees/w/gitdir", content: "<@w/.git>\n" },
      { file: "main/.git/worktrees/w/commondir", content: "../..\n" },
      { file: "main/.git/worktrees/w/HEAD", content: "ref: refs/heads/nb\n" },
      { file: "deep/w/.git", content: "gitdir: <@main/.git/worktrees/w1>\n" },
      { file: "main/.git/worktrees/w1/gitdir", content: "<@deep/w/.git>\n" },
      { file: "main/.git/worktrees/w1/HEAD", content: "<c1>\n" },
      git(["worktree", "remove", "<@w>"]),
      { file: "main/.git/worktrees/w", content: null },
      { file: "main/.git/worktrees/w1/commondir", content: "../..\n" },
      { remove: "deep/w" },
      git(["worktree", "prune"]),
      { file: "main/.git/worktrees", content: null },
    ],
  },
  {
    name: "status, ls-files and diff read the working tree against HEAD",
    steps: [
      write("a.txt", "one\n"),
      write("d/x.txt", "ex\n"),
      write("z.txt", "zed\n"),
      commit("c1", "one"),
      git(["ls-tree", "-r", "HEAD"], {
        stdout:
          "100644 blob <ba>\ta.txt\n100644 blob <bx>\td/x.txt\n100644 blob <bz>\tz.txt\n",
      }),
      write("a.txt", "changed\n"),
      { remove: "main/d/x.txt" },
      write("new.txt", "new\n"),
      write("u/1.txt", "u1\n"),
      write("u/2.txt", "u2\n"),
      git(
        [
          "--no-optional-locks",
          "status",
          "--porcelain=v2",
          "-z",
          "-uall",
          "--no-renames",
          "--ignore-submodules=none",
        ],
        {
          stdout:
            "1 .M N... 100644 100644 100644 <ba> <ba> a.txt\0" +
            "1 .D N... 100644 100644 000000 <bx> <bx> d/x.txt\0" +
            "? new.txt\0? u/1.txt\0? u/2.txt\0",
        }
      ),
      git(["status", "--porcelain", "--untracked-files=all"], {
        stdout: " M a.txt\n D d/x.txt\n?? new.txt\n?? u/1.txt\n?? u/2.txt\n",
      }),
      git(["status", "--porcelain"], {
        stdout: " M a.txt\n D d/x.txt\n?? new.txt\n?? u/\n",
      }),
      git(["status", "--porcelain", "-z", "--untracked-files=all"], {
        stdout: " M a.txt\0 D d/x.txt\0?? new.txt\0?? u/1.txt\0?? u/2.txt\0",
      }),
      git(["ls-files", "-v"], {
        stdout: "H a.txt\nH d/x.txt\nH z.txt\n",
      }),
      git(["ls-files", "-v", "-z"], {
        stdout: "H a.txt\0H d/x.txt\0H z.txt\0",
      }),
      commit("c2", "two"),
      git(["status", "--porcelain", "--untracked-files=all"], { stdout: "" }),
      git(["diff", "--name-only", "<c1>", "<c2>"], {
        stdout: "a.txt\nd/x.txt\nnew.txt\nu/1.txt\nu/2.txt\n",
      }),
      git(["diff", "--name-only", "-z", "<c2>", "<c1>"], {
        stdout: "a.txt\0d/x.txt\0new.txt\0u/1.txt\0u/2.txt\0",
      }),
      git(["diff", "--name-only", "HEAD", "HEAD"], { stdout: "" }),
      git(["diff", "--name-only", "<c1>", "nope"], fails(128, "")),
      git(
        [
          "diff-tree",
          "--no-commit-id",
          "--name-only",
          "--no-renames",
          "-r",
          "-z",
          "<c2>",
        ],
        { stdout: "a.txt\0d/x.txt\0new.txt\0u/1.txt\0u/2.txt\0" }
      ),
    ],
  },
  {
    name: "git-common-dir and config",
    steps: [
      ...twoCommits,
      git(["worktree", "add", "--detach", "<@w>", "<c1>"], {
        stdout: "HEAD is now at <c1:7> one\n",
        stderr: "text",
      }),
      git(["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        stdout: "<@main>/.git\n",
      }),
      git(["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        cwd: "w",
        stdout: "<@main>/.git\n",
      }),
      git(["config", "--bool", "core.sparseCheckout"], no()),
      git(["config", "core.sparseCheckout"], no()),
      git(["config", "core.sparseCheckout", "true"]),
      git(["config", "--bool", "core.sparseCheckout"], { stdout: "true\n" }),
      git(["config", "--bool", "core.sparsecheckout"], {
        cwd: "w",
        stdout: "true\n",
      }),
      git(["config", "core.sparseCheckout", "off"]),
      git(["config", "--bool", "core.sparseCheckout"], { stdout: "false\n" }),
      git(["config", "core.sparseCheckout"], { stdout: "off\n" }),
      git(["config", "core.sparseCheckout", "YES"]),
      git(["config", "--bool", "core.sparseCheckout"], { stdout: "true\n" }),
      git(["config", "core.sparseCheckout", ""]),
      git(["config", "--bool", "core.sparseCheckout"], { stdout: "false\n" }),
      git(["config", "core.sparseCheckout", "maybe"]),
      git(["config", "--bool", "core.sparseCheckout"], fails(128, "")),
      git(["config", "core.sparseCheckout"], { stdout: "maybe\n" }),
    ],
  },
  {
    name: "ls-files lists untracked files with and without ignore rules",
    ignored: ["build", "log.txt"],
    steps: [
      write("a.txt", "one\n"),
      commit("c1", "one"),
      write("new.txt", "new\n"),
      write("d/n.txt", "n\n"),
      write("build/o.bin", "o\n"),
      write("log.txt", "log\n"),
      git(["ls-files", "--others", "-z"], {
        stdout: "build/o.bin\0d/n.txt\0log.txt\0new.txt\0",
      }),
      git(["ls-files", "--others", "--exclude-standard", "-z"], {
        stdout: "d/n.txt\0new.txt\0",
      }),
      git(["ls-files", "--others", "--exclude-standard"], {
        stdout: "d/n.txt\nnew.txt\n",
      }),
      git(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], {
        stdout: "build/o.bin\0log.txt\0",
      }),
      { write: "scratch/keep", content: "" },
      git(["read-tree", "HEAD"], {
        env: { GIT_INDEX_FILE: "<@scratch/index>" },
      }),
      git(["ls-files", "--others", "--exclude-standard", "-z"], {
        env: { GIT_INDEX_FILE: "<@scratch/index>" },
        stdout: "d/n.txt\0new.txt\0",
      }),
      { remove: "scratch/index" },
      git(["ls-files", "--others", "--exclude-standard", "-z"], {
        env: { GIT_INDEX_FILE: "<@scratch/index>" },
        stdout: "a.txt\0d/n.txt\0new.txt\0",
      }),
      { remove: "main/new.txt" },
      git(["ls-files", "--others", "--exclude-standard", "-z"], {
        stdout: "d/n.txt\0",
      }),
    ],
  },
  {
    name: "ls-files --directory lists a wholly ignored folder once",
    ignored: ["build", "empty", "logs/a.log", "logs/b.log", "mixed/x.tmp"],
    steps: [
      write("a.txt", "one\n"),
      commit("c1", "one"),
      write("build/o.bin", "o\n"),
      write("build/sub/p.bin", "p\n"),
      write("logs/a.log", "a\n"),
      write("logs/b.log", "b\n"),
      write("mixed/keep.txt", "k\n"),
      write("mixed/x.tmp", "x\n"),
      write("empty/gone", "g\n"),
      { remove: "main/empty/gone" },
      git(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], {
        stdout:
          "build/o.bin\0build/sub/p.bin\0logs/a.log\0logs/b.log\0mixed/x.tmp\0",
      }),
      // A folder of ignored files lists its files too; an empty ignored folder lists although the plain listing omits it.
      git(
        [
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--directory",
          "-z",
        ],
        {
          stdout:
            "build/\0empty/\0logs/\0logs/a.log\0logs/b.log\0mixed/x.tmp\0",
        }
      ),
    ],
  },
  {
    name: "diff compares trees, the working tree and the index",
    steps: [
      write("old.txt", "old\n"),
      write("a.txt", "one\n"),
      commit("c1", "one"),
      { remove: "main/old.txt" },
      write("a.txt", "two\n"),
      write("b.txt", "bee\n"),
      commit("c2", "two"),
      git(["rev-parse", "<c2>^{tree}"], { stdout: "<t2>\n" }),
      git(["diff", "--name-only", "--no-renames", "-z", "<c1>", "<t2>", "--"], {
        stdout: "a.txt\0b.txt\0old.txt\0",
      }),
      git(["diff", "--name-only", "--no-renames", "<t2>", "<c1>", "--"], {
        stdout: "a.txt\nb.txt\nold.txt\n",
      }),
      git(["diff", "--name-status", "--no-renames", "-z", "<c1>", "<c2>"], {
        stdout: "M\0a.txt\0A\0b.txt\0D\0old.txt\0",
      }),
      git(["diff", "--name-status", "--no-renames", "<c2>", "<c1>"], {
        stdout: "M\ta.txt\nD\tb.txt\nA\told.txt\n",
      }),
      git(
        [
          "diff",
          "--raw",
          "-z",
          "--no-renames",
          "--no-abbrev",
          "<c1>",
          "<c2>",
          "--",
        ],
        {
          stdout:
            ":100644 100644 <ba1> <ba2> M\0a.txt\0" +
            `:000000 100644 ${ZERO} <bb> A\0b.txt\0` +
            `:100644 000000 <bo> ${ZERO} D\0old.txt\0`,
        }
      ),
      git(["diff", "--raw", "--no-abbrev", "<c2>", "<c1>"], {
        stdout:
          ":100644 100644 <ba2> <ba1> M\ta.txt\n" +
          `:100644 000000 <bb> ${ZERO} D\tb.txt\n` +
          `:000000 100644 ${ZERO} <bo> A\told.txt\n`,
      }),
      git(["diff", "--raw", "--no-abbrev", "HEAD", "HEAD"], { stdout: "" }),
      git(["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"], {
        stdout: "",
      }),
      write("a.txt", "three\n"),
      { remove: "main/b.txt" },
      write("u.txt", "untracked\n"),
      write("old.txt", "old again\n"),
      git(["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"], {
        stdout: "a.txt\0b.txt\0",
      }),
      git(["diff", "--name-only", "--no-renames", "-z", "<c1>", "--"], {
        stdout: "a.txt\0old.txt\0",
      }),
      // A tracked file that the revision lacks shows as added.
      write("b.txt", "bee again\n"),
      git(["diff", "--name-only", "--no-renames", "-z", "<c1>", "--"], {
        stdout: "a.txt\0b.txt\0old.txt\0",
      }),
      git(
        ["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD", "--"],
        {
          stdout: "",
        }
      ),
      git(
        ["diff", "--cached", "--name-only", "--no-renames", "-z", "<c1>", "--"],
        {
          stdout: "a.txt\0b.txt\0old.txt\0",
        }
      ),
      git(["diff", "--cached", "--name-only", "--no-renames", "-z"], {
        stdout: "",
      }),
      { write: "scratch/keep", content: "" },
      git(["read-tree", "<c1>"], {
        env: { GIT_INDEX_FILE: "<@scratch/index>" },
      }),
      git(
        [
          "diff",
          "--cached",
          "--ita-visible-in-index",
          "--name-only",
          "--no-renames",
          "-z",
          "HEAD",
          "--",
        ],
        {
          env: { GIT_INDEX_FILE: "<@scratch/index>" },
          stdout: "a.txt\0b.txt\0old.txt\0",
        }
      ),
      git(
        ["diff", "--cached", "--name-only", "--no-renames", "-z", "<c1>", "--"],
        { env: { GIT_INDEX_FILE: "<@scratch/index>" }, stdout: "" }
      ),
      git(["diff", "--name-only", "<c1>", "nope", "--"], fails(128, "")),
      git(["diff", "--name-only", "nope", "--"], fails(128, "")),
    ],
  },
  {
    name: "a commit's tree and the paths changed since it, as a citation check reads them",
    steps: [
      write("keep.txt", "keep\n"),
      write("src.txt", "same\n"),
      commit("c1", "one"),
      git(["rev-parse", "--verify", "--quiet", "<c1>^{commit}"], {
        stdout: "<c1>\n",
      }),
      git(["rev-parse", "--verify", "--quiet", "<c1:7>^{commit}"], {
        stdout: "<c1>\n",
      }),
      git(["rev-parse", "--verify", "--quiet", `${ABSENT}^{commit}`], no()),
      git(["ls-tree", "-r", "--name-only", "-z", "<c1>"], {
        stdout: "keep.txt\0src.txt\0",
      }),
      git(["diff", "--name-only", "--no-renames", "-z", "<c1>", "--"], {
        stdout: "",
      }),
      // An unstaged rename lists its source only: the untracked destination is in neither Git source.
      { remove: "main/src.txt" },
      write("dst.txt", "same\n"),
      git(["diff", "--name-only", "--no-renames", "-z", "<c1>", "--"], {
        stdout: "src.txt\0",
      }),
      write("keep.txt", "edited\n"),
      git(["diff", "--name-only", "--no-renames", "-z", "<c1>", "--"], {
        stdout: "keep.txt\0src.txt\0",
      }),
      commit("c2", "two"),
      git(["ls-tree", "-r", "--name-only", "-z", "<c1>"], {
        stdout: "keep.txt\0src.txt\0",
      }),
      git(["ls-tree", "-r", "--name-only", "-z", "<c2>"], {
        stdout: "dst.txt\0keep.txt\0",
      }),
    ],
  },
  {
    name: "rev-list walks commit ranges",
    steps: [
      ...threeCommits,
      git(["rev-list", "HEAD"], { stdout: "<c3>\n<c2>\n<c1>\n" }),
      git(["rev-list", "<c1>..HEAD"], { stdout: "<c3>\n<c2>\n" }),
      git(["rev-list", "--reverse", "--first-parent", "<c1>..HEAD"], {
        stdout: "<c2>\n<c3>\n",
      }),
      git(["rev-list", "--first-parent", "<c1>..HEAD"], {
        stdout: "<c3>\n<c2>\n",
      }),
      git(["rev-list", "--parents", "<c1>..HEAD"], {
        stdout: "<c3> <c2>\n<c2> <c1>\n",
      }),
      git(["rev-list", "--parents", "-n", "1", "HEAD"], {
        stdout: "<c3> <c2>\n",
      }),
      git(["rev-list", "--parents", "-n", "1", "<c1>"], { stdout: "<c1>\n" }),
      git(["rev-list", "--reverse", "-n", "1", "<c1>..HEAD"], {
        stdout: "<c3>\n",
      }),
      git(["rev-list", "-n", "2", "HEAD"], { stdout: "<c3>\n<c2>\n" }),
      git(["rev-list", "HEAD..HEAD"], { stdout: "" }),
      git(["rev-list", "HEAD..<c1>"], { stdout: "" }),
      git(["rev-list", "nope..HEAD"], fails(128, "")),
      git(["rev-list", "HEAD..nope"], fails(128, "")),
      git(["rev-list", "nope"], fails(128, "")),
      git(["rev-parse", "<c1>^{tree}", "<c3>^{tree}"], {
        stdout: "<t1>\n<t3>\n",
      }),
      git(["commit-tree", "<t1>", "-p", "<c1>", "-m", "side"], {
        stdout: "<s>\n",
      }),
      git(["commit-tree", "<t3>", "-p", "<c3>", "-p", "<s>", "-m", "merge"], {
        stdout: "<m>\n",
      }),
      git(["update-ref", "refs/heads/main", "<m>"]),
      git(["rev-list", "--reverse", "--first-parent", "<c1>..HEAD"], {
        stdout: "<c2>\n<c3>\n<m>\n",
      }),
      git(["rev-list", "--first-parent", "<s>..<m>"], {
        stdout: "<m>\n<c3>\n<c2>\n",
      }),
      git(["rev-list", "--parents", "-n", "1", "<m>"], {
        stdout: "<m> <c3> <s>\n",
      }),
    ],
  },
  {
    name: "for-each-ref names a ref that holds a commit",
    steps: [
      ...threeCommits,
      git(["update-ref", "refs/remotes/origin/new", "<c3>"]),
      git(["update-ref", "refs/remotes/origin/main", "<c2>"]),
      git(["update-ref", "refs/remotes/origin/old", "<c1>"]),
      git([...REF_HOLDING, "<c2>", "refs/remotes"], {
        stdout: "refs/remotes/origin/main\n",
      }),
      git([...REF_HOLDING, "<c3>", "refs/remotes"], {
        stdout: "refs/remotes/origin/new\n",
      }),
      git([...REF_HOLDING, "<c3>", "refs/tags"], { stdout: "" }),
    ],
  },
  {
    name: "a temporary index follows the working tree",
    ignored: ["ign"],
    steps: [
      write("a.txt", "one\n"),
      write("b.txt", "bee\n"),
      write("d/x.txt", "ex\n"),
      commit("c1", "one"),
      { write: "scratch/keep", content: "" },
      git(["update-index", "-q", "--refresh"], { env: TEMP }),
      git(["diff-files", "--name-only", "-z"], { env: TEMP, stdout: "" }),
      git(["ls-files", "--stage"], { env: TEMP, stdout: "" }),
      git(["read-tree", "HEAD"], { env: TEMP }),
      git(["ls-files", "--stage"], {
        env: TEMP,
        stdout:
          "100644 <ba> 0\ta.txt\n100644 <bb> 0\tb.txt\n100644 <bx> 0\td/x.txt\n",
      }),
      git(["ls-files", "--stage", "-z"], {
        env: TEMP,
        stdout:
          "100644 <ba> 0\ta.txt\u0000100644 <bb> 0\tb.txt\u0000100644 <bx> 0\td/x.txt\0",
      }),
      // A fresh index has no stat data, so every entry counts as changed until it is refreshed.
      git(["diff-files", "--name-only", "-z"], {
        env: TEMP,
        stdout: "a.txt\0b.txt\0d/x.txt\0",
      }),
      git(["update-index", "-q", "--refresh"], { env: TEMP }),
      git(["diff-files", "--name-only", "-z"], { env: TEMP, stdout: "" }),
      write("a.txt", "changed\n"),
      { remove: "main/b.txt" },
      write("u.txt", "untracked\n"),
      write("ign/i.txt", "ignored\n"),
      git(["diff-files", "--name-only", "-z"], {
        env: TEMP,
        stdout: "a.txt\0b.txt\0",
      }),
      git(["diff-files", "--name-only"], {
        env: TEMP,
        stdout: "a.txt\nb.txt\n",
      }),
      git(["update-index", "-q", "--refresh"], { env: TEMP }),
      git(["diff-files", "--name-only", "-z"], {
        env: TEMP,
        stdout: "a.txt\0b.txt\0",
      }),
      // The default index stays equal to HEAD.
      git(["diff-files", "--name-only", "-z"], { stdout: "a.txt\0b.txt\0" }),
      git(["update-index", "-q", "--refresh"]),
      git(["ls-files", "--stage"], {
        stdout:
          "100644 <ba> 0\ta.txt\n100644 <bb> 0\tb.txt\n100644 <bx> 0\td/x.txt\n",
      }),
      git(["add", "-A"], { env: TEMP }),
      git(["ls-files", "--stage"], {
        env: TEMP,
        stdout:
          "100644 <ba2> 0\ta.txt\n100644 <bx> 0\td/x.txt\n100644 <bu> 0\tu.txt\n",
      }),
      git(["diff-files", "--name-only", "-z"], { env: TEMP, stdout: "" }),
      git(["write-tree"], { env: TEMP, stdout: "<tw>\n" }),
      git(["ls-tree", "-r", "<tw>"], {
        stdout:
          "100644 blob <ba2>\ta.txt\n100644 blob <bx>\td/x.txt\n100644 blob <bu>\tu.txt\n",
      }),
      git(["write-tree"], { stdout: "<t1>\n" }),
      git(["rev-parse", "HEAD^{tree}"], { stdout: "<t1>\n" }),
      git(["add", "-A"], { env: { GIT_INDEX_FILE: "<@scratch/new>" } }),
      git(["write-tree"], {
        env: { GIT_INDEX_FILE: "<@scratch/new>" },
        stdout: "<tw>\n",
      }),
      // An index that holds an older tree follows the working tree, not that tree.
      git(["read-tree", "HEAD"], { env: TEMP }),
      write("u.txt", "untracked again\n"),
      git(["add", "-A"], { env: TEMP }),
      git(["ls-files", "--stage"], {
        env: TEMP,
        stdout:
          "100644 <ba2> 0\ta.txt\n100644 <bx> 0\td/x.txt\n100644 <bu2> 0\tu.txt\n",
      }),
    ],
  },
  {
    name: "commit and add stage and record the working tree",
    ignored: ["ign"],
    steps: [
      write("a.txt", "one\n"),
      write("b.txt", "bee\n"),
      write("d/x.txt", "ex\n"),
      commit("c1", "one"),
      git(["commit", "-m", "nothing"], { exit: 1, stderr: "empty" }),
      write("a.txt", "two\n"),
      { remove: "main/b.txt" },
      write("n.txt", "new\n"),
      write("ign/i.txt", "ignored\n"),
      git(["add", "a.txt", "b.txt"]),
      git(["status", "--porcelain"], {
        stdout: "M  a.txt\nD  b.txt\n?? n.txt\n",
      }),
      git(["diff", "--name-only", "--cached", "HEAD"], {
        stdout: "a.txt\nb.txt\n",
      }),
      // The working tree is compared, whatever the index holds.
      git(["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"], {
        stdout: "a.txt\0b.txt\0",
      }),
      git(["add", "-A"]),
      write("a.txt", "three\n"),
      { remove: "main/d/x.txt" },
      git(["ls-tree", "-r", "HEAD"], {
        stdout:
          "100644 blob <a1>\ta.txt\n100644 blob <b1>\tb.txt\n100644 blob <x1>\td/x.txt\n",
      }),
      git(["ls-files", "--stage"], {
        stdout:
          "100644 <a2> 0\ta.txt\n100644 <x1> 0\td/x.txt\n100644 <n1> 0\tn.txt\n",
      }),
      git(["ls-files", "-v"], { stdout: "H a.txt\nH d/x.txt\nH n.txt\n" }),
      git(["diff-files", "--name-only"], { stdout: "a.txt\nd/x.txt\n" }),
      git(["status", "--porcelain", "--no-renames"], {
        stdout: "MM a.txt\nD  b.txt\n D d/x.txt\nA  n.txt\n",
      }),
      git(["status", "--porcelain=v2", "--no-renames"], {
        stdout:
          "1 MM N... 100644 100644 100644 <a1> <a2> a.txt\n" +
          `1 D. N... 100644 000000 000000 <b1> ${ZERO} b.txt\n` +
          "1 .D N... 100644 100644 000000 <x1> <x1> d/x.txt\n" +
          `1 A. N... 000000 100644 100644 ${ZERO} <n1> n.txt\n`,
      }),
      git(
        [
          "diff",
          "--name-only",
          "--diff-filter=D",
          "--no-renames",
          "-z",
          "HEAD",
          "--",
        ],
        { stdout: "b.txt\0d/x.txt\0" }
      ),
      git(["write-tree"], { stdout: "<t2>\n" }),
      git([
        "commit",
        "-m",
        "subject",
        "-m",
        "body one\nbody two",
        "-m",
        "T: 1",
      ]),
      git(["rev-parse", "HEAD^{tree}"], { stdout: "<t2>\n" }),
      git(["rev-parse", "HEAD^"], { stdout: "<c1>\n" }),
      git(["log", "-1", "--format=%B"], {
        stdout: "subject\n\nbody one\nbody two\n\nT: 1\n\n",
      }),
      git(["log", "-1", "--format=%s"], { stdout: "subject\n" }),
      // The commit took the index, so the later edits stay unstaged.
      git(["status", "--porcelain"], { stdout: " M a.txt\n D d/x.txt\n" }),
      git(["add", "a.txt"]),
      git(["commit", "-q", "--amend", "--no-edit"], { stdout: "" }),
      git(["rev-parse", "HEAD^"], { stdout: "<c1>\n" }),
      git(["log", "-1", "--format=%s"], { stdout: "subject\n" }),
      git(["show", "HEAD:a.txt"], { stdout: "three\n" }),
      git(["commit", "--amend", "-m", "other"]),
      git(["log", "--no-show-signature", "-1", "--format=%B"], {
        stdout: "other\n\n",
      }),
      git(["rev-parse", "HEAD"], { stdout: "<c2>\n" }),
      git(["commit", "--allow-empty", "-m", "empty"]),
      git(["rev-parse", "HEAD^"], { stdout: "<c2>\n" }),
      git(["rev-parse", "HEAD^{tree}", "HEAD^^{tree}"], {
        stdout: "<t3>\n<t3>\n",
      }),
    ],
  },
  {
    name: "reset --soft moves HEAD and keeps the index and the files",
    steps: [
      ...twoCommits,
      git(["write-tree"], { stdout: "<t2>\n" }),
      git(["reset", "--soft", "<c1>"]),
      git(["rev-parse", "HEAD"], { stdout: "<c1>\n" }),
      git(["write-tree"], { stdout: "<t2>\n" }),
      git(["status", "--porcelain"], { stdout: "M  a.txt\nA  b.txt\n" }),
      { file: "main/a.txt", content: "two\n" },
      git(["ls-files", "--others", "--exclude-standard"], { stdout: "" }),
      git(["reset", "--soft", "<c2>"]),
      git(["status", "--porcelain"], { stdout: "" }),
      git(["reset", "--soft", "nope"], fails(128, "")),
    ],
  },
  {
    name: "cherry-pick -x takes the changes of a commit onto another",
    steps: [
      write("a.txt", "one\n"),
      write("b.txt", "bee\n"),
      write("d/x.txt", "ex\n"),
      commit("c1", "one"),
      git(["worktree", "add", "--detach", "<@w>", "<c1>"], { stderr: "text" }),
      { write: "w/a.txt", content: "picked\n" },
      { write: "w/n/new.txt", content: "new\n" },
      { remove: "w/d/x.txt" },
      git(["add", "-A"], { cwd: "w" }),
      git(["commit", "-m", "work"], { cwd: "w" }),
      git(["rev-parse", "HEAD"], { cwd: "w", stdout: "<w1>\n" }),
      write("b.txt", "changed\n"),
      commit("c2", "two"),
      git(["cherry-pick", "-x", "<w1>"]),
      git(["rev-parse", "HEAD^"], { stdout: "<c2>\n" }),
      git(["log", "-1", "--format=%B"], {
        stdout: "work\n\n(cherry picked from commit <w1>)\n\n",
      }),
      git(["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"], no()),
      git(["status", "--porcelain"], { stdout: "" }),
      { file: "main/a.txt", content: "picked\n" },
      { file: "main/b.txt", content: "changed\n" },
      { file: "main/n/new.txt", content: "new\n" },
      { file: "main/d/x.txt", content: null },
      { file: "main/d", content: null },
      git(["cherry-pick", "--continue"], fails(128, "")),
      git(["cherry-pick", "--abort"], fails(128, "")),
      // A commit whose changes HEAD already holds stops the pick.
      git(["rev-parse", "HEAD"], { stdout: "<c3>\n" }),
      git(["cherry-pick", "-x", "<w1>"], { exit: 1 }),
      git(
        ["diff", "--name-only", "--diff-filter=U", "--no-renames", "-z", "--"],
        { stdout: "" }
      ),
      git(["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"], {
        stdout: "<w1>\n",
      }),
      git(["cherry-pick", "--abort"]),
      git(["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"], no()),
      git(["rev-parse", "HEAD"], { stdout: "<c3>\n" }),
    ],
  },
  {
    name: "a conflicting cherry-pick stops, continues once resolved or aborts",
    steps: [
      write("a.txt", "one\n"),
      write("b.txt", "bee\n"),
      write("c.txt", "sea\n"),
      commit("c1", "one"),
      git(["worktree", "add", "--detach", "<@w>", "<c1>"], { stderr: "text" }),
      { write: "w/a.txt", content: "theirs\n" },
      { write: "w/b.txt", content: "picked\n" },
      { write: "w/new.txt", content: "new\n" },
      git(["add", "-A"], { cwd: "w" }),
      git(["commit", "-m", "work"], { cwd: "w" }),
      git(["rev-parse", "HEAD"], { cwd: "w", stdout: "<w1>\n" }),
      write("a.txt", "ours\n"),
      commit("c2", "two"),
      git(["cherry-pick", "-x", "<w1>"], { exit: 1 }),
      git(["rev-parse", "HEAD"], { stdout: "<c2>\n" }),
      git(["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"], {
        stdout: "<w1>\n",
      }),
      git(
        ["diff", "--name-only", "--diff-filter=U", "--no-renames", "-z", "--"],
        {
          stdout: "a.txt\0",
        }
      ),
      git(["status", "--porcelain"], {
        stdout: "UU a.txt\nM  b.txt\nA  new.txt\n",
      }),
      git(["write-tree"], fails(128, "")),
      git(["cherry-pick", "--continue"], fails(128)),
      git(["cherry-pick", "--abort"]),
      git(["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"], no()),
      git(
        ["diff", "--name-only", "--diff-filter=U", "--no-renames", "-z", "--"],
        { stdout: "" }
      ),
      git(["status", "--porcelain"], { stdout: "" }),
      git(["rev-parse", "HEAD"], { stdout: "<c2>\n" }),
      { file: "main/a.txt", content: "ours\n" },
      { file: "main/b.txt", content: "bee\n" },
      { file: "main/new.txt", content: null },
      git(["cherry-pick", "-x", "<w1>"], { exit: 1 }),
      write("a.txt", "resolved\n"),
      git(["add", "a.txt"]),
      git(
        ["diff", "--name-only", "--diff-filter=U", "--no-renames", "-z", "--"],
        { stdout: "" }
      ),
      git(["write-tree"], { stdout: "<merged>\n" }),
      git(["add", "-A"]),
      git(["-c", "core.editor=true", "cherry-pick", "--continue"], {
        env: { GIT_EDITOR: "true" },
      }),
      git(["rev-parse", "HEAD^"], { stdout: "<c2>\n" }),
      git(["rev-parse", "HEAD^{tree}"], { stdout: "<merged>\n" }),
      git(["log", "-1", "--format=%B"], {
        stdout: "work\n\n(cherry picked from commit <w1>)\n\n",
      }),
      git(["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"], no()),
      git(["status", "--porcelain"], { stdout: "" }),
      git(["show", "HEAD:new.txt"], { stdout: "new\n" }),
    ],
  },
  {
    name: "a cherry-pick conflict marks both sides in the file",
    steps: [
      write("a.txt", "top\none\nend\n"),
      commit("c1", "one"),
      git(["worktree", "add", "--detach", "<@w>", "<c1>"], { stderr: "text" }),
      { write: "w/a.txt", content: "top\ntheirs\nmore\nend\n" },
      git(["add", "-A"], { cwd: "w" }),
      git(["commit", "-m", "work"], { cwd: "w" }),
      git(["rev-parse", "HEAD"], { cwd: "w", stdout: "<w1>\n" }),
      write("a.txt", "top\nours\nend\n"),
      commit("c2", "two"),
      git(["cherry-pick", "-x", "<w1>"], { exit: 1 }),
      git(["add", "a.txt"]),
      git(["-c", "core.editor=true", "cherry-pick", "--continue"], {
        env: { GIT_EDITOR: "true" },
      }),
      git(["show", "HEAD:a.txt"], {
        stdout:
          "top\n<<<<<<< HEAD\nours\n=======\ntheirs\nmore\n>>>>>>> <w1:7> (work)\nend\n",
      }),
    ],
  },
  {
    name: "worktree add checks out the files of the commit",
    steps: [
      write("a.txt", "one\n"),
      write("d/x.txt", "ex\n"),
      commit("c1", "one"),
      write("d/x.txt", "ex two\n"),
      write("d/y.txt", "why\n"),
      commit("c2", "two"),
      git(["worktree", "add", "-b", "nb", "<@w1>", "<c1>"], {
        stdout: "HEAD is now at <c1:7> one\n",
        stderr: "text",
      }),
      { file: "w1/d/x.txt", content: "ex\n" },
      { file: "w1/d/y.txt", content: null },
      git(["worktree", "add", "<@w2>"], {
        stdout: "HEAD is now at <c2:7> two\n",
        stderr: "text",
      }),
      { file: "w2/d/y.txt", content: "why\n" },
      git(["worktree", "add", "--detach", "<@w3>", "<c1>"], {
        stdout: "HEAD is now at <c1:7> one\n",
        stderr: "text",
      }),
      { file: "w3/a.txt", content: "one\n" },
      git(["ls-files", "--others", "--exclude-standard", "-z"], {
        cwd: "w1",
        stdout: "",
      }),
      git(["diff-files", "--name-only", "-z"], { cwd: "w1", stdout: "" }),
    ],
  },
  {
    name: "diff answers the name, count and patch calls of the review packet",
    steps: [
      write("a.txt", "one\n"),
      write("code.ts", "function f() {\n  1;\n  2;\n  3;\n  4;\n  old;\n}\n"),
      write("d/x.txt", "ex\n"),
      write("gone.txt", "gone\n"),
      write("moved.txt", "moved\n"),
      write("skip/s.txt", "s\n"),
      write("sp ace.txt", "end"),
      commit("c1", "one"),
      write("a.txt", "two\nthree\n"),
      write("code.ts", "function f() {\n  1;\n  2;\n  3;\n  4;\n  new;\n}\n"),
      write("d/x.txt", "ex two\n"),
      { remove: "main/gone.txt" },
      { remove: "main/moved.txt" },
      write("to.txt", "moved\n"),
      write("skip/s.txt", "s two\n"),
      write("sp ace.txt", "end two"),
      commit("c2", "two"),
      write("bin.dat", "a\0b\n"),
      write("empty.txt", ""),
      commit("c3", "three"),
      git(["diff", "--name-status", "-z", "-M", "-l0", "<c1>", "<c2>"], {
        stdout:
          "M\0a.txt\0M\0code.ts\0M\0d/x.txt\0D\0gone.txt\0M\0skip/s.txt\0M\0sp ace.txt\0R100\0moved.txt\0to.txt\0",
      }),
      git(["diff", "--name-status", "-z", "-M", "-l0", "<c2>", "<c3>"], {
        stdout: "A\0bin.dat\0A\0empty.txt\0",
      }),
      git(
        ["diff", "--name-status", "-z", "-M", "-l0", "<c1>", "nope"],
        fails(128, "")
      ),
      git(
        [
          "diff",
          "--numstat",
          "-z",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          "<c1>",
          "<c3>",
          "--",
          ".",
          ":(exclude,literal)skip",
          ":(exclude,glob)sp?ace.txt",
        ],
        {
          stdout:
            "2\t1\ta.txt\0-\t-\tbin.dat\u00001\t1\tcode.ts\u00001\t1\td/x.txt\u00000\t0\tempty.txt\u00000\t1\tgone.txt\u00000\t1\tmoved.txt\u00001\t0\tto.txt\0",
        }
      ),
      git(
        [
          "diff",
          "--submodule=short",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          "<c1>",
          "<c3>",
          "--",
          ".",
          ":(exclude,literal)d/x.txt",
        ],
        { stdout: PACKET_PATCH }
      ),
    ],
  },
  {
    name: "diff limits the count and patch calls to literal paths",
    steps: [
      write("a.txt", "one\n"),
      write("b[1].txt", "one\n"),
      write("b1.txt", "one\n"),
      write("d", "file\n"),
      commit("c1", "one"),
      write("a.txt", "two\n"),
      write("b[1].txt", "two\n"),
      write("b1.txt", "two\n"),
      { remove: "main/d" },
      write("d/x.txt", "below\n"),
      commit("c2", "two"),
      git(
        [
          "diff",
          "--numstat",
          "-z",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          "<c1>",
          "<c2>",
          "--",
          ":(literal)a.txt",
          ":(literal)b[1].txt",
          ":(literal)d",
          ":(literal)gone.txt",
        ],
        {
          stdout:
            "1\t1\ta.txt\u00001\t1\tb[1].txt\u00000\t1\td\u00001\t0\td/x.txt\0",
        }
      ),
      git(
        [
          "diff",
          "--submodule=short",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          "<c1>",
          "<c2>",
          "--",
          ":(literal)a.txt",
          ":(literal)d",
          ":(exclude,literal)d",
        ],
        {
          stdout:
            "diff --git a/a.txt b/a.txt\nindex 5626abf..f719efd 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n",
        }
      ),
    ],
  },
  {
    name: "log lists the paths of each commit, and those of a merge that differ from all its parents",
    steps: [
      write("a.txt", "one\n"),
      write("b.txt", "one\n"),
      commit("c1", "one"),
      write("b.txt", "side\n"),
      commit("s", "side"),
      git(["update-ref", "refs/heads/main", "<c1>"]),
      write("b.txt", "one\n"),
      write("a.txt", "two\n"),
      write("n.txt", "new\n"),
      commit("c2", "two"),
      git(["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "empty"], {
        stdout: "<e>\n",
      }),
      git(["log", ...LOG_PATHS, "--topo-order", "<c1>..<e>"], {
        stdout: "//<e>\0//<c2>\0\na.txt\0n.txt\0",
      }),
      git(["log", ...LOG_PATHS, "--topo-order", "<e>..<e>"], { stdout: "" }),
      write("b.txt", "side\n"),
      write("a.txt", "merged\n"),
      commit("t", "content of the merge"),
      git(
        ["commit-tree", "<t>^{tree}", "-p", "<c2>", "-p", "<s>", "-m", "merge"],
        { stdout: "<m>\n" }
      ),
      git(["log", ...LOG_PATHS, "--no-walk=unsorted", "<c1>", "<m>"], {
        stdout: "//<c1>\0\na.txt\0b.txt\0//<m>\0\0a.txt\0",
      }),
      git(["log", ...LOG_PATHS, "--no-walk=unsorted", "<m>", "<c1>"], {
        stdout: "//<m>\0\0a.txt\0//<c1>\0\na.txt\0b.txt\0",
      }),
    ],
  },
];
