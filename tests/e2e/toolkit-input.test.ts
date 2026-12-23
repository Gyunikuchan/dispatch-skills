import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import type { JsonValue } from "../../skills/dispatch/scripts/lib/json.ts";
import { delegateStateKey } from "../../skills/dispatch/scripts/toolkit/delegate.ts";
import {
  currentHashes,
  foldLedger,
} from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { nodeDeps } from "../../skills/dispatch/scripts/toolkit/node-deps.ts";
import {
  binding,
  rowsOf,
} from "../../skills/dispatch/scripts/toolkit/records.ts";
import { appendOne } from "../helpers/append-one.ts";
import {
  defined,
  flag,
  narrow,
  nullable,
  optional,
  text,
  withFields,
} from "../helpers/guards.ts";
import { fixture } from "./helpers/e2e.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

const CLI_ENTRY = path.resolve("skills/dispatch/scripts/dispatch.ts");

const runCli = (
  args: string[],
  options: {
    cwd: string;
    stdin?: string;
  }
) => {
  const res = spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: options.cwd,
    input: options.stdin,
    encoding: "utf-8",
    windowsHide: true,
  });

  assert.equal(res.error, undefined, res.error?.message);

  const lines = res.stdout.trim().split(/\r?\n/u).filter(Boolean);

  assert.equal(
    lines.length,
    1,
    `Expected 1 JSON stdout line, got:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`
  );

  const output = narrow(
    parseJson(defined(lines[0], "cli line")),
    withFields({
      ok: flag,
      summary: text,
      path: nullable(text),
      reason: optional(text),
      hint: optional(text),
    })
  );

  const value: JsonValue | null =
    output.path === null || output.path === ""
      ? null
      : parseJson(
          fs.readFileSync(defined(output.path, "output path"), "utf-8")
        );

  return {
    exit: res.status ?? -1,
    output,
    value,
    stderr: res.stderr,
  };
};

const hasShell = (cmd: string, args: string[]) => {
  const res = spawnSync(cmd, args, { encoding: "utf-8", windowsHide: true });

  return res.error === undefined && res.status === 0;
};

const HAS_POWERSHELL =
  process.platform === "win32" &&
  hasShell("powershell.exe", [
    "-NoProfile",
    "-Command",
    "$PSVersionTable.PSVersion.Major",
  ]);

const HAS_SH = hasShell("sh", ["-c", "true"]);

const shQuote = (value: string) =>
  `'${value.replaceAll("'", String.raw`'\''`)}'`;

describe("CLI payload matrix and shell quoting", () => {
  // NOTE: the file, inline and conflict forms are unit cases (input.test.ts readTextPayload, deliver refusals); one real pipe proves the process stdin bytes reach the commit.
  test("worktree deliver takes the commit message from piped stdin -", async () => {
    const repo = await toolkitRepo();

    try {
      await repo.approve();
      await repo.level("low");

      const created = await repo.run(["worktree", "create", "T1"]);

      assert.equal(created.exit, 0);

      fs.writeFileSync(
        path.join(repo.session, ".state/worktrees/T1-1/src/file.ts"),
        "update stdin\n"
      );

      const landed = await repo.run(["worktree", "land", "T1"]);

      assert.equal(landed.exit, 0, JSON.stringify(landed.output));

      const rechecked = await repo.run(["check", "run"]);

      assert.equal(rechecked.exit, 0);

      await repo.seedVerified();

      const message = "feat: deliver via stdin 日本語 café";

      const delivered = runCli(
        ["worktree", "deliver", "--commit", "-", "--session", repo.session],
        { cwd: repo.root, stdin: `\uFEFF${message}\n` }
      );

      assert.equal(delivered.exit, 0, JSON.stringify(delivered.output));
      assert.equal(repo.git(["log", "-1", "--format=%B"]).trim(), message);
    } finally {
      repo.cleanup();
    }
  });

  test(
    "Windows PowerShell 5.1 stdin keeps non-ASCII UTF-8 bytes through ledger append -",
    { skip: HAS_POWERSHELL ? false : "powershell.exe unavailable" },
    async () => {
      const r = await toolkitRepo();

      try {
        await r.approve();
        await r.level("low");

        const utf8Msg = "feat(ps): 日本語 café — αβγ";

        const records = JSON.stringify([
          {
            kind: "note",
            by: "orchestrator",
            key: "ps-stdin",
            data: { text: utf8Msg },
          },
        ]);

        const recordsB64 = Buffer.from(records, "utf-8").toString("base64");

        const psScript = [
          "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
          "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
          `$json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${recordsB64}'))`,
          `$json | & '${process.execPath.replaceAll("'", "''")}' '${CLI_ENTRY.replaceAll("'", "''")}' ledger append - --session '${r.session.replaceAll("'", "''")}'`,
        ].join("; ");

        const psAppend = spawnSync(
          "powershell.exe",
          ["-NoProfile", "-Command", psScript],
          {
            cwd: r.root,
            encoding: "utf-8",
            windowsHide: true,
          }
        );

        assert.equal(
          psAppend.status,
          0,
          defined(psAppend.stderr ?? psAppend.stdout, "ps output")
        );
        assert.equal(
          rowsOf(foldLedger(r.session), "note").find(
            (row) => row.key === "ps-stdin"
          )?.data.text,
          utf8Msg
        );
      } finally {
        r.cleanup();
      }
    }
  );

  test(
    "Windows PowerShell 5.1 inline quoting reaches delegate run --text and lint run --json",
    { skip: HAS_POWERSHELL ? false : "powershell.exe unavailable" },
    async () => {
      const f = fixture({ responses: [{ text: "ps answer" }] });
      const r = await toolkitRepo();

      try {
        await r.approve();
        await r.level("low");

        // 2. PowerShell inline quoting for --text (delegate run) and --json (lint run) with spaces and quotes
        const initRes = await f.launch([
          "session",
          "init",
          "--objective",
          "PS inline quoting",
          "--host",
          "codex",
        ]).done;

        assert.equal(initRes.exit, 0, initRes.stderr);

        const session = narrow(
          parseJson(initRes.stdout.trim()),
          withFields({ path: text })
        ).path;

        const binDir = path.dirname(path.join(f.dir, "bin", "opencode.cmd"));

        const pathValue = process.env["PATH"] ?? "";

        const env = {
          ...process.env,
          PATH: `${binDir}${path.delimiter}${pathValue}`,
        };

        const inlineQuestion = 'Quote "check" & path/to/file?';

        const psDelegate = `& '${process.execPath.replaceAll("'", "''")}' '${f.entry.replaceAll("'", "''")}' delegate run --text 'Quote \\"check\\" & path/to/file?' --session '${session.replaceAll("'", "''")}' --host codex --level low`;

        // NOTE: PowerShell 5.1 passes backslashed double-quotes safely to native executables; assert the exact state key of the question.
        const delegateOut = spawnSync(
          "powershell.exe",
          ["-NoProfile", "-Command", psDelegate],
          {
            cwd: f.repo,
            env,
            encoding: "utf-8",
            windowsHide: true,
          }
        );

        assert.equal(
          delegateOut.status,
          0,
          defined(delegateOut.stderr ?? delegateOut.stdout, "ps output")
        );

        const delegateDigest = delegateStateKey({
          host: "codex",
          question: inlineQuestion,
          level: "low",
          pins: null,
        });

        assert.equal(
          fs.existsSync(
            path.join(
              session,
              ".state",
              "delegates",
              delegateDigest,
              "attempt-1",
              "answers.json"
            )
          ),
          true
        );

        const psPlanPath = path.join(r.root, "work.plan.md");

        const beforeHash = defined(
          currentHashes(r.root, binding(foldLedger(r.session))).plan,
          "plan hash"
        );

        fs.writeFileSync(
          psPlanPath,
          fs
            .readFileSync(psPlanPath, "utf-8")
            .replace("implements behavior.", "implements ps inline.")
        );

        const jsonObj = JSON.stringify({
          class: "non-intent",
          affects: ["T1"],
          rationale: 'PowerShell "quoted" edit',
          diffRef: "ps-diff",
          before: beforeHash,
        });

        const psEscapedJson = jsonObj.replaceAll(
          /(?<slashes>\\*)"/gu,
          String.raw`$<slashes>$<slashes>\"`
        );

        const psLint = `& '${process.execPath.replaceAll("'", "''")}' '${CLI_ENTRY.replaceAll("'", "''")}' lint run '${psPlanPath.replaceAll("'", "''")}' --% --json "${psEscapedJson}" --session "${r.session}"`;

        const lintOut = spawnSync(
          "powershell.exe",
          ["-NoProfile", "-Command", psLint],
          {
            cwd: r.root,
            encoding: "utf-8",
            windowsHide: true,
          }
        );

        assert.equal(
          lintOut.status,
          0,
          defined(lintOut.stderr ?? lintOut.stdout, "ps output")
        );

        const lastEdit = defined(
          foldLedger(r.session).records.findLast((row) => row.kind === "edit"),
          "last edit"
        );

        assert.equal(lastEdit.data.rationale, 'PowerShell "quoted" edit');
      } finally {
        f.cleanup();
        r.cleanup();
      }
    }
  );

  test(
    "POSIX sh inline quoting",
    { skip: HAS_SH ? false : "sh unavailable" },
    async () => {
      const r = await toolkitRepo();

      try {
        await r.approve();
        await r.level("low");

        const planPath = path.join(r.root, "work.plan.md");

        const beforeHash = defined(
          currentHashes(r.root, binding(foldLedger(r.session))).plan,
          "plan hash"
        );

        fs.writeFileSync(
          planPath,
          fs
            .readFileSync(planPath, "utf-8")
            .replace("implements behavior.", "implements sh inline.")
        );

        const editJson = JSON.stringify({
          class: "non-intent",
          affects: ["T1"],
          rationale: "POSIX 'quoted' & spaced",
          diffRef: "sh-diff",
          before: beforeHash,
        });

        const shLintCmd = `${shQuote(process.execPath)} ${shQuote(CLI_ENTRY)} lint run ${shQuote(planPath)} --json ${shQuote(editJson)} --session ${shQuote(r.session)}`;

        const shLint = spawnSync("sh", ["-c", shLintCmd], {
          cwd: r.root,
          encoding: "utf-8",
          windowsHide: true,
        });

        assert.equal(
          shLint.status,
          0,
          defined(shLint.stderr ?? shLint.stdout, "sh output")
        );

        const lastEdit = defined(
          foldLedger(r.session).records.findLast((row) => row.kind === "edit"),
          "last edit"
        );

        assert.equal(lastEdit.data.rationale, "POSIX 'quoted' & spaced");
      } finally {
        r.cleanup();
      }
    }
  );
});

// The recorded plan paths stay relative, so each case varies only the spec path.
const bindSpec = async (
  r: Awaited<ReturnType<typeof toolkitRepo>>,
  spec: string
) =>
  await appendOne(
    r.session,
    {
      kind: "bind",
      by: "orchestrator",
      key: "bind",
      data: { spec, plan: "work.plan.md" },
    },
    nodeDeps()
  );

const storedSpec = (r: Awaited<ReturnType<typeof toolkitRepo>>) =>
  binding(foldLedger(r.session))?.spec;

const swapDriveCase = (file: string) =>
  (/^[A-Z]/u.test(file)
    ? file.charAt(0).toLowerCase()
    : file.charAt(0).toUpperCase()) + file.slice(1);

describe("bind paths on a real repository", () => {
  test(
    "an absolute path in other drive and name casing dedups with its stored relative form",
    { skip: process.platform === "win32" ? false : "needs a Windows drive" },
    async () => {
      const r = await toolkitRepo();

      try {
        const shouted = swapDriveCase(path.join(r.root, "WORK.SPEC.MD"));
        const bound = await bindSpec(r, shouted);

        assert.equal(bound.deduped, true);
        assert.equal(storedSpec(r), "work.spec.md");
      } finally {
        r.cleanup();
      }
    }
  );

  test("an absolute path through a linked ancestor stores the repository-relative path", async () => {
    const r = await toolkitRepo();
    const linked = path.join(os.tmpdir(), `toolkit-link-${process.pid}`);

    try {
      // A junction makes the linked case run on Windows without elevation.
      fs.symlinkSync(
        r.root,
        linked,
        process.platform === "win32" ? "junction" : "dir"
      );

      const bound = await bindSpec(r, path.join(linked, "work.spec.md"));

      assert.equal(bound.deduped, true);
      assert.equal(storedSpec(r), "work.spec.md");
    } finally {
      fs.rmSync(linked, { force: true });
      r.cleanup();
    }
  });

  test(
    "an absolute path through a Windows 8.3 short ancestor stores the repository-relative path",
    { skip: HAS_POWERSHELL ? false : "needs Windows PowerShell" },
    async () => {
      const r = await toolkitRepo();

      try {
        const short = spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${r.root.replaceAll("'", "''")}').ShortPath`,
          ],
          { encoding: "utf-8", windowsHide: true }
        );

        assert.equal(short.status, 0, short.stderr);

        const bound = await bindSpec(
          r,
          path.join(short.stdout.trim(), "work.spec.md")
        );

        assert.equal(bound.deduped, true);
        assert.equal(storedSpec(r), "work.spec.md");
      } finally {
        r.cleanup();
      }
    }
  );
});
