import assert from "node:assert/strict";
import { test } from "node:test";

import { PLATFORMS } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import { SPECS } from "../../../skills/dispatch/scripts/platforms/index.ts";
import { runDelegate } from "../../../skills/dispatch/scripts/platforms/runner.ts";
import type { RunnerPorts } from "../../../skills/dispatch/scripts/platforms/runner.ts";
import { MODE_IDS } from "../../../skills/dispatch/scripts/platforms/types.ts";
import type {
  OsEnv,
  ProcessResult,
} from "../../../skills/dispatch/scripts/platforms/types.ts";

const env = (os: OsEnv["os"], bubblewrap = false) => ({
  os,
  arch: "x64",
  wsl: false,
  bubblewrap,
  argvLimit: 100_000,
  home: "/h",
  path: [],
  pathExt: [],
});

const request = (sandbox: boolean, osEnv = env("linux", true)) => ({
  promptPath: "/r/p.md",
  model: "m",
  effort: "high",
  sandbox,
  schemaPath: null,
  resume: null,
  cwd: "/repo",
  timeoutMs: 60_000,
  outputCapBytes: 1000,
  attachments: [],
  logPath: "/r/log",
  briefPath: "/r/brief.md",
  binary: "bin",
  prompt: "PROMPT",
  briefFile: null,
  schemaText: null,
  osEnv,
});

const RESUME_IDS: Record<PlatformId, string> = {
  claude: "abc123",
  codex: "t-9",
  copilot: "preset-id-4",
  opencode: "ses_last",
  agy: "c-1",
};

// Plan mode, read-only sandbox, approval judge, read-command allowlists and subagent denies are gone from every argv.
const FORBIDDEN_ARGS = [
  /^plan$/u,
  /read-only/u,
  /^--assisted-approval$/u,
  /^--allow-tool$/u,
  /^--disallowedTools$/u,
  /^--agent$/u,
  /^--yolo$/u,
  /^--dangerously-bypass-approvals-and-sandbox$/u,
  /^--full-auto$/u,
  /^bypassPermissions$/u,
  /failIfUnavailable/u,
];

const argvFor = (
  id: PlatformId,
  sandbox: boolean,
  mode: (typeof MODE_IDS)[number],
  resume: boolean
) => {
  const base = request(sandbox);

  return SPECS[id].argv(
    resume
      ? { ...base, resume: RESUME_IDS[id], sessionPreset: RESUME_IDS[id] }
      : base,
    mode
  ).argv;
};

const fromBinary = (argv: readonly string[]) => argv.slice(argv.indexOf("bin"));

const valueAfter = (argv: readonly string[], flag: string) => {
  const index = argv.indexOf(flag);

  return index === -1 ? undefined : argv[index + 1];
};

test("every platform x mode x sandbox x fresh/resume argv has no read-only, plan, approval-judge or subagent-deny flag", () => {
  for (const id of PLATFORMS) {
    for (const mode of MODE_IDS) {
      for (const sandbox of [true, false]) {
        for (const resume of [false, true]) {
          const argv = argvFor(id, sandbox, mode, resume);
          const label = `${id}/${mode}/${String(sandbox)}/${String(resume)}`;

          for (const pattern of FORBIDDEN_ARGS) {
            const hit = argv.find((arg) => pattern.test(arg));
            assert.equal(hit, undefined, `${label} has ${hit ?? ""}`);
          }

          for (const tool of ["Agent", "Task"]) {
            assert.ok(!argv.includes(tool), `${label} names ${tool}`);
          }
        }
      }
    }
  }
});

test("claude runs headless with edits accepted and no prompt answerer, fresh and resumed", () => {
  for (const sandbox of [true, false]) {
    for (const resume of [false, true]) {
      const argv = argvFor("claude", sandbox, "cli", resume);
      const label = `${String(sandbox)}/${String(resume)}`;

      assert.equal(valueAfter(argv, "--permission-mode"), "acceptEdits", label);
      assert.equal(valueAfter(argv, "--permission-prompts"), "none", label);
      assert.equal(
        valueAfter(argv, "--allowedTools"),
        sandbox
          ? "Bash,Read,Edit,Write,NotebookEdit"
          : "Bash,Read,Edit,Write,NotebookEdit,WebFetch,WebSearch",
        label
      );
      assert.equal(argv.filter((arg) => arg === "--allowedTools").length, 1);
      assert.equal(argv.includes("--resume"), resume, label);

      const settings = valueAfter(argv, "--settings");

      if (sandbox) {
        assert.deepEqual(JSON.parse(settings ?? "null"), {
          sandbox: { enabled: true },
        });
      } else {
        assert.equal(settings, undefined, label);
      }
    }
  }
});

test("codex runs with approvals off; sandbox true limits writes to the workspace, false drops the sandbox", () => {
  const fresh = argvFor("codex", true, "cli", false);
  assert.equal(valueAfter(fresh, "--sandbox"), "workspace-write");
  assert.ok(fresh.includes('approval_policy="never"'));
  assert.ok(fresh.includes("--skip-git-repo-check"));

  const open = argvFor("codex", false, "cli", false);
  assert.ok(!open.includes("--sandbox"));
  assert.ok(open.includes('sandbox_mode="danger-full-access"'));
  assert.ok(open.includes('approval_policy="never"'));

  for (const sandbox of [true, false]) {
    const argv = argvFor("codex", sandbox, "cli", true);

    assert.ok(argv.includes("resume") && argv.includes("t-9"), String(sandbox));
    assert.ok(argv.includes('approval_policy="never"'), String(sandbox));

    assert.ok(
      argv.includes(
        sandbox
          ? 'sandbox_mode="workspace-write"'
          : 'sandbox_mode="danger-full-access"'
      ),
      String(sandbox)
    );

    for (const flag of ["--cd", "--sandbox", "--config"]) {
      assert.ok(!argv.includes(flag), `${String(sandbox)} has ${flag}`);
    }
  }
});

test("copilot allows all tools without prompts on every run; --sandbox only with sandbox true", () => {
  for (const sandbox of [true, false]) {
    for (const resume of [false, true]) {
      const argv = argvFor("copilot", sandbox, "cli", resume);
      const label = `${String(sandbox)}/${String(resume)}`;

      for (const flag of ["--allow-all-tools", "--no-ask-user"]) {
        assert.ok(argv.includes(flag), `${label} lacks ${flag}`);
      }

      assert.equal(argv.includes("--sandbox"), sandbox, label);
      assert.equal(argv.includes("--resume"), resume, label);

      for (const flag of [
        "--experimental",
        "--allow-all",
        "--allow-all-paths",
        "--allow-all-urls",
        "--autopilot",
        "--mode",
      ]) {
        assert.ok(!argv.includes(flag), `${label} includes ${flag}`);
      }
    }
  }

  assert.ok(
    !argvFor("copilot", true, "cli", true).includes("--session-id"),
    "resume sets no session id"
  );
});

test("agy accepts edits and skips permission prompts; it adds no sandbox flag", () => {
  for (const sandbox of [true, false]) {
    for (const resume of [false, true]) {
      const argv = argvFor("agy", sandbox, "cli", resume);
      const label = `${String(sandbox)}/${String(resume)}`;

      assert.equal(valueAfter(argv, "--mode"), "accept-edits", label);
      assert.ok(argv.includes("--dangerously-skip-permissions"), label);
      assert.ok(!argv.includes("--sandbox"), label);
      assert.equal(
        valueAfter(argv, "--conversation"),
        resume ? "c-1" : undefined
      );
    }
  }

  assert.equal(SPECS.agy.sandbox, undefined);
});

test("opencode runs the default agent headless; sandbox true binds the workspace writable", () => {
  for (const resume of [false, true]) {
    const open = argvFor("opencode", false, "cli", resume);
    assert.equal(open[0], "bin");
    assert.ok(open.includes("--auto") && open.includes("run"));
    assert.equal(valueAfter(open, "--format"), "json");
    assert.ok(!open.includes("--agent"));

    const boxed = argvFor("opencode", true, "cli", resume);
    assert.equal(boxed[0], "bwrap");
    assert.equal(boxed[boxed.indexOf("--chdir") + 1], "/repo");
    assert.ok(!boxed.includes("--agent"));

    const session = boxed.indexOf("--session");
    assert.equal(session > 0, resume);

    if (resume) {
      assert.equal(boxed[session + 1], "ses_last");
      assert.ok(session < boxed.lastIndexOf("--"));
    }
  }

  assert.deepEqual(
    fromBinary(argvFor("opencode", true, "cli", false)).slice(0, 6),
    fromBinary(argvFor("opencode", false, "cli", false)).slice(0, 6)
  );
});

test("opencode bwrap binds cwd writable before a brief directory that stays read-only", () => {
  const { argv } = SPECS.opencode.argv(
    {
      ...request(true),
      briefFile: "/repo/.scratch/briefs/b.md",
    },
    "cli"
  );

  const pairs: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--bind" || argv[index] === "--ro-bind") {
      pairs.push(`${argv[index] ?? ""} ${argv[index + 1] ?? ""}`);
    }
  }

  const cwd = pairs.indexOf("--bind /repo");
  const brief = pairs.indexOf("--ro-bind /repo/.scratch/briefs");

  assert.ok(cwd > 0, pairs.join("|"));
  assert.ok(brief > cwd, "the brief directory bind must follow the cwd bind");
  assert.deepEqual(argv.slice(0, 7), [
    "bwrap",
    "--unshare-user",
    "--unshare-ipc",
    "--unshare-pid",
    "--unshare-uts",
    "--ro-bind",
    "/",
  ]);
});

const okResult: ProcessResult = {
  exit: 0,
  signal: null,
  stdout: '{"result":"ok","session_id":"s1"}',
  stdoutPath: "/r/log",
  stderrTail: "",
  durationMs: 1,
  timedOut: false,
  truncated: false,
};

function ports(
  osEnv: OsEnv,
  result: ProcessResult = okResult
): RunnerPorts & { launches: number } {
  const state = { launches: 0 };
  const files = new Map([["/r/p.md", "body"]]);

  return Object.assign(state, {
    process: {
      start: () => {
        state.launches += 1;

        return { pid: 7, done: Promise.resolve(result) };
      },
      signal: () => {},
    },
    clock: { now: () => 0, every: () => () => {}, after: () => () => {} },
    fs: {
      readText: (f: string) => files.get(f) ?? "",
      writeText: (f: string, t: string) => {
        files.set(f, t);
      },
      realpath: (f: string) => f,
      readdir: () => [],
      size: () => null,
      readPrefix: () => "",
    },
    env: {},
    osEnv,
    binary: "bin",
    nonce: () => "n",
  });
}

const delegate = {
  promptPath: "/r/p.md",
  model: null,
  effort: null,
  sandbox: true,
  schemaPath: null,
  resume: null,
  cwd: "/repo",
  timeoutMs: 1000,
  outputCapBytes: 1000,
  attachments: [],
  logPath: "/r/log",
  briefPath: "/r/brief.md",
};

test("delegates-sandbox-strict: sandbox on an unsupported host fails the slot without launching; never a downgrade", async () => {
  for (const [id, osEnv] of [
    ["claude", env("win32")],
    ["opencode", env("darwin")],
    ["opencode", env("linux", false)],
  ] as const) {
    const p = ports(osEnv);
    // eslint-disable-next-line no-await-in-loop
    const run = await runDelegate(SPECS[id], delegate, "cli", p);
    assert.equal(
      run.outcome.status === "fail" && run.outcome.cls,
      "sandbox-unsupported",
      id
    );
    assert.equal(p.launches, 0);
  }

  const inactive = ports(env("linux"), {
    ...okResult,
    stderrTail: "Sandbox disabled: sandbox is not active on this host",
  });

  const run = await runDelegate(SPECS.claude, delegate, "cli", inactive);
  assert.equal(
    run.outcome.status === "fail" && run.outcome.cls,
    "sandbox-unsupported"
  );

  const codex = ports(env("linux"), {
    ...okResult,
    exit: 2,
    stdout: "",
    stderrTail: "error: unexpected argument '--sandbox' found",
  });

  const rejected = await runDelegate(SPECS.codex, delegate, "cli", codex);
  assert.equal(
    rejected.outcome.status === "fail" && rejected.outcome.cls,
    "sandbox-unsupported"
  );
});
