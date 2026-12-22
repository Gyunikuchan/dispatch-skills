import assert from "node:assert/strict";
import { test } from "node:test";

import { directGitFolder } from "../../scripts/direct-git.ts";

test("the direct Git folder is the bin folder beside Git's exec path on Windows, whatever the prefix is named", () => {
  for (const prefix of ["mingw64", "ucrt64", "clangarm64"]) {
    const folder = `C:\\Program Files\\Git\\${prefix}\\bin`;

    assert.equal(
      directGitFolder({
        os: "win32",
        execPath: () => `C:/Program Files/Git/${prefix}/libexec/git-core`,
        exists: (file) => file === `${folder}\\git.exe`,
      }),
      folder
    );
  }
});

test("Linux and macOS keep the Git that PATH finds and start no lookup", () => {
  for (const os of ["linux", "darwin"] as const) {
    assert.equal(
      directGitFolder({
        os,
        execPath: () => assert.fail("no Git call is needed"),
        exists: () => true,
      }),
      undefined
    );
  }
});

test("Windows keeps the Git that PATH finds when Git does not answer or its layout has no git.exe there", () => {
  for (const execPath of [undefined, "", "C:/other/git-core"]) {
    assert.equal(
      directGitFolder({
        os: "win32",
        execPath: () => execPath,
        exists: () => false,
      }),
      undefined
    );
  }
});
