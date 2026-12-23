import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { main as entryMain } from "../../../skills/dispatch/scripts/dispatch.ts";
import { generateSkillHashes } from "../../../skills/dispatch/scripts/lib/integrity.ts";
import {
  anything,
  defined,
  narrow,
  parseJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { patchManifest } from "./helpers/session.ts";

const HEAD = "a".repeat(40);

/** A session whose Git answers only the commit lookup; capture refusals must precede every other Git call. */
const captureFixture = (memory = false) => {
  const f = sessionFixture({ memory });
  fs.mkdirSync(path.join(f.root, ".git"));
  const gitCalls: string[][] = [];

  const deps = {
    ...f.deps,
    cwd: () => f.root,
    run: async (argv: string[]) => {
      await Promise.resolve();
      gitCalls.push(argv);

      if (argv[1] === "rev-parse") {
        return { exit: 0, stdout: `${HEAD}\n`, stderr: "" };
      }

      throw new Error(`Unscripted Git call: ${argv.join(" ")}`);
    },
  };

  const capture = async () => {
    f.lines.length = 0;

    const exit = await entryMain(
      [
        "session",
        "controller-capture",
        "--session-dir",
        f.session,
        "--host",
        "codex",
      ],
      deps
    );

    return { exit, out: f.output() };
  };

  return {
    ...f,
    controller: path.join(f.session, "controller"),
    gitCalls,
    capture,
  };
};

describe("session controller-capture refuses before any copy", () => {
  it("keeps an existing non-empty destination untouched", async () => {
    const f = captureFixture();

    try {
      const marker = path.join(f.controller, HEAD, "keep.txt");
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, "mine");

      const { exit, out } = await f.capture();

      assert.equal(exit, 2);
      assert.equal(out.reason, "fault");
      assert.match(out.summary, /already exists/u);
      assert.equal(fs.readFileSync(marker, "utf-8"), "mine");
      assert.deepEqual(fs.readdirSync(f.controller), [HEAD]);
    } finally {
      f.cleanup();
    }
  });

  it("rejects a controller folder that links outside the session", async () => {
    const f = captureFixture();
    const outside = path.join(f.root, "outside");

    try {
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, f.controller, "junction");

      const { exit, out } = await f.capture();

      assert.equal(exit, 2);
      assert.equal(out.reason, "fault");
      assert.match(out.summary, /escapes session/u);
      assert.deepEqual(fs.readdirSync(outside), []);
    } finally {
      fs.rmSync(f.controller, { recursive: true, force: true });
      f.cleanup();
    }
  });

  it("rejects a session directory that belongs to another repository", async () => {
    const f = captureFixture(true);

    try {
      const other = path.join(f.root, "other-repository");
      fs.mkdirSync(other);
      patchManifest(f.session, {
        repositoryRoot: fs.realpathSync.native(other),
      });

      const { exit, out } = await f.capture();

      assert.equal(exit, 2);
      assert.equal(out.reason, "fault");
      assert.match(out.summary, /different repository/u);
      assert.equal(fs.existsSync(f.controller), false);
      assert.deepEqual(f.gitCalls, []);
    } finally {
      f.cleanup();
    }
  });
});

// SECTION: capture logic over a modelled repository

const SKILL = "skills/dispatch";

const CONFIG = JSON.stringify({
  reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
  utility: { codex: { model: "reader", "context-limit": 300_000 } },
  coding: {
    codex: {
      low: { model: "small", effort: "low" },
      high: { model: "large", effort: "max" },
    },
  },
});

const LOCAL_CONFIG = CONFIG.replace('"reader"', '"local-reader"');

interface Entry {
  mode: string;
  bytes: Buffer;
}

const ok = (stdout = "") => ({ exit: 0, stdout, stderr: "" });

/** The repository state the capture reads from Git: commits as skill trees, a HEAD pointer, ignored paths and the tree each temporary index holds. */
const modelRepo = () => {
  const commits = new Map<string, Map<string, Entry>>();
  const ignored = new Set<string>();
  const indexes = new Map<string, Map<string, Entry>>();
  let head: string | undefined;

  const run = async (
    argv: string[],
    options: { cwd: string; env?: NodeJS.ProcessEnv }
  ) => {
    await Promise.resolve();
    const [, ...args] = argv;
    const rest = args[0] === "-c" ? args.slice(2) : args;
    const [command = "", ...operands] = rest;

    if (command === "rev-parse") {
      const revision = defined(operands.at(-1)).replace(/\^\{commit\}$/u, "");

      if (revision.startsWith("-")) {
        return { exit: 129, stdout: "", stderr: `usage: ${revision}` };
      }

      const commit = revision === "HEAD" ? head : revision;

      return commit !== undefined && commits.has(commit)
        ? ok(`${commit}\n`)
        : { exit: 1, stdout: "", stderr: "" };
    }

    if (command === "check-ignore") {
      return {
        exit: ignored.has(defined(operands.at(-1))) ? 0 : 1,
        stdout: "",
        stderr: "",
      };
    }

    const [commit = "", subtree = ""] = (operands.at(-1) ?? "").split(":");
    const prefix = `${subtree}/`;

    const tree = new Map(
      [...(commits.get(commit) ?? [])].flatMap(([file, entry]) =>
        file.startsWith(prefix)
          ? [[file.slice(prefix.length), entry] as const]
          : []
      )
    );

    const indexFile = options.env?.["GIT_INDEX_FILE"];

    if (command === "ls-tree") {
      return ok(
        [...tree]
          .map(
            ([file, { mode }]) => `${mode} blob ${"0".repeat(40)}\t${file}\0`
          )
          .join("")
      );
    }

    if (command === "read-tree") {
      indexes.set(defined(indexFile), tree);

      return ok();
    }

    if (command === "checkout-index") {
      const target = defined(
        args.find((arg) => arg.startsWith("--prefix="))
      ).slice("--prefix=".length);

      for (const [file, { bytes }] of defined(
        indexes.get(defined(indexFile))
      )) {
        fs.mkdirSync(path.dirname(path.join(target, file)), {
          recursive: true,
        });
        fs.writeFileSync(path.join(target, file), bytes);
      }

      return ok();
    }

    throw new Error(`Unmodelled Git call: ${argv.join(" ")}`);
  };

  /** Commits a skill whose manifest matches its files, unless `stale` leaves it behind; `extra` adds entries such as a link. */
  const commit = (
    marker: string,
    {
      stale = false,
      extra = {},
    }: { stale?: boolean; extra?: Record<string, Entry> } = {}
  ) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "capture-skill-"));

    try {
      for (const [file, body] of Object.entries({
        "SKILL.md": `# Skill ${marker}\n`,
        "scripts/package.json": '{"type":"module"}\n',
        "scripts/dispatch.ts": `export const id = "${marker}";\n`,
        "references/guide.md": `# Guide ${marker}\n`,
        "config.jsonc": CONFIG,
      })) {
        fs.mkdirSync(path.dirname(path.join(scratch, file)), {
          recursive: true,
        });
        fs.writeFileSync(path.join(scratch, file), body);
      }

      if (!stale) {
        fs.writeFileSync(
          path.join(scratch, "skill-hashes.json"),
          `${JSON.stringify(generateSkillHashes(scratch))}\n`
        );
      }

      const tree = new Map<string, Entry>(
        fs
          .readdirSync(scratch, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => {
            const file = path.join(entry.parentPath, entry.name);

            return [
              `${SKILL}/${path.relative(scratch, file).replaceAll("\\", "/")}`,
              { mode: "100644", bytes: fs.readFileSync(file) },
            ];
          })
      );

      for (const [file, entry] of Object.entries(extra)) {
        tree.set(`${SKILL}/${file}`, entry);
      }

      const id = (commits.size + 1).toString(16).padStart(40, "0");

      commits.set(id, tree);
      head = id;

      return id;
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  };

  return { run, commit, ignored };
};

const modelFixture = () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  const repo = modelRepo();
  const deps = { ...f.deps, cwd: () => f.root, run: repo.run };

  const capture = async (extra: string[] = []) => {
    f.lines.length = 0;

    const exit = await entryMain(
      [
        "session",
        "controller-capture",
        "--session-dir",
        f.session,
        ...(extra.includes("--host") ? [] : ["--host", "codex"]),
        ...extra,
      ],
      deps
    );

    return {
      exit,
      out: f.output(),
      value: parseJson(defined(f.lines.at(-1)), anything),
    };
  };

  const controller = path.join(f.session, "controller");

  const leftovers = () =>
    fs.existsSync(controller) ? fs.readdirSync(controller) : [];

  const refuse = async (extra: string[], pattern: RegExp, reason: string) => {
    const { exit, out } = await capture(extra);

    assert.notEqual(exit, 0);
    assert.equal(out.ok, false);
    assert.equal(out.reason, reason);
    assert.match(out.summary, pattern);
    assert.deepEqual(leftovers(), []);
  };

  const writeConfig = (name: string, body: string) => {
    const file = path.join(f.root, SKILL, name);

    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };

  return { ...f, ...repo, capture, controller, leftovers, refuse, writeConfig };
};

describe("session controller-capture over a modelled repository", () => {
  it("copies the committed tree with a matching inventory and a passing doctor", async () => {
    const f = modelFixture();

    try {
      const head = f.commit("first");

      // A dirty tracked config is not ignored, so the committed bytes stay.
      f.writeConfig("config.jsonc", `${CONFIG}\n// dirty\n`);

      const { exit, out, value } = await f.capture();

      assert.equal(exit, 0, JSON.stringify(out));
      assert.equal(narrow(value, withFields({ commit: text })).commit, head);

      const destination = path.join(f.controller, head);

      assert.equal(out.path, destination);
      assert.equal(
        fs.readFileSync(path.join(destination, "config.jsonc"), "utf-8"),
        CONFIG
      );
      assert.deepEqual(
        JSON.parse(
          fs.readFileSync(
            path.join(f.controller, `inventory-${head}.json`),
            "utf-8"
          )
        ),
        generateSkillHashes(destination)
      );
      assert.deepEqual(f.leftovers().toSorted(), [
        head,
        `inventory-${head}.json`,
      ]);
    } finally {
      f.cleanup();
    }
  });

  it("captures an older ref beside a later one", async () => {
    const f = modelFixture();

    try {
      const first = f.commit("first");
      const second = f.commit("second");
      const older = await f.capture(["--ref", first]);
      const newer = await f.capture();

      assert.equal(older.exit, 0, JSON.stringify(older.out));
      assert.equal(newer.exit, 0, JSON.stringify(newer.out));
      assert.equal(
        narrow(older.value, withFields({ commit: text })).commit,
        first
      );
      assert.equal(
        narrow(newer.value, withFields({ commit: text })).commit,
        second
      );
      assert.match(
        fs.readFileSync(
          path.join(f.controller, first, "scripts/dispatch.ts"),
          "utf-8"
        ),
        /"first"/u
      );
      assert.match(
        fs.readFileSync(
          path.join(f.controller, second, "scripts/dispatch.ts"),
          "utf-8"
        ),
        /"second"/u
      );
    } finally {
      f.cleanup();
    }
  });

  it("refuses a ref that resolves to no commit and a ref that reads as a Git option", async () => {
    const f = modelFixture();

    try {
      f.commit("first");
      await f.refuse(["--ref", "no-such-ref"], /no-such-ref/u, "invalid-input");
      await f.refuse(["--ref", "-x"], /-x/u, "invalid-input");
    } finally {
      f.cleanup();
    }
  });

  it("refuses a tree entry that is not a regular file", async () => {
    const f = modelFixture();

    try {
      f.commit("first", {
        extra: {
          "scripts/link": { mode: "120000", bytes: Buffer.from("SKILL.md") },
        },
      });
      await f.refuse([], /non-regular entry \(mode 120000\).*link/u, "fault");
    } finally {
      f.cleanup();
    }
  });

  it("refuses a copy whose doctor fails or whose manifest no longer matches its files", async () => {
    const f = modelFixture();

    try {
      f.commit("first");
      // The committed config holds no entry for this host.
      await f.refuse(["--host", "claude"], /Doctor refused.*claude/u, "fault");

      f.commit("second", { stale: true });
      await f.refuse([], /Doctor refused.*integrity/u, "fault");
    } finally {
      f.cleanup();
    }
  });

  it("refuses an invalid ignored config", async () => {
    const f = modelFixture();

    try {
      f.commit("first");
      f.writeConfig("config.local.jsonc", "{ not json");
      f.ignored.add(`${SKILL}/config.local.jsonc`);
      await f.refuse([], /config\.local\.jsonc/u, "fault");
    } finally {
      f.cleanup();
    }
  });

  it("copies an ignored active config for doctor and keeps it out of the inventory", async () => {
    const f = modelFixture();

    try {
      const head = f.commit("first");

      f.writeConfig("config.local.jsonc", `// local\n${LOCAL_CONFIG}`);
      f.ignored.add(`${SKILL}/config.local.jsonc`);

      const { exit, out, value } = await f.capture();

      assert.equal(exit, 0, JSON.stringify(out));

      const destination = path.join(f.controller, head);

      assert.equal(
        fs.readFileSync(path.join(destination, "config.local.jsonc"), "utf-8"),
        `// local\n${LOCAL_CONFIG}`
      );
      assert.equal(
        narrow(
          value,
          withFields({
            doctor: withFields({ config: withFields({ path: text }) }),
          })
        ).doctor.config.path,
        path.join(destination, "config.local.jsonc")
      );
      assert.doesNotMatch(
        fs.readFileSync(
          path.join(f.controller, `inventory-${head}.json`),
          "utf-8"
        ),
        /config\.local\.jsonc/u
      );
    } finally {
      f.cleanup();
    }
  });
});
