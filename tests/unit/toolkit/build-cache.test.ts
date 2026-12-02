import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";

import { generateSkillHashes } from "../../../skills/dispatch/scripts/lib/integrity.ts";
import { nodeLinkFs } from "../../../skills/dispatch/scripts/lib/node-fs-ext.ts";
import { observeTool } from "../../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import { defined } from "../../helpers/guards.ts";
import {
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "./helpers/json.ts";
import { sessionFixture } from "./helpers/session.ts";

const SENTINEL = "a".repeat(64);

const writeSkill = (skill: string, diagnostics = true) => {
  fs.mkdirSync(path.join(skill, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(skill, "references"), { recursive: true });
  fs.writeFileSync(
    path.join(skill, "config.jsonc"),
    JSON.stringify({ diagnostics })
  );
  fs.writeFileSync(path.join(skill, "SKILL.md"), "# skill\n");
  fs.writeFileSync(path.join(skill, "scripts", "a.ts"), "export {};\n");
  fs.writeFileSync(path.join(skill, "references", "r.md"), "# ref\n");
};

// Same digest `observeTool` records, computed without any cache.
const uncachedBuild = (skill: string) =>
  crypto
    .createHash("sha256")
    .update(JSON.stringify(Object.entries(generateSkillHashes(skill))))
    .digest("hex");

const cacheShape = withFields({
  schemaVersion: numeric,
  skillRoot: text,
  fingerprint: text,
  build: text,
});

const captureShape = withFields({ build: optional(text) });

const fixture = () => {
  const f = sessionFixture({ memory: true });
  const skill = path.join(f.root, "skill");
  writeSkill(skill);
  f.deps.skillRoot = skill;
  const cacheFile = path.join(f.session, ".state", "build-cache.json");

  const directory = path.join(f.session, ".state", "diagnostics");
  const seen = new Set<string>();

  // The capture file keeps the first 12 hex digits of the build; capture names are random, so the new one is the unseen name.
  const observedBuild = () => {
    defined(observeTool(f.session, "delegate", "run", undefined, f.deps));

    const fresh = defined(
      fs.readdirSync(directory).find((name) => !seen.has(name))
    );

    seen.add(fresh);

    return readJson(path.join(directory, fresh), captureShape).build;
  };

  const readCache = () => readJson(cacheFile, cacheShape);

  return { f, skill, cacheFile, observedBuild, readCache };
};

test("build cache: first call writes the cache and equals the uncached build", () => {
  const x = fixture();

  try {
    assert.equal(x.observedBuild(), uncachedBuild(x.skill).slice(0, 12));
    const cache = x.readCache();
    assert.equal(cache.schemaVersion, 1);
    assert.equal(cache.skillRoot, x.skill);
    assert.equal(cache.build, uncachedBuild(x.skill));
    assert.equal(typeof cache.fingerprint, "string");
  } finally {
    x.f.cleanup();
  }
});

test("build cache: an unchanged tree reuses the cached build without hashing", () => {
  const x = fixture();

  try {
    x.observedBuild();
    fs.writeFileSync(
      x.cacheFile,
      JSON.stringify({ ...x.readCache(), build: SENTINEL })
    );
    const reads = mock.method(fs, "readFileSync");

    assert.equal(x.observedBuild(), SENTINEL.slice(0, 12));

    const hashed = reads.mock.calls
      .map((call) => path.basename(String(call.arguments[0])))
      .filter((name) => ["SKILL.md", "a.ts", "r.md"].includes(name));

    reads.mock.restore();
    assert.deepEqual(hashed, []);
  } finally {
    x.f.cleanup();
  }
});

for (const [label, change] of [
  [
    "an edited file",
    (x: ReturnType<typeof fixture>) => {
      // The memory file system reports no timestamps, so the edit changes the size.
      fs.writeFileSync(
        path.join(x.skill, "scripts", "a.ts"),
        "export const x = 1;\n"
      );
    },
  ],
  [
    "an added file",
    (x: ReturnType<typeof fixture>) => {
      fs.writeFileSync(path.join(x.skill, "references", "new.md"), "# new\n");
    },
  ],
  [
    "a deleted file",
    (x: ReturnType<typeof fixture>) => {
      fs.rmSync(path.join(x.skill, "references", "r.md"));
    },
  ],
] as const) {
  test(`build cache: ${label} refreshes the build`, () => {
    const x = fixture();

    try {
      const first = x.observedBuild();
      change(x);
      const second = x.observedBuild();
      assert.notEqual(second, first);
      assert.equal(second, uncachedBuild(x.skill).slice(0, 12));
      assert.equal(x.readCache().build, uncachedBuild(x.skill));
    } finally {
      x.f.cleanup();
    }
  });
}

test("build cache: a different skill root refreshes even with identical content", () => {
  const x = fixture();

  try {
    x.observedBuild();
    fs.writeFileSync(
      x.cacheFile,
      JSON.stringify({ ...x.readCache(), build: SENTINEL })
    );
    const other = path.join(x.f.root, "other-skill");
    writeSkill(other);
    x.f.deps.skillRoot = other;

    assert.equal(x.observedBuild(), uncachedBuild(other).slice(0, 12));
    assert.equal(x.readCache().skillRoot, other);
  } finally {
    x.f.cleanup();
  }
});

test("build cache: a corrupt or foreign cache file falls back and is rewritten", () => {
  const x = fixture();

  try {
    x.observedBuild();

    for (const contents of [
      "{not json",
      "[]",
      JSON.stringify({ schemaVersion: 2, build: SENTINEL }),
      "",
    ]) {
      fs.writeFileSync(x.cacheFile, contents);
      assert.equal(x.observedBuild(), uncachedBuild(x.skill).slice(0, 12));
      assert.equal(x.readCache().build, uncachedBuild(x.skill));
    }
  } finally {
    x.f.cleanup();
  }
});

test("build cache: a failed cache write never fails the capture", () => {
  const x = fixture();

  const write = mock.method(nodeLinkFs, "writeAtomic", () => {
    throw new Error("disk full");
  });

  try {
    assert.equal(x.observedBuild(), uncachedBuild(x.skill).slice(0, 12));
    assert.equal(fs.existsSync(x.cacheFile), false);
  } finally {
    write.mock.restore();
    x.f.cleanup();
  }
});

test("build cache: disabled diagnostics touch no cache file", () => {
  const f = sessionFixture({ memory: true });
  const skill = path.join(f.root, "skill");
  writeSkill(skill, false);
  f.deps.skillRoot = skill;

  try {
    assert.equal(
      observeTool(f.session, "delegate", "run", undefined, f.deps),
      undefined
    );
    assert.equal(fs.existsSync(path.join(f.session, ".state")), false);
  } finally {
    f.cleanup();
  }
});

test("config: observeTool loads the config file once per call", () => {
  const x = fixture();
  const reads = mock.method(fs, "readFileSync");

  try {
    x.observedBuild();

    const configReads = reads.mock.calls.filter((call) =>
      String(call.arguments[0]).endsWith("config.jsonc")
    );

    assert.equal(configReads.length, 1);
  } finally {
    reads.mock.restore();
    x.f.cleanup();
  }
});

test("config: an invalid diagnostics value disables capture and a missing file stays disabled", () => {
  const f = sessionFixture({ memory: true });
  const skill = path.join(f.root, "skill");
  writeSkill(skill);
  fs.writeFileSync(
    path.join(skill, "config.jsonc"),
    JSON.stringify({ diagnostics: "yes" })
  );
  f.deps.skillRoot = skill;

  try {
    assert.equal(
      observeTool(f.session, "delegate", "run", undefined, f.deps),
      undefined
    );
    fs.rmSync(path.join(skill, "config.jsonc"));
    assert.equal(
      observeTool(f.session, "delegate", "run", undefined, f.deps),
      undefined
    );
  } finally {
    f.cleanup();
  }
});
