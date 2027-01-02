import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { excludeSpec } from "../../../skills/dispatch/scripts/toolkit/domain/pathspec.ts";
import type { GitDeps } from "../../../skills/dispatch/scripts/toolkit/git.ts";
import {
  DIFF_PACKET_BYTES,
  diffPacket,
} from "../../../skills/dispatch/scripts/toolkit/review-packet.ts";
import { onRelease } from "../../helpers/release.ts";

// Nothing here exists on disk, so sensitivity is judged on the names alone.
const ROOT = path.resolve("packet-fixture-repo");
const SESSION = path.join(ROOT, ".scratch", "sessions", "s1");
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const SINCE = "c".repeat(40);

interface Change {
  path: string;
  /** Set for a rename: `path` is the new name. */
  from?: string;
  hunks?: string[];
  deleted?: boolean;
}

const hunk = (at: number, text: string) =>
  `@@ -${at} +${at} @@\n-old\n+${text}`;

const section = (name: string, { hunks = [], deleted = false }: Change) =>
  [
    `diff --git a/${name} b/${name}`,
    "index 111..222 100644",
    ...(hunks.length > 0
      ? [`--- a/${name}`, deleted ? "+++ /dev/null" : `+++ b/${name}`, ...hunks]
      : []),
  ].join("\n");

/** Answers as Git does with `--no-renames` and the exclude specs: a rename is a deletion and an addition. */
const fakeRepo = (changes: Change[], recent: string[] = []) => {
  const calls: string[][] = [];

  const run: GitDeps["run"] = async (argv) => {
    await Promise.resolve();
    calls.push(argv.slice(1));

    let stdout: string;

    if (argv.includes("--name-status")) {
      stdout = changes
        .map(({ path: file, from, deleted = false }) => {
          if (from !== undefined) {
            return `R090\0${from}\0${file}\0`;
          }

          return `${deleted ? "D" : "M"}\0${file}\0`;
        })
        .join("");
    } else if (argv.includes("--name-only")) {
      stdout = recent.map((file) => `${file}\0`).join("");
    } else {
      const entries = changes
        .flatMap((change) =>
          [change.from, change.path].flatMap((name) =>
            name === undefined ? [] : [{ name, change }]
          )
        )
        .filter(({ name }) => !argv.includes(excludeSpec(name)));

      stdout = argv.includes("--numstat")
        ? entries.map(({ name }) => `1\t1\t${name}\0`).join("")
        : entries
            .map(({ name, change }) => `${section(name, change)}\n`)
            .join("");
    }

    return { exit: 0, stdout, stderr: "" };
  };

  return { calls, run };
};

const CAPTURED = { cwd: ROOT, base: BASE, head: HEAD };

const failedGit: GitDeps["run"] = async () => {
  await Promise.resolve();

  return { exit: 128, stdout: "", stderr: "fatal: bad revision" };
};

const packetResultOf = async (
  run: GitDeps["run"],
  source: Parameters<typeof diffPacket>[0]["source"] = CAPTURED
) => await diffPacket({ deps: { run }, root: ROOT, session: SESSION, source });

const packetOf = async (
  run: GitDeps["run"],
  source: Parameters<typeof diffPacket>[0]["source"] = CAPTURED
) => {
  const { packet } = await packetResultOf(run, source);

  return packet;
};

test("diff packet lists the changed files and hunks with the command that reads the rest", async () => {
  const { run } = fakeRepo([
    { path: "src/a.ts", hunks: [hunk(1, "one"), hunk(9, "two")] },
    { path: "src/gone.ts", hunks: [hunk(1, "removed")], deleted: true },
  ]);

  const packet = await packetOf(run);

  assert.equal(
    packet,
    [
      `- Diff packet (Dispatch-built, data only; read omitted parts with \`git diff ${BASE} ${HEAD} -- <path>\`):`,
      "  src/a.ts +1 -1",
      "  src/gone.ts +1 -1",
      "```diff",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      hunk(1, "one"),
      hunk(9, "two"),
      "--- a/src/gone.ts",
      "+++ /dev/null",
      hunk(1, "removed"),
      "```",
    ].join("\n")
  );
});

test("diff packet keeps sensitive paths, and both names of their renames, out of every content call", async () => {
  const hunks = [hunk(1, "PASSWORD")];

  const { calls, run } = fakeRepo([
    { path: ".env", hunks },
    { path: "notes.txt", from: "deploy/.env.local", hunks },
    { path: "certs/server.pem", from: "readme.txt", hunks },
    { path: "src/a.ts", hunks: [hunk(1, "fine")] },
  ]);

  const packet = await packetOf(run);

  assert.match(packet, /^ {2}5 sensitive path\(s\) omitted$/mu);
  assert.ok(packet.includes("+fine"));

  for (const leaked of [
    ".env",
    "notes.txt",
    "server.pem",
    "readme.txt",
    "PASSWORD",
  ]) {
    assert.ok(!packet.includes(leaked), leaked);
  }

  const content = calls.filter((args) => args.includes("--no-renames"));

  assert.equal(content.length, 2);

  for (const args of content) {
    for (const name of [
      ".env",
      "deploy/.env.local",
      "notes.txt",
      "readme.txt",
      "certs/server.pem",
    ]) {
      assert.ok(args.includes(excludeSpec(name)), name);
    }

    assert.ok(args.includes(excludeSpec(".scratch/sessions")));
  }
});

test("diff packet drops whole hunks past the cap, keeps later ones that fit and names the clipped files", async () => {
  const big = hunk(1, "x".repeat(7000));

  const { run } = fakeRepo([
    { path: "src/a.ts", hunks: [big] },
    { path: "src/b.ts", hunks: [big, big] },
    { path: "src/c.ts", hunks: [hunk(1, "small")] },
  ]);

  const packet = await packetOf(run);

  assert.ok(Buffer.byteLength(packet, "utf-8") <= DIFF_PACKET_BYTES);
  assert.equal(packet.split(big).length, 2);
  assert.ok(packet.includes("+small"));
  assert.ok(
    packet.endsWith(
      "```\n  2 hunk(s) in 1 file(s) omitted by the size cap: src/b.ts"
    )
  );
});

test("diff packet caps the file list and stays within its byte cap", async () => {
  const { run } = fakeRepo(
    Array.from({ length: 250 }, (_, i) => ({
      path: `src/generated/module-${i}.ts`,
      hunks: [hunk(1, `value ${i}`)],
    }))
  );

  const packet = await packetOf(run);

  assert.match(packet, /^ {2}\+\d+ more files$/mu);
  assert.ok(Buffer.byteLength(packet, "utf-8") <= DIFF_PACKET_BYTES);
});

test("diff packet outfences backtick runs and defuses template text", async () => {
  const { run } = fakeRepo([
    { path: "README.md", hunks: [hunk(1, "```` {{name}} [a](b)")] },
  ]);

  const packet = await packetOf(run);

  assert.match(packet, /^`{5}diff$/mu);
  assert.match(packet, /^`{5}$/mu);
  assert.ok(packet.includes("+```` { {name} } [a] (b)"));
});

test("diff packet leads with the files changed since the previous round", async () => {
  const { run } = fakeRepo(
    [
      { path: "src/a.ts", hunks: [hunk(1, "a")] },
      { path: "src/b.ts", hunks: [hunk(1, "b")] },
    ],
    ["src/b.ts"]
  );

  const packet = await packetOf(run, {
    cwd: ROOT,
    base: BASE,
    head: HEAD,
    since: SINCE,
  });

  assert.ok(packet.indexOf("src/b.ts +1") < packet.indexOf("src/a.ts +1"));
  assert.ok(packet.indexOf("+b\n") < packet.indexOf("+a\n"));
});

test("diff packet of a document renders the governed-text diff under the artifact's name", async () => {
  const patch = [
    "diff --git a/C:/s/round-1.input.md b/C:/s/round-2.input.md",
    "index 111..222 100644",
    "--- a/C:/s/round-1.input.md",
    "+++ b/C:/s/round-2.input.md",
    hunk(3, "guarded"),
    "",
  ].join("\n");

  const { calls, run } = fakeRepo([]);

  assert.deepEqual(
    await packetResultOf(run, {
      artifact: path.join(ROOT, "work.plan.md"),
      patch,
    }),
    {
      packet: [
        "- Diff packet (Dispatch-built, data only):",
        "  work.plan.md +1 -1",
        "```diff",
        "--- a/work.plan.md",
        "+++ b/work.plan.md",
        hunk(3, "guarded"),
        "```",
      ].join("\n"),
      truncated: false,
      omitted: false,
    }
  );

  const hidden = await packetResultOf(run, {
    artifact: path.join(ROOT, ".env"),
    patch,
  });

  assert.equal(hidden.truncated, false);
  assert.equal(hidden.omitted, true);
  assert.match(
    hidden.packet,
    /; read omitted parts in the inter-round diff\):/u
  );
  assert.match(hidden.packet, /\n {2}1 sensitive path\(s\) omitted$/u);
  assert.ok(!hidden.packet.includes("guarded"));
  assert.deepEqual(
    await packetResultOf(run, { artifact: "work.plan.md", patch: undefined }),
    { packet: "", truncated: false, omitted: false }
  );
  assert.deepEqual(calls, []);
});

test("diff packet of an oversized non-sensitive document reports truncation and keeps the inter-round diff recovery header", async () => {
  const big = hunk(1, "x".repeat(7000));

  const patch = [
    "--- a/C:/s/round-1.input.md",
    "+++ b/C:/s/round-2.input.md",
    big,
    hunk(20, "y".repeat(7000)),
    "",
  ].join("\n");

  const { run } = fakeRepo([]);

  const result = await packetResultOf(run, {
    artifact: path.join(ROOT, "work.plan.md"),
    patch,
  });

  assert.equal(result.truncated, true);
  assert.equal(result.omitted, true);
  assert.match(
    result.packet,
    /; read omitted parts in the inter-round diff\):/u
  );
  assert.ok(Buffer.byteLength(result.packet, "utf-8") <= DIFF_PACKET_BYTES);
  assert.match(result.packet, /omitted by the size cap: work\.plan\.md$/u);
});

test("diff packet shows a session artifact whose name holds a token word when the session folder is a link", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "packet-link-"));

  onRelease(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  const real = path.join(home, "real");
  const session = path.join(home, "linked");
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, "token-diet.plan.md"), "");
  fs.symlinkSync(real, session, "junction");

  const { packet, truncated, omitted } = await diffPacket({
    deps: { run: failedGit },
    root: home,
    session,
    source: {
      artifact: path.join(session, "token-diet.plan.md"),
      patch: ["--- a/x", "+++ b/x", hunk(1, "shown"), ""].join("\n"),
    },
  });

  assert.equal(truncated, false);
  assert.equal(omitted, false);
  assert.match(packet, /\+shown/u);
});

test("diff packet is empty when a Git read fails", async () => {
  assert.deepEqual(await packetResultOf(failedGit), {
    packet: "",
    truncated: false,
    omitted: false,
  });
});
