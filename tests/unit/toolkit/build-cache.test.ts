import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  getDoc,
  putDoc,
  readDb,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { observe } from "../../helpers/call-context.ts";
import {
  defined,
  narrow,
  numeric,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { listCaptures } from "./helpers/session.ts";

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

const cacheShape = withFields({
  schemaVersion: numeric,
  skillRoot: text,
  fingerprint: text,
  build: text,
});

const captureShape = withFields({ build: optional(text) });

const fixture = (sharedSkill?: string) => {
  const f = sessionFixture({ memory: true });
  const skill = sharedSkill ?? path.join(f.root, "skill");

  if (sharedSkill === undefined) {
    writeSkill(skill);
  }

  f.deps.skillRoot = skill;
  const seen = new Set<string>();

  // The capture row keeps the first 12 hex digits of the build; capture names are random, so the new one is the unseen name.
  const observedBuild = () => {
    defined(observe(f, "delegate run"));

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

// A new session has no cache row, so its build is hashed from the files.
const uncachedBuild = (skill: string) =>
  defined(fixture(skill).observedBuild());

test("build cache: an unchanged tree reuses the cached build without hashing", () => {
  const x = fixture();

  x.observedBuild();
  // The sentinel build can only come from the cache row, so the capture reused it without hashing.
  x.writeCache({ ...x.readCache(), build: SENTINEL });

  assert.equal(x.observedBuild(), SENTINEL.slice(0, 12));
});

for (const [label, change] of [
  [
    "an edited file",
    (x: ReturnType<typeof fixture>) => {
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
] as const) {
  test(`build cache: ${label} refreshes the build`, () => {
    const x = fixture();

    const first = x.observedBuild();
    change(x);
    const second = x.observedBuild();
    assert.notEqual(second, first);
    assert.equal(second, uncachedBuild(x.skill));
    assert.equal(x.readCache().build.slice(0, 12), uncachedBuild(x.skill));
  });
}

test("build cache: a different skill root refreshes even with identical content", () => {
  const x = fixture();

  x.observedBuild();
  x.writeCache({ ...x.readCache(), build: SENTINEL });
  const other = path.join(x.f.root, "other-skill");
  writeSkill(other);
  x.f.deps.skillRoot = other;

  assert.equal(x.observedBuild(), uncachedBuild(other));
  assert.equal(x.readCache().skillRoot, other);
});

test("build cache: a corrupt or foreign cache row falls back and is rewritten", () => {
  const x = fixture();

  x.observedBuild();

  for (const body of [
    [],
    "not an object",
    { schemaVersion: 2, build: SENTINEL },
  ]) {
    x.writeCache(body);
    assert.equal(x.observedBuild(), uncachedBuild(x.skill));
    assert.equal(x.readCache().build.slice(0, 12), uncachedBuild(x.skill));
  }

  writeDb(x.f.session, (tx) => {
    tx.exec("UPDATE docs SET body = '{not json' WHERE store = 'build_cache'");
  });
  assert.equal(x.observedBuild(), uncachedBuild(x.skill));
  assert.equal(x.readCache().build.slice(0, 12), uncachedBuild(x.skill));
});

test("build cache: a failed cache write never fails the capture", () => {
  const x = fixture();

  writeDb(x.f.session, (tx) => {
    tx.exec(
      "CREATE TRIGGER no_cache BEFORE INSERT ON docs WHEN NEW.store = 'build_cache' BEGIN SELECT RAISE(ABORT, 'disk full'); END"
    );
  });

  assert.equal(x.observedBuild(), uncachedBuild(x.skill));
  assert.equal(x.hasCache(), false);
});

test("build cache: disabled diagnostics still record the build of the call", () => {
  const x = fixture();
  writeSkill(x.skill, false);

  assert.equal(x.observedBuild(), uncachedBuild(x.skill));
  assert.equal(x.readCache().build.slice(0, 12), uncachedBuild(x.skill));
});
