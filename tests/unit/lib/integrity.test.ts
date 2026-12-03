import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";

import {
  checkIntegrity,
  generateSkillHashes,
  integrityDiagnostic,
  MANIFEST_NAME,
  readVersion,
  sha256,
  skillFingerprint,
} from "../../../skills/dispatch/scripts/lib/integrity.ts";

test("hash drift is reported before dispatch", () => {
  const skill = fs.mkdtempSync(path.join(os.tmpdir(), "skill-"));
  fs.mkdirSync(path.join(skill, "scripts"));
  fs.writeFileSync(path.join(skill, "SKILL.md"), "# skill\n");
  fs.writeFileSync(path.join(skill, "scripts", "a.ts"), "export {};\n");
  assert.equal(readVersion(skill), undefined);
  assert.equal(checkIntegrity(skill).status, "missing-manifest");
  fs.writeFileSync(
    path.join(skill, MANIFEST_NAME),
    JSON.stringify({ $version: "1.2.3", ...generateSkillHashes(skill) })
  );
  assert.deepEqual(checkIntegrity(skill), { status: "ok" });
  assert.equal(readVersion(skill), "1.2.3");
  assert.equal(integrityDiagnostic({ status: "ok" }), null);
  fs.writeFileSync(
    path.join(skill, "scripts", "a.ts"),
    "export const x = 1;\n"
  );
  const drift = checkIntegrity(skill);
  assert.deepEqual(drift, { status: "drift", violations: ["scripts/a.ts"] });
  const violations = "violations" in drift ? drift.violations : [];
  assert.match(
    integrityDiagnostic({ status: "drift", violations }) ?? "",
    /^INTEGRITY_VIOLATION: .*scripts\/a\.ts/u
  );
});

test("integrity diagnostics name a failed check and stay silent when clean or unmanifested", () => {
  assert.equal(
    integrityDiagnostic({ status: "fault", error: "EACCES: denied" }),
    "INTEGRITY_FAULT: skill integrity check failed: EACCES: denied"
  );
  assert.equal(integrityDiagnostic({ status: "ok" }), null);
  assert.equal(
    integrityDiagnostic({ status: "missing-manifest", warning: "absent" }),
    null
  );
});

test("integrity accepts a skill checked out with CRLF line endings against an LF manifest", () => {
  const skill = fs.mkdtempSync(path.join(os.tmpdir(), "skill-"));
  fs.mkdirSync(path.join(skill, "scripts"));
  fs.writeFileSync(path.join(skill, "SKILL.md"), "# skill\n\nbody\n");
  fs.writeFileSync(
    path.join(skill, "scripts", "a.ts"),
    "export {};\nexport const x = 1;\n"
  );
  fs.writeFileSync(
    path.join(skill, MANIFEST_NAME),
    JSON.stringify(generateSkillHashes(skill))
  );
  fs.writeFileSync(path.join(skill, "SKILL.md"), "# skill\r\n\r\nbody\r\n");
  fs.writeFileSync(
    path.join(skill, "scripts", "a.ts"),
    "export {};\r\nexport const x = 1;\r\n"
  );
  assert.deepEqual(checkIntegrity(skill), { status: "ok" });
});

const SKILL_FILES = {
  "SKILL.md": "# skill\n\nUse *emphasis* here.\n",
  "scripts/a.ts": "export {};\n",
  "references/guide.md": "Use the plan.\n\n| a | b |\n| - | - |\n| c | d |\n",
  "references/data.json": '{"b": 1, "a": [1, 2]}\n',
  "references/broken.json": '{"a": 1,}\n',
};

const skillWith = (files: Record<string, string>) => {
  const skill = fs.mkdtempSync(path.join(os.tmpdir(), "skill-"));

  for (const [relative, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(skill, relative)), { recursive: true });
    fs.writeFileSync(path.join(skill, relative), contents);
  }

  return skill;
};

test("integrity drift reports ts whitespace and markdown or json meaning changes", () => {
  const cases: [file: keyof typeof SKILL_FILES, changed: string][] = [
    ["scripts/a.ts", "export  {};\n"],
    [
      "references/guide.md",
      "Use the plans.\n\n| a | b |\n| - | - |\n| c | d |\n",
    ],
    ["references/data.json", '{"b": 1, "a": [1, 3]}\n'],
    ["references/broken.json", '{"a": 2,}\n'],
  ];

  const skill = skillWith(SKILL_FILES);
  fs.writeFileSync(
    path.join(skill, MANIFEST_NAME),
    JSON.stringify(generateSkillHashes(skill))
  );

  // Formatting-only rewrites are accepted without drift
  fs.writeFileSync(
    path.join(skill, "SKILL.md"),
    "#  skill  \r\n\r\nUse _emphasis_ here.   \r\n"
  );
  fs.writeFileSync(
    path.join(skill, "references", "guide.md"),
    "Use the plan.\n\na | b\n--- | ---\nc | d\n"
  );
  fs.writeFileSync(
    path.join(skill, "references", "data.json"),
    '{\n  "a": [\n    1,\n    2\n  ],\n  "b": 1\n}\n'
  );
  assert.deepEqual(checkIntegrity(skill), { status: "ok" });

  // Meaning changes and TS whitespace changes trigger drift
  for (const [relative, contents] of Object.entries(SKILL_FILES)) {
    fs.writeFileSync(path.join(skill, relative), contents);
  }

  for (const [file, changed] of cases) {
    const target = path.join(skill, file);
    const original = SKILL_FILES[file];
    fs.writeFileSync(target, changed);
    assert.deepEqual(
      checkIntegrity(skill),
      { status: "drift", violations: [file] },
      file
    );
    fs.writeFileSync(target, original);
  }
});

test("integrity tracks the scripts package manifest", () => {
  const skill = skillWith({
    "SKILL.md": "# skill\n",
    "scripts/a.ts": "export {};\n",
    "scripts/package.json": '{"type":"module"}\n',
  });

  fs.writeFileSync(
    path.join(skill, MANIFEST_NAME),
    JSON.stringify(generateSkillHashes(skill))
  );
  assert.deepEqual(checkIntegrity(skill), { status: "ok" });
  fs.writeFileSync(
    path.join(skill, "scripts", "package.json"),
    '{\n  "type": "module"\n}\n'
  );
  assert.deepEqual(checkIntegrity(skill), { status: "ok" });
  fs.rmSync(path.join(skill, "scripts", "package.json"));
  assert.deepEqual(checkIntegrity(skill), {
    status: "drift",
    violations: ["scripts/package.json"],
  });
  fs.writeFileSync(
    path.join(skill, "scripts", "package.json"),
    '{"type":"commonjs"}\n'
  );
  assert.deepEqual(checkIntegrity(skill), {
    status: "drift",
    violations: ["scripts/package.json"],
  });
});

const fingerprintSkill = () => {
  const skill = fs.mkdtempSync(path.join(os.tmpdir(), "skill-"));
  fs.mkdirSync(path.join(skill, "scripts"));
  fs.mkdirSync(path.join(skill, "references"));
  fs.writeFileSync(path.join(skill, "SKILL.md"), "# skill\n");
  fs.writeFileSync(path.join(skill, "scripts", "a.ts"), "export {};\n");
  fs.writeFileSync(path.join(skill, "references", "r.md"), "# ref\n");

  return skill;
};

test("skill fingerprint changes on a same-size rewrite whose mtime is restored", () => {
  const skill = fingerprintSkill();
  const file = path.join(skill, "scripts", "a.ts");
  const pinned = new Date("2026-01-01T00:00:00Z");
  fs.utimesSync(file, pinned, pinned);
  const before = fs.statSync(file);
  const fingerprint = skillFingerprint(skill);

  // The ctime clock ticks coarsely (up to 15.6 ms on NTFS); wait well past one tick.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  fs.writeFileSync(file, "export {}/\n");
  fs.utimesSync(file, pinned, pinned);
  const after = fs.statSync(file);

  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.notEqual(skillFingerprint(skill), fingerprint);
});

test("skill fingerprint is stable for an untouched tree and keyed on the skill directory", () => {
  const skill = fingerprintSkill();
  const other = fingerprintSkill();

  assert.equal(skillFingerprint(skill), skillFingerprint(skill));

  // Identical stats for both trees isolate the skill directory as the only difference.
  const stat = mock.method(fs, "statSync", () => ({
    size: 1,
    mtimeMs: 1,
    ctimeMs: 1,
    isFile: () => true,
  }));

  try {
    assert.notEqual(skillFingerprint(other), skillFingerprint(skill));
  } finally {
    stat.mock.restore();
  }
});

test("sha256 hex-digests text and bytes identically", () => {
  const abc =
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

  assert.equal(sha256("abc"), abc);
  assert.equal(sha256(Buffer.from("abc", "utf-8")), abc);
  assert.equal(sha256(new Uint8Array([0x61, 0x62, 0x63])), abc);
});
