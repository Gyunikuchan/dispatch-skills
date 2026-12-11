import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";

import { generateSkillHashes } from "../../../skills/dispatch/scripts/lib/integrity.ts";
import {
  getDoc,
  putDoc,
  readDb,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { observeTool } from "../../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import {
  defined,
  narrow,
  numeric,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { listCaptures, sessionFixture } from "./helpers/session.ts";

const SENTINEL = "a".repeat(64);
const CACHE_KEY = ".state/build-cache.json";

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
  const seen = new Set<string>();

  // The capture row keeps the first 12 hex digits of the build; capture names are random, so the new one is the unseen name.
  const observedBuild = () => {
    defined(observeTool(f.session, "delegate", "run", undefined, f.deps));

    const fresh = defined(
      listCaptures(f.session).find(({ name }) => !seen.has(name))
    );

    seen.add(fresh.name);

    return narrow(fresh.body, captureShape).build;
  };

  const readCache = () =>
    narrow(
      readDb(f.session, (db) => getDoc(db, "build_cache", CACHE_KEY)),
      cacheShape
    );

  const writeCache = (body: unknown) => {
    writeDb(f.session, (tx) => {
      putDoc(tx, "build_cache", CACHE_KEY, body);
    });
  };

  const hasCache = () =>
    readDb(f.session, (db) => getDoc(db, "build_cache", CACHE_KEY)) !==
    undefined;

  return { f, skill, observedBuild, readCache, writeCache, hasCache };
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
    // The sentinel build can only come from the cache row, so the capture reused it without hashing.
    x.writeCache({ ...x.readCache(), build: SENTINEL });

    assert.equal(x.observedBuild(), SENTINEL.slice(0, 12));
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
    x.writeCache({ ...x.readCache(), build: SENTINEL });
    const other = path.join(x.f.root, "other-skill");
    writeSkill(other);
    x.f.deps.skillRoot = other;

    assert.equal(x.observedBuild(), uncachedBuild(other).slice(0, 12));
    assert.equal(x.readCache().skillRoot, other);
  } finally {
    x.f.cleanup();
  }
});

test("build cache: a corrupt or foreign cache row falls back and is rewritten", () => {
  const x = fixture();

  try {
    x.observedBuild();

    for (const body of [
      [],
      "not an object",
      { schemaVersion: 2, build: SENTINEL },
    ]) {
      x.writeCache(body);
      assert.equal(x.observedBuild(), uncachedBuild(x.skill).slice(0, 12));
      assert.equal(x.readCache().build, uncachedBuild(x.skill));
    }

    // A body that is no JSON at all fails the cache read; the build still comes from a fresh hash.
    writeDb(x.f.session, (tx) => {
      tx.exec("UPDATE docs SET body = '{not json' WHERE store = 'build_cache'");
    });
    assert.equal(x.observedBuild(), uncachedBuild(x.skill).slice(0, 12));
    assert.equal(x.readCache().build, uncachedBuild(x.skill));
  } finally {
    x.f.cleanup();
  }
});

test("build cache: a failed cache write never fails the capture", () => {
  const x = fixture();

  writeDb(x.f.session, (tx) => {
    tx.exec(
      "CREATE TRIGGER no_cache BEFORE INSERT ON docs WHEN NEW.store = 'build_cache' BEGIN SELECT RAISE(ABORT, 'disk full'); END"
    );
  });

  try {
    assert.equal(x.observedBuild(), uncachedBuild(x.skill).slice(0, 12));
    assert.equal(x.hasCache(), false);
  } finally {
    x.f.cleanup();
  }
});

test("build cache: disabled diagnostics store no cache or capture row", () => {
  const f = sessionFixture({ memory: true });
  const skill = path.join(f.root, "skill");
  writeSkill(skill, false);
  f.deps.skillRoot = skill;

  try {
    assert.equal(
      observeTool(f.session, "delegate", "run", undefined, f.deps),
      undefined
    );
    assert.deepEqual(listCaptures(f.session), []);
    assert.equal(
      readDb(f.session, (db) => getDoc(db, "build_cache", CACHE_KEY)),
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
