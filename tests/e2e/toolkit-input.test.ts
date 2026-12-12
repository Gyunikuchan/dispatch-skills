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
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { nodeDeps } from "../../skills/dispatch/scripts/toolkit/node-deps.ts";
import { latest } from "../../skills/dispatch/scripts/toolkit/records.ts";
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
  test("worktree deliver takes the commit message from a file, stdin - or inline --message, and fails closed on conflicts", async () => {
    await Promise.all(
      (["file", "stdin", "inline"] as const).map(async (mode) => {
        const repo = await toolkitRepo();

        try {
          await repo.approve();
          await repo.level("low");

          const checked = await repo.run(["check", "run"]);

          assert.equal(checked.exit, 0, mode);

          const created = await repo.run(["worktree", "create", "T1"]);

          assert.equal(created.exit, 0, mode);

          fs.writeFileSync(
            path.join(repo.session, ".state/worktrees/T1-1/src/file.ts"),
            `update ${mode}\n`
          );

          const landed = await repo.run(["worktree", "land", "T1"]);

          assert.equal(landed.exit, 0, JSON.stringify(landed.output));

          const rechecked = await repo.run(["check", "run"]);

          assert.equal(rechecked.exit, 0, mode);

          await repo.seedVerified();

          const tail = ["--session", repo.session];
          const msgFile = path.join(repo.session, "commit-msg.txt");

          fs.writeFileSync(msgFile, "feat: deliver via file\n");

          const conflict = runCli(
            [
              "worktree",
              "deliver",
              "--commit",
              msgFile,
              "--message",
              "dup",
              ...tail,
            ],
            { cwd: repo.root }
          );

          assert.equal(conflict.exit, 1, mode);
          assert.equal(conflict.output.reason, "invalid-input", mode);

          const delivered = {
            file: () =>
              runCli(["worktree", "deliver", "--commit", msgFile, ...tail], {
                cwd: repo.root,
              }),
            stdin: () =>
              runCli(["worktree", "deliver", "--commit", "-", ...tail], {
                cwd: repo.root,
                stdin: "\uFEFFfeat: deliver via stdin\n",
              }),
            inline: () =>
              runCli(
                [
                  "worktree",
                  "deliver",
                  "--message",
                  "feat: deliver via inline message",
                  ...tail,
                ],
                { cwd: repo.root }
              ),
          }[mode]();

          assert.equal(delivered.exit, 0, JSON.stringify(delivered.output));
          assert.equal(
            repo.git(["log", "-1", "--format=%B"]).trim(),
            {
              file: "feat: deliver via file",
              stdin: "feat: deliver via stdin",
              inline: "feat: deliver via inline message",
            }[mode]
          );
        } finally {
          repo.cleanup();
        }
      })
    );
  });

  test(
    "Windows PowerShell 5.1 non-ASCII UTF-8 stdin and inline quoting",
    { skip: HAS_POWERSHELL ? false : "powershell.exe unavailable" },
    async () => {
      const f = fixture({ responses: [{ text: "ps answer" }] });
      const r = await toolkitRepo();

      try {
        // 1. PowerShell UTF-8 $OutputEncoding stdin byte-equality on worktree deliver --commit -
        await r.approve();
        await r.level("low");

        const checked = await r.run(["check", "run"]);

        assert.equal(checked.exit, 0);

        const created = await r.run(["worktree", "create", "T1"]);

        assert.equal(created.exit, 0);

        fs.writeFileSync(
          path.join(r.session, ".state/worktrees/T1-1/src/file.ts"),
          "ps utf8 change\n"
        );

        const landed = await r.run(["worktree", "land", "T1"]);

        assert.equal(landed.exit, 0, JSON.stringify(landed.output));

        const rechecked = await r.run(["check", "run"]);

        assert.equal(rechecked.exit, 0);

        await r.seedVerified();

        const utf8Msg = "feat(ps): 日本語 café — αβγ";

        const msgB64 = Buffer.from(utf8Msg, "utf-8").toString("base64");

        const psScript = [
          "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
          "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
          `$msg = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${msgB64}'))`,
          `$msg | & '${process.execPath.replaceAll("'", "''")}' '${CLI_ENTRY.replaceAll("'", "''")}' worktree deliver --commit - --session '${r.session.replaceAll("'", "''")}'`,
        ].join("; ");

        const psDeliver = spawnSync(
          "powershell.exe",
          ["-NoProfile", "-Command", psScript],
          {
            cwd: r.root,
            encoding: "utf-8",
            windowsHide: true,
          }
        );

        assert.equal(
          psDeliver.status,
          0,
          defined(psDeliver.stderr ?? psDeliver.stdout, "ps output")
        );
        assert.equal(r.git(["log", "-1", "--format=%B"]).trim(), utf8Msg);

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
          currentHashes(r.root, latest(foldLedger(r.session), "bind")).plan,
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

        assert.equal(lastEdit.data["rationale"], 'PowerShell "quoted" edit');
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

        const checked = await r.run(["check", "run"]);

        assert.equal(checked.exit, 0);

        const created = await r.run(["worktree", "create", "T1"]);

        assert.equal(created.exit, 0);

        fs.writeFileSync(
          path.join(r.session, ".state/worktrees/T1-1/src/file.ts"),
          "sh change\n"
        );

        const landed = await r.run(["worktree", "land", "T1"]);

        assert.equal(landed.exit, 0, JSON.stringify(landed.output));

        const rechecked = await r.run(["check", "run"]);

        assert.equal(rechecked.exit, 0);

        await r.seedVerified();

        const planPath = path.join(r.root, "work.plan.md");

        const beforeHash = defined(
          currentHashes(r.root, latest(foldLedger(r.session), "bind")).plan,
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

        assert.equal(lastEdit.data["rationale"], "POSIX 'quoted' & spaced");

        const msg = "feat(sh): POSIX 'quoted' message";

        const shDeliverCmd = `${shQuote(process.execPath)} ${shQuote(CLI_ENTRY)} worktree deliver --message ${shQuote(msg)} --session ${shQuote(r.session)}`;

        const shDeliver = spawnSync("sh", ["-c", shDeliverCmd], {
          cwd: r.root,
          encoding: "utf-8",
          windowsHide: true,
        });

        assert.equal(
          shDeliver.status,
          0,
          defined(shDeliver.stderr ?? shDeliver.stdout, "sh output")
        );
        assert.equal(r.git(["log", "-1", "--format=%B"]).trim(), msg);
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
  await appendRecords(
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
  latest(foldLedger(r.session), "bind")?.data["spec"];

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
