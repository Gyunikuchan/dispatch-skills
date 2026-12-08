import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { main as entryMain } from "../../skills/dispatch/scripts/dispatch.ts";
import type { JsonValue } from "../../skills/dispatch/scripts/lib/config.ts";
import { generateSkillHashes } from "../../skills/dispatch/scripts/lib/integrity.ts";
import { initSession } from "../../skills/dispatch/scripts/lib/session.ts";
import { nodeDeps } from "../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  arrayOf,
  defined,
  isBoolean,
  isString,
  maybe,
  narrow,
  nullable,
  objectWith,
} from "./helpers/json.ts";

const parseJsonValue: (text: string) => JsonValue = JSON.parse;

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

const reply = objectWith({
  ok: isBoolean,
  summary: isString,
  path: maybe(nullable(isString)),
  commit: maybe(isString),
  inventory: maybe(isString),
  reason: maybe(isString),
});

const doctorReply = objectWith({
  doctor: objectWith({
    ok: isBoolean,
    integrity: objectWith({ status: isString }),
    config: objectWith({ path: isString, problems: arrayOf(isString) }),
  }),
});

const git = (cwd: string, args: string[], input?: string) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    windowsHide: true,
    ...(input !== undefined && { input }),
  }).trim();

const gitBytes = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, windowsHide: true });

const write = (root: string, relative: string, text: string) => {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/** Commits a minimal skill whose manifest matches its files, unless `stale` leaves the manifest behind. */
const commitSkill = (repo: string, marker: string, stale = false) => {
  const skill = path.join(repo, SKILL);
  write(repo, `${SKILL}/SKILL.md`, `# Skill ${marker}\n`);
  write(repo, `${SKILL}/scripts/package.json`, '{"type":"module"}\n');
  write(
    repo,
    `${SKILL}/scripts/dispatch.ts`,
    `export const id = "${marker}";\n`
  );
  write(repo, `${SKILL}/references/guide.md`, `# Guide ${marker}\n`);
  write(repo, `${SKILL}/config.jsonc`, CONFIG);

  if (!stale) {
    write(
      repo,
      `${SKILL}/skill-hashes.json`,
      `${JSON.stringify(generateSkillHashes(skill))}\n`
    );
  }

  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", marker]);

  return git(repo, ["rev-parse", "HEAD"]);
};

const makeRepo = (prefix: string) => {
  const repo = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  );

  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Fixture"]);
  git(repo, ["config", "user.email", "fixture@example.invalid"]);
  git(repo, ["config", "core.autocrlf", "false"]);

  write(repo, ".gitignore", `.scratch/\n${SKILL}/config.local.jsonc\n`);

  return repo;
};

const fixture = (marker = "first") => {
  const repo = makeRepo("controller-capture-");
  const head = commitSkill(repo, marker);

  const session = initSession({
    repositoryRoot: repo,
    sessionId: "capture-1",
    sessionTitle: "Capture",
    objective: "Capture",
    now: new Date("2026-01-02T03:04:05Z"),
  }).path;

  const lines: string[] = [];

  const deps = {
    ...nodeDeps(),
    cwd: () => repo,
    stdout: (line: string) => {
      lines.push(line);
    },
  };

  const capture = async (extra: string[] = [], sessionDir = session) => {
    lines.length = 0;

    const exit = await entryMain(
      [
        "session",
        "controller-capture",
        "--session-dir",
        sessionDir,
        ...(extra.includes("--host") ? [] : ["--host", "codex"]),
        ...extra,
      ],
      deps
    );

    const value = parseJsonValue(defined(lines.at(-1)));

    return { exit, out: narrow(value, reply), value };
  };

  const controller = path.join(session, "controller");

  const leftovers = () =>
    fs.existsSync(controller) ? fs.readdirSync(controller) : [];

  return { repo, head, session, capture, controller, leftovers };
};

const filesUnder = (root: string) =>
  fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path
        .relative(root, path.join(entry.parentPath, entry.name))
        .replaceAll("\\", "/")
    )
    .toSorted();

/** Every blob of the commit's skill tree, with the bytes Git stores for it. */
const treeBlobs = (repo: string, commit: string) =>
  git(repo, ["ls-tree", "-r", `${commit}:${SKILL}`])
    .split(/\r?\n/u)
    .map((line) => {
      const [info = "", file = ""] = line.split("\t");

      return {
        file,
        bytes: gitBytes(repo, [
          "cat-file",
          "blob",
          defined(info.split(" ")[2]),
        ]),
      };
    });

const cleanup = (...dirs: string[]) => {
  for (const dir of dirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
};

const refuse = async (
  f: ReturnType<typeof fixture>,
  extra: string[] = [],
  pattern?: RegExp
) => {
  const { exit, out } = await f.capture(extra);
  assert.notEqual(exit, 0);
  assert.equal(out.ok, false);

  if (pattern !== undefined) {
    assert.match(out.summary, pattern);
  }

  assert.deepEqual(f.leftovers(), []);
};

describe("session controller-capture", () => {
  it("copies the committed skill tree byte for byte with a matching inventory and a passing doctor", async () => {
    const f = fixture();

    try {
      const { exit, out, value } = await f.capture();
      assert.equal(exit, 0, JSON.stringify(value));
      const destination = path.join(f.controller, f.head);
      assert.equal(out.path, destination);
      assert.equal(out.commit, f.head);
      assert.equal(
        out.inventory,
        path.join(f.controller, `inventory-${f.head}.json`)
      );

      const blobs = treeBlobs(f.repo, f.head);

      assert.deepEqual(
        filesUnder(destination),
        blobs.map(({ file }) => file).toSorted()
      );

      for (const { file, bytes } of blobs) {
        assert.ok(
          bytes.equals(fs.readFileSync(path.join(destination, file))),
          file
        );
      }

      assert.deepEqual(
        parseJsonValue(fs.readFileSync(defined(out.inventory), "utf-8")),
        generateSkillHashes(destination)
      );

      const { doctor } = narrow(value, doctorReply);
      assert.equal(doctor.ok, true);
      assert.equal(doctor.integrity.status, "ok");
      assert.equal(doctor.config.path, path.join(destination, "config.jsonc"));
      assert.deepEqual(f.leftovers().toSorted(), [
        f.head,
        `inventory-${f.head}.json`,
      ]);
    } finally {
      cleanup(f.repo);
    }
  });

  it("captures an older ref beside a later one", async () => {
    const f = fixture("first");

    try {
      const second = commitSkill(f.repo, "second");
      const older = await f.capture(["--ref", f.head]);
      const newer = await f.capture();
      assert.equal(older.exit, 0, JSON.stringify(older.value));
      assert.equal(newer.exit, 0, JSON.stringify(newer.value));
      assert.equal(older.out.commit, f.head);
      assert.equal(newer.out.commit, second);

      assert.match(
        fs.readFileSync(
          path.join(f.controller, f.head, "scripts/dispatch.ts"),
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
      cleanup(f.repo);
    }
  });

  it("copies an ignored active config for doctor and keeps the committed bytes of a dirty tracked config", async () => {
    const f = fixture();

    try {
      write(f.repo, `${SKILL}/config.local.jsonc`, `// local\n${LOCAL_CONFIG}`);
      write(f.repo, `${SKILL}/config.jsonc`, `${CONFIG}\n// dirty\n`);

      const { exit, out, value } = await f.capture();
      assert.equal(exit, 0, JSON.stringify(value));
      const destination = defined(out.path);

      assert.equal(
        fs.readFileSync(path.join(destination, "config.local.jsonc"), "utf-8"),
        `// local\n${LOCAL_CONFIG}`
      );

      assert.equal(
        fs.readFileSync(path.join(destination, "config.jsonc"), "utf-8"),
        CONFIG
      );

      assert.equal(
        narrow(value, doctorReply).doctor.config.path,
        path.join(destination, "config.local.jsonc")
      );

      assert.equal(
        Object.keys(generateSkillHashes(destination)).includes(
          "config.local.jsonc"
        ),
        false
      );
    } finally {
      cleanup(f.repo);
    }
  });

  it("never copies a dirty tracked config over the committed one", async () => {
    const f = fixture();

    try {
      write(f.repo, `${SKILL}/config.jsonc`, `${CONFIG}\n// dirty\n`);

      const { exit, out, value } = await f.capture();
      assert.equal(exit, 0, JSON.stringify(value));

      assert.equal(
        fs.readFileSync(path.join(defined(out.path), "config.jsonc"), "utf-8"),
        CONFIG
      );
    } finally {
      cleanup(f.repo);
    }
  });

  describe("refusals leave no destination and no inventory", () => {
    it("rejects a ref that resolves to no commit", async () => {
      const f = fixture();

      try {
        await refuse(f, ["--ref", "no-such-ref"], /no-such-ref/u);
        await refuse(f, ["--ref", "-x"], /-x/u);
      } finally {
        cleanup(f.repo);
      }
    });

    it("keeps an existing non-empty destination untouched", async () => {
      const f = fixture();

      try {
        const marker = path.join(f.controller, f.head, "keep.txt");
        write(f.controller, `${f.head}/keep.txt`, "mine");
        const { exit, out } = await f.capture();
        assert.notEqual(exit, 0);
        assert.match(out.summary, /already exists/u);
        assert.equal(fs.readFileSync(marker, "utf-8"), "mine");
        assert.deepEqual(f.leftovers(), [f.head]);
      } finally {
        cleanup(f.repo);
      }
    });

    it("rejects a tree entry that is not a regular file", async () => {
      const f = fixture();

      try {
        const blob = git(f.repo, ["hash-object", "-w", "--stdin"], "SKILL.md");

        git(f.repo, [
          "update-index",
          "--add",
          "--cacheinfo",
          `120000,${blob},${SKILL}/scripts/link`,
        ]);

        git(f.repo, ["commit", "-qm", "link"]);
        await refuse(f, [], /link/u);
      } finally {
        cleanup(f.repo);
      }
    });

    it("rejects a copy whose manifest no longer matches its files", async () => {
      const f = fixture();

      try {
        write(f.repo, `${SKILL}/references/guide.md`, "# Changed\n");
        git(f.repo, ["add", "-A"]);
        git(f.repo, ["commit", "-qm", "stale manifest"]);
        await refuse(f, [], /integrity/u);
      } finally {
        cleanup(f.repo);
      }
    });

    it("rejects a copy whose doctor fails", async () => {
      const f = fixture();

      try {
        // The committed config holds no entry for this host.
        await refuse(f, ["--host", "claude"], /Doctor refused.*claude/u);
      } finally {
        cleanup(f.repo);
      }
    });

    it("rejects an invalid ignored config", async () => {
      const f = fixture();

      try {
        write(f.repo, `${SKILL}/config.local.jsonc`, "{ not json");
        await refuse(f, [], /config/u);
      } finally {
        cleanup(f.repo);
      }
    });

    it("rejects a session directory that belongs to another repository", async () => {
      const f = fixture();
      const other = makeRepo("controller-capture-other-");

      try {
        commitSkill(other, "other");

        const foreign = initSession({
          repositoryRoot: other,
          sessionId: "foreign",
          sessionTitle: "Foreign",
          objective: "Foreign",
          now: new Date("2026-01-02T03:04:05Z"),
        }).path;

        const { exit, out } = await f.capture([], foreign);
        assert.notEqual(exit, 0);
        assert.match(out.summary, /different repository/u);
        assert.equal(fs.existsSync(path.join(foreign, "controller")), false);
        assert.deepEqual(f.leftovers(), []);
      } finally {
        cleanup(f.repo, other);
      }
    });

    it("rejects a controller folder that links outside the session", async () => {
      const f = fixture();
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "capture-out-"));

      try {
        fs.symlinkSync(outside, f.controller, "junction");
        const { exit, out } = await f.capture();
        assert.notEqual(exit, 0);
        assert.match(out.summary, /escapes session/u);
        assert.deepEqual(fs.readdirSync(outside), []);
      } finally {
        fs.rmSync(f.controller, { recursive: true, force: true });
        cleanup(f.repo, outside);
      }
    });
  });
});
