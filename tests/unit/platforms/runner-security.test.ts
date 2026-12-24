import assert from "node:assert/strict";
import { test } from "node:test";

import { claude } from "../../../skills/dispatch/scripts/platforms/claude.ts";
import { opencode } from "../../../skills/dispatch/scripts/platforms/opencode.ts";
import {
  batchInvocation,
  killArgv,
  mustSpill,
  resolveComSpec,
  sanitizeEnv,
} from "../../../skills/dispatch/scripts/platforms/process-policy.ts";
import { runDelegate } from "../../../skills/dispatch/scripts/platforms/runner.ts";
import {
  denylist,
  findSensitiveMatch,
  formatSafetyPrompt,
  GUARDRAIL_HEADER,
  sessionScope,
} from "../../../skills/dispatch/scripts/platforms/sensitive-paths.ts";
import type {
  DelegateRequest,
  ProcessResult,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import {
  flush,
  harness,
  memFs,
  ok,
  posix,
  req,
  windows,
  withReport,
} from "./helpers/runner-harness.ts";

test("delegates-credential-stripping: the delegate env keeps the whitelist and drops every credential", async () => {
  assert.deepEqual(
    sanitizeEnv({
      PATH: "/bin",
      OPENAI_API_KEY: "k",
      GH_TOKEN: "t",
      MY_PASSWORD: "p",
      NO_PROXY: "x",
    }),
    {
      PATH: "/bin",
      NO_PROXY: "x",
    }
  );
  assert.deepEqual(
    sanitizeEnv({
      OPENCODE_CONFIG: "/config",
      OPENCODE_CONFIG_DIR: "/dir",
      JETSKI_APP_DATA_DIR: "antigravity-cli",
      OPENCODE_API_KEY: "secret",
    }),
    {
      OPENCODE_CONFIG: "/config",
      OPENCODE_CONFIG_DIR: "/dir",
      JETSKI_APP_DATA_DIR: "antigravity-cli",
    }
  );
  const h = harness(posix);
  const run = runDelegate(claude, req, "cli", h.ports);
  await flush();
  h.finish(ok());
  await run;
  const env = h.launches[0]?.env ?? {};
  assert.deepEqual(Object.keys(env).toSorted(), [
    "HOME",
    "HTTPS_PROXY",
    "PATH",
  ]);
});

test("delegates-config-home: each platform's config home passes; a host-only usage store override does not", () => {
  const homes = [
    "CLAUDE_CONFIG_DIR",
    "JETSKI_APP_DATA_DIR",
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "CODEX_HOME",
  ];

  assert.deepEqual(
    Object.keys(
      sanitizeEnv(Object.fromEntries(homes.map((name) => [name, "/x"])))
    ),
    homes
  );

  // The agy adapter fixes the delegate store profile, so the host's own store override would split writer and reader.
  assert.deepEqual(sanitizeEnv({ ANTIGRAVITY_APP_DATA_DIR: "/x" }), {});
});

test("delegates-sensitive-file-guardrail: launched prompts prepend the guardrail to the request", async () => {
  const h = harness(posix);
  const run = runDelegate(claude, req, "cli", h.ports);
  await flush();
  h.finish(ok());
  await run;
  const prompt = h.launches[0]?.argv[2] ?? "";
  assert.ok(prompt.startsWith(GUARDRAIL_HEADER));
  assert.match(
    prompt,
    /You may read files from the workspace, attached paths, and tool\/runtime directories\./u
  );
  assert.ok(prompt.includes(denylist().block));
  assert.match(prompt, /Review it\n\n\[DEADLINE\]: [^\n]+$/u);
});

test("guarded order: guard, body, then the deadline", async () => {
  const session = "/sessions/s1";

  const guarded = formatSafetyPrompt("BODY", {
    workspaceRoot: "/repo",
    sessionRoot: session,
  });

  const positions = [
    GUARDRAIL_HEADER,
    "[PRIMARY WORKSPACE]: /repo",
    "[DENIED FILE PATTERNS]",
    "[SESSION ARTIFACTS]",
    "--------------------------------------------------",
    "BODY",
  ].map((marker) => guarded.indexOf(marker));

  assert.ok(!positions.includes(-1), String(positions));
  assert.deepEqual(
    positions,
    positions.toSorted((left, right) => left - right)
  );
  assert.ok(guarded.endsWith("\n\nBODY"));

  const h = harness(posix, { "/r/p.md": "BODY" });

  const run = runDelegate(
    claude,
    { ...req, sessionRoot: session },
    "cli",
    h.ports
  );

  await flush();
  h.finish(ok());
  await run;

  assert.match(
    h.launches[0]?.argv[2] ?? "",
    /\[SESSION ARTIFACTS\][\s\S]+\n\nBODY\n\n\[DEADLINE\]: [^\n]+$/u
  );
});

const unresolved = (f: string) => f;

test("delegates-sensitive-file-guardrail: sensitive symlink targets are checked by realpath", () => {
  assert.equal(
    findSensitiveMatch("/repo/notes.txt", () => "/home/u/.ssh/id_rsa"),
    "file"
  );
  assert.equal(
    findSensitiveMatch("/repo/link", () => "/home/u/.aws/config"),
    "dir"
  );
  assert.equal(
    findSensitiveMatch("/repo/my-token-service/app.ts", (f) => f),
    null
  );

  for (const name of [
    "api_token.txt",
    "client_secret.json",
    "my-secrets.yml",
    "token",
    // Kelvin sign and long s stay separators; `iu` would fold them into [a-z].
    "Ktoken.txt",
    "tokenſ.txt",
  ]) {
    assert.ok(findSensitiveMatch(`/repo/${name}`, unresolved), name);
  }

  for (const name of ["tokenizer.ts", "secretary.md"]) {
    assert.equal(findSensitiveMatch(`/repo/${name}`, unresolved), null, name);
  }
});

test("source files are exempt from the word patterns only", () => {
  for (const name of [
    "token.ts",
    "refresh_token.py",
    "client-secret.test.tsx",
    "Secrets.CS",
  ]) {
    assert.equal(findSensitiveMatch(`/repo/${name}`, unresolved), null, name);
  }

  for (const name of [
    "token.ts.txt",
    "token.ts.bak",
    "secret.json",
    "secrets.yaml",
    "set-secrets.sh",
    "seed-token.sql",
    // Long s: `iu` would fold it into `.ts`.
    "token.tſ",
    ".env.ts",
    "id_rsa.py",
  ]) {
    assert.equal(findSensitiveMatch(`/repo/${name}`, unresolved), "file", name);
  }

  assert.equal(
    findSensitiveMatch("/repo/token.ts", () => "/repo/api_token.txt"),
    "file",
    "a source name does not hide a denied symlink target"
  );
  assert.equal(
    findSensitiveMatch("/home/u/.aws/token.ts", (path) => path),
    "dir"
  );

  const prompt = formatSafetyPrompt("Review it");
  assert.match(
    prompt,
    /^\[SOURCE FILES\]: .*\(\?:ts\|tsx\|.*\)\$\/i is exempt/mu
  );
});

test("denylist block: every canonical array entry appears in the generated text", () => {
  const { block, extensions, file, basename, directory } = denylist();
  const prompt = formatSafetyPrompt("Review it");
  assert.ok(prompt.includes(block));

  for (const extension of extensions) {
    assert.equal(
      findSensitiveMatch(`x.${extension}`, (path) => path),
      "file",
      `.${extension} remains denied`
    );
  }

  assert.ok(block.includes(`(?:${extensions.join("|")})`));

  for (const pattern of [...file, ...basename, ...directory]) {
    assert.ok(
      block.includes(`/${pattern.source}/${pattern.flags}`),
      `block names ${pattern}`
    );
  }

  for (const omitted of [
    String.raw`/\.git[/\\]credentials/iu`,
    String.raw`/\.aws[/\\]credentials/iu`,
    String.raw`/id_(?<rg1>rsa|dsa|ecdsa|ed25519)(?<rg2>$|\.)/iu`,
  ]) {
    assert.ok(block.includes(omitted), omitted);
  }
});

const inside = (path: string) => path;

test("session artifact word patterns are exempt", () => {
  const session = "/sessions/20261101T0000Z-prose-token-diet";

  for (const name of [
    "api_token.txt",
    "client-secret.json",
    "token",
    "my-secrets.yml",
  ]) {
    assert.equal(
      findSensitiveMatch(`${session}/${name}`, inside, {
        sessionRoot: session,
      }),
      null,
      name
    );
  }
});

test("sensitive session-external patterns stay denied", () => {
  const session = "/sessions/s1";

  for (const name of [
    ".env",
    ".env.local",
    "deploy.pem",
    ".vault-token",
    "credentials.json",
    "service-account.json",
  ]) {
    assert.equal(
      findSensitiveMatch(`${session}/${name}`, inside, {
        sessionRoot: session,
      }),
      "file",
      name
    );
  }

  assert.equal(
    findSensitiveMatch(
      `${session}/notes-token.md`,
      () => "/repo/notes-token.md",
      { sessionRoot: session }
    ),
    "file"
  );
  assert.equal(
    findSensitiveMatch(`${session}/notes-token.md`, () => null, {
      sessionRoot: session,
    }),
    "file",
    "unresolvable path"
  );

  for (const name of [
    "api_token.txt",
    "client_secret.json",
    "my-secrets.yml",
  ]) {
    assert.equal(
      findSensitiveMatch(`/repo/${name}`, unresolved, { sessionRoot: session }),
      "file",
      name
    );
  }

  assert.equal(
    findSensitiveMatch("/sessions/s1-other/api_token.txt", unresolved, {
      sessionRoot: session,
    }),
    "file",
    "sibling prefix is not inside"
  );
  assert.equal(
    findSensitiveMatch("/repo/tokenizer.ts", unresolved, {
      sessionRoot: session,
    }),
    null
  );

  for (const name of [
    "api_token.txt",
    "secret.yaml",
    "config/my-secret.json",
  ]) {
    assert.equal(
      findSensitiveMatch(`${session}/.state/worktrees/T1/${name}`, inside, {
        sessionRoot: session,
      }),
      "file",
      name
    );
  }
});

test("aliased session root exempts resolved artifacts", () => {
  const alias = "/alias/s1";
  const real = "/physical/s1";

  const resolve = (path: string) => path.replace(alias, real);
  assert.equal(
    findSensitiveMatch(`${alias}/notes-token.md`, resolve, {
      sessionRoot: alias,
      sessionRealRoot: real,
    }),
    null
  );
  assert.equal(
    findSensitiveMatch(`${alias}/.state/worktrees/T1/notes-token.md`, resolve, {
      sessionRoot: alias,
      sessionRealRoot: real,
    }),
    "file"
  );

  const prompt = formatSafetyPrompt("Review it", {
    sessionRoot: alias,
    sessionRealRoot: real,
  });

  assert.ok(prompt.includes(`(resolved ${real})`), prompt);
  assert.ok(prompt.includes(`(resolved ${real}/.state/worktrees)`), prompt);
});

const sessionMatch = (fs: ReturnType<typeof memFs>, file: string) =>
  findSensitiveMatch(
    file,
    (target) => fs.realpath(target),
    sessionScope("/sessions/s1", fs)
  );

const isWorktrees = (dir: string) => /[\\/]\.state[\\/]worktrees$/u.test(dir);

test("fresh session without worktrees keeps artifact exemption", () => {
  const session = "/sessions/s1";
  const file = `${session}/prose-token.plan.md`;
  const fs = memFs({ [session]: "", [file]: "artifact notes" });

  assert.equal(sessionMatch(fs, file), null);
});

test("a relocated checkout keeps session word patterns denied and the prompt names it", async () => {
  const checkout = "/sessions/s1/checkouts/integration";
  const file = `${checkout}/api_token.txt`;
  const h = harness(posix, { "/r/p.md": "Review it", [file]: "" });
  const real = h.fs.realpath;

  h.fs.readdir = (dir) => (isWorktrees(dir) ? ["integration"] : []);
  h.fs.realpath = (target) =>
    /[\\/]\.state[\\/]worktrees[\\/]integration$/u.test(target)
      ? checkout
      : real(target);

  assert.equal(sessionMatch(h.fs, file), "file");

  const run = runDelegate(
    claude,
    { ...req, sessionRoot: "/sessions/s1" },
    "cli",
    h.ports
  );

  await flush();
  h.finish(ok());
  await run;
  const prompt = h.launches[0]?.argv[2] ?? "";
  assert.ok(prompt.includes(checkout), prompt);
});

test("an unresolved or unreadable checkout removes the session exemption", async () => {
  const file = "/sessions/s1/api_token.txt";

  const listings = [
    (dir: string) => (isWorktrees(dir) ? ["integration"] : []),
    () => {
      throw new Error("denied");
    },
  ];

  for (const readdir of listings) {
    const h = harness(posix, { "/r/p.md": "Review it", [file]: "" });
    h.fs.readdir = readdir;
    assert.equal(sessionMatch(h.fs, file), "file");

    const run = runDelegate(
      claude,
      { ...req, sessionRoot: "/sessions/s1" },
      "cli",
      h.ports
    );

    // oxlint-disable-next-line eslint/no-await-in-loop -- one launch at a time
    await flush();
    h.finish(ok());
    // oxlint-disable-next-line eslint/no-await-in-loop -- one launch at a time
    await run;
    const prompt = h.launches[0]?.argv[2] ?? "";
    assert.ok(!prompt.includes("[SESSION ARTIFACTS]"), prompt);
  }
});

test("relocated worktree word patterns stay denied", () => {
  const checkout = "/sessions/s1/checkouts";
  const session = "/sessions/s1";

  const resolve = (path: string) =>
    /[\\/]\.state[\\/]worktrees$/u.test(path) ? checkout : path;

  assert.equal(
    findSensitiveMatch(`${checkout}/T1/api_token.txt`, resolve, {
      sessionRoot: session,
    }),
    "file"
  );

  const prompt = formatSafetyPrompt("Review it", {
    sessionRoot: session,
    sessionRealRoot: session,
    worktreeRealRoot: checkout,
  });

  assert.ok(prompt.includes(`(resolved ${checkout})`), prompt);

  const junction = `${checkout}/integration`;
  assert.equal(
    findSensitiveMatch(`${junction}/api_token.txt`, (path) => path, {
      sessionRoot: session,
      sessionRealRoot: session,
      worktreeRealRoot: `${session}/.state/worktrees`,
      worktreeRoots: [junction],
    }),
    "file"
  );

  const junctionPrompt = formatSafetyPrompt("Review it", {
    sessionRoot: session,
    sessionRealRoot: session,
    worktreeRealRoot: `${session}/.state/worktrees`,
    worktreeRoots: [junction],
  });

  assert.ok(junctionPrompt.includes(junction), junctionPrompt);
});

test("safety prompt states session exemption", async () => {
  const session = "/sessions/20261101T0000Z-prose-token-diet";
  // NOTE: parity: formatSafetyPrompt in platforms/sensitive-paths.ts emits this exemption line that platforms.md describes.
  const line = `[SESSION ARTIFACTS]: a file under ${session} whose resolved path is also under ${session} is exempt from the whole basename words token, secret, and secrets, except a file under ${session}/.state/worktrees; every other denied pattern applies; if the path cannot be resolved, no exemption applies.`;
  const prompt = formatSafetyPrompt("Review it", { sessionRoot: session });
  assert.ok(prompt.includes(line), prompt);
  assert.ok(
    prompt.indexOf("[DENIED DIRECTORIES]") <
      prompt.indexOf("[SESSION ARTIFACTS]")
  );
  assert.ok(
    prompt.indexOf("[SESSION ARTIFACTS]") <
      prompt.indexOf("--------------------------------------------------")
  );
  assert.doesNotMatch(
    formatSafetyPrompt("Review it"),
    /\[SESSION ARTIFACTS\]/u
  );

  const h = harness(posix);

  const run = runDelegate(
    claude,
    { ...req, sessionRoot: session },
    "cli",
    h.ports
  );

  await flush();
  h.finish(ok());
  await run;
  assert.ok((h.launches[0]?.argv[2] ?? "").includes(line));
});

test("oversize and Windows shim-unsafe prompts spill to the brief file", async () => {
  assert.equal(mustSpill("x".repeat(100_001), posix, "claude"), true);
  assert.equal(mustSpill("short", posix, "claude"), false);
  assert.equal(mustSpill("a\nb", posix, "claude"), false);
  assert.equal(mustSpill("a\nb", windows, "C:/bin/copilot.cmd"), true);
  assert.equal(mustSpill("100%", windows, "C:/bin/copilot.cmd"), true);
  assert.equal(mustSpill("a\nb", windows, "C:/bin/claude.exe"), true);
  assert.equal(mustSpill("100%", windows, "C:/bin/claude.exe"), true);
  assert.equal(mustSpill("short", windows, "C:/bin/claude.exe"), false);
  const h = harness({ ...posix, argvLimit: 50 });
  const run = runDelegate(claude, req, "cli", h.ports);
  await flush();
  h.finish(ok());
  const done = await run;
  assert.equal(done.briefFile, "/r/brief.md");
  // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
  assert.ok(h.fs.files.get("/r/brief.md")?.startsWith(GUARDRAIL_HEADER));
  assert.match(h.launches[0]?.argv[2] ?? "", /Brief file: \/r\/brief\.md/u);
});

test("Windows Claude exe receives a one-line pointer to the complete prompt", async () => {
  const h = harness(windows, { "/r/p.md": "Review it\nReply exactly: hi" });
  h.ports.binary = "C:/bin/claude.exe";
  const pending = runDelegate(claude, req, "cli", h.ports);
  await flush();
  h.finish(ok());
  const done = await pending;
  assert.equal(done.outcome.status, "ok");
  assert.equal(done.briefFile, req.briefPath);
  assert.match(
    h.fs.files.get(req.briefPath) ?? "",
    /Review it\nReply exactly: hi/u
  );
  assert.match(h.launches[0]?.argv[2] ?? "", /Brief file: \/r\/brief\.md/u);
  assert.doesNotMatch(h.launches[0]?.argv[2] ?? "", /[\r\n%]/u);
});

const STABLE_BRIEF = "/r/spill/brief-claude-0-.md";

/** Runs one fresh win32 launch (every prompt spills there) and returns what the runner wrote and sent. */
const spilledLaunch = async (
  h: ReturnType<typeof harness>,
  request: DelegateRequest
) => {
  const run = runDelegate(claude, request, "cli", h.ports);
  await flush();
  h.finish(ok());
  const done = await run;

  return { done, turnOne: h.launches.at(-1)?.argv[2] ?? "" };
};

test("stable spill: the initial launch writes stableBriefPath and names it in the pointer", async () => {
  const h = harness(windows, { "/r/p.md": "Review it\nReply exactly: hi" });
  h.ports.binary = "C:/bin/claude.exe";

  const { done, turnOne } = await spilledLaunch(h, {
    ...req,
    stableBriefPath: STABLE_BRIEF,
  });

  assert.equal(done.briefFile, STABLE_BRIEF);
  assert.equal(
    h.fs.files.get(STABLE_BRIEF)?.startsWith(GUARDRAIL_HEADER),
    true
  );
  assert.equal(h.fs.files.has(req.briefPath), false);
  assert.match(turnOne, /Brief file: \/r\/spill\/brief-claude-0-\.md$/u);
});

test("stable spill: Turn 1 and the static prefix are byte-identical across rounds", async () => {
  const staticBlock = "Inspect the target.\n\nSeverity and reply rules.";

  const h = harness(windows, {
    "/r/p.md": `${staticBlock}\n\nROUND ONE CONTEXT`,
  });

  h.ports.binary = "C:/bin/claude.exe";
  const request = { ...req, stableBriefPath: STABLE_BRIEF };
  const first = await spilledLaunch(h, request);
  const firstFile = h.fs.files.get(STABLE_BRIEF) ?? "";

  h.fs.files.set("/r/p.md", `${staticBlock}\n\nROUND TWO CONTEXT, LONGER`);
  const second = await spilledLaunch(h, request);
  const secondFile = h.fs.files.get(STABLE_BRIEF) ?? "";

  assert.equal(second.turnOne, first.turnOne);
  assert.notEqual(secondFile, firstFile);
  const staticEnd = firstFile.indexOf("ROUND ONE CONTEXT");
  assert.ok(staticEnd > staticBlock.length);
  assert.equal(secondFile.slice(0, staticEnd), firstFile.slice(0, staticEnd));
  assert.ok(secondFile.startsWith(GUARDRAIL_HEADER));
});

test("stable spill: a write error on stableBriefPath spills to briefPath", async () => {
  const h = harness(windows, { "/r/p.md": "Review it\nReply exactly: hi" });
  h.ports.binary = "C:/bin/claude.exe";
  const realWrite = h.fs.writeText;
  h.fs.writeText = (file: string, text: string) => {
    if (file === STABLE_BRIEF) {
      throw new Error("stable boom");
    }

    realWrite(file, text);
  };

  const { done, turnOne } = await spilledLaunch(h, {
    ...req,
    stableBriefPath: STABLE_BRIEF,
  });

  assert.equal(done.outcome.status, "ok");
  assert.equal(done.briefFile, req.briefPath);
  assert.equal(
    h.fs.files.get(req.briefPath)?.startsWith(GUARDRAIL_HEADER),
    true
  );
  assert.match(turnOne, /Brief file: \/r\/brief\.md$/u);
});

test("stable spill: failed writes to both paths throw the stableBriefPath error and record a failed launch", async () => {
  const h = harness(windows, { "/r/p.md": "Review it\nReply exactly: hi" });
  h.ports.binary = "C:/bin/claude.exe";
  h.fs.writeText = (file: string) => {
    throw new Error(file === STABLE_BRIEF ? "stable boom" : "fallback boom");
  };

  await assert.rejects(
    runDelegate(
      claude,
      { ...req, stableBriefPath: STABLE_BRIEF },
      "cli",
      h.ports
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "stable boom");
      assert.ok("invocations" in error);
      assert.match(JSON.stringify(error.invocations), /launch-failed/u);

      return true;
    }
  );
  assert.equal(h.launches.length, 0);
});

test("timeout on POSIX: SIGTERM to the group, SIGKILL after 1 s, partial output kept (fake clock)", async () => {
  const h = harness(posix);
  const run = runDelegate(claude, req, "cli", h.ports);
  await flush();
  h.clock.advance(5000);
  assert.deepEqual(h.signals, ["-50:SIGTERM"]);
  h.clock.advance(1000);
  assert.deepEqual(h.signals, ["-50:SIGTERM", "-50:SIGKILL"]);
  h.finish(ok({ exit: null, signal: "SIGKILL", stdout: "partial" }));
  const done = await run;
  assert.equal(done.result?.timedOut, true);
  assert.equal(done.outcome.status === "fail" && done.outcome.cls, "timeout");
  assert.match(
    done.outcome.status === "fail" ? done.outcome.detail : "",
    /partial output at \/r\/log/u
  );
});

test("timeout on Windows kills the process tree with taskkill /T /F", async () => {
  assert.deepEqual(killArgv(50), ["taskkill", "/pid", "50", "/T", "/F"]);
  const h = harness(windows);
  const run = runDelegate(claude, req, "cli", h.ports);
  await flush();
  h.clock.advance(5000);
  assert.deepEqual(h.launches[1]?.argv, ["taskkill", "/pid", "50", "/T", "/F"]);
  assert.deepEqual(h.signals, []);
  h.finish(ok({ exit: 1, stdout: "" }));
  // eslint-disable-next-line eslint/no-await-expression-member -- direct await member access is intentional in this assertion.
  assert.equal((await run).result?.timedOut, true);
});

test("OpenCode Windows timeout waits for its owned taskkill process", async () => {
  const h = harness(windows);
  const originalStart = h.ports.process.start.bind(h.ports.process);
  let finishTaskkill!: (result: ProcessResult) => void;
  h.ports.process.start = (launch, io) => {
    if (launch.argv[0] === "taskkill") {
      h.launches.push(launch);

      return {
        pid: 99,
        // eslint-disable-next-line typescript/avoid-new -- intentional test pattern.
        done: new Promise<ProcessResult>((resolve) => {
          finishTaskkill = resolve;
        }),
      };
    }

    return originalStart(launch, io);
  };

  let settled = false;

  const pending = runDelegate(opencode, req, "cli", h.ports).then((result) => {
    settled = true;

    return result;
  });

  await flush();
  h.clock.advance(5000);
  assert.deepEqual(h.launches[1]?.argv, ["taskkill", "/pid", "50", "/T", "/F"]);
  h.finish(ok({ exit: 1, stdout: "" }));
  await flush();
  assert.equal(settled, false);
  finishTaskkill(ok());
  const result = await pending;
  assert.equal(result.outcome.status, "fail");
  assert.equal(
    result.outcome.status === "fail" && result.outcome.cls,
    "timeout"
  );
});

test("batch launchers go through cmd.exe with escaped verbatim args, never a raw shell", () => {
  const inv = batchInvocation(
    String.raw`C:\bin\agy.cmd`,
    ["--print", 'a & calc | x "q"'],
    "cmd.exe"
  );

  assert.deepEqual(inv.args.slice(0, 3), ["/d", "/s", "/c"]);
  const line = inv.args[3] ?? "";
  assert.ok(!/[^^]&/u.test(line) && !/[^^]\|/u.test(line), line);
  assert.throws(() => batchInvocation("x.cmd", ["a\nb"]), /newline/u);
  assert.throws(
    () => batchInvocation("x.cmd", ["--model", "%PATH%"]),
    /contains %/u
  );
  assert.throws(
    () => batchInvocation(String.raw`C:\%PATH%\agy.cmd`, ["--print"]),
    /path contains %/u
  );
});

test("ComSpec resolves case-insensitively, survives env sanitizing, and falls back to cmd.exe", () => {
  const comSpec = String.raw`C:\Windows\system32\cmd.exe`;

  assert.equal(resolveComSpec(sanitizeEnv({ ComSpec: comSpec })), comSpec);
  assert.equal(resolveComSpec({ COMSPEC: comSpec }), comSpec);
  assert.equal(resolveComSpec({ ComSpec: "" }), "cmd.exe");
  assert.equal(resolveComSpec({}), "cmd.exe");
});

test("parsed success retains process timeout and truncation failures", async () => {
  for (const [limit, expected] of [
    ["timedOut", "timeout"],
    ["truncated", "buffer"],
  ] as const) {
    const h = harness(posix);
    const pending = runDelegate(claude, req, "cli", h.ports);
    // eslint-disable-next-line no-await-in-loop
    await flush();
    h.finish(ok({ [limit]: true }));
    // eslint-disable-next-line no-await-in-loop
    const result = await pending;
    assert.equal(result.outcome.status, "fail", limit);
    assert.equal(
      result.outcome.status === "fail" && result.outcome.cls,
      expected,
      limit
    );
  }

  const capped = harness(posix);
  const second = runDelegate(claude, req, "cli", capped.ports);
  await flush();
  capped.finish(ok({ exit: 1, stdout: "x".repeat(100), truncated: true }));
  const out = await second;
  assert.equal(out.outcome.status === "fail" && out.outcome.cls, "buffer");
});

test("runner waits for asynchronous lease release before returning", async () => {
  const h = harness(posix);
  let release!: () => void;
  let releasing = false;
  let settled = false;

  // eslint-disable-next-line typescript/avoid-new -- intentional test pattern.
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });

  const spec = {
    ...claude,
    prepare: async () => {
      await Promise.resolve();

      return {
        kind: "launch" as const,
        env: {},
        release: async () => {
          await Promise.resolve();
          releasing = true;

          // eslint-disable-next-line typescript/no-confusing-void-expression -- intentional test pattern.
          return await released;
        },
      };
    },
  };

  const pending = runDelegate(spec, req, "cli", h.ports).then((value) => {
    settled = true;

    return value;
  });

  await flush();
  h.finish(ok());
  await flush();
  assert.equal(releasing, true);
  assert.equal(settled, false);
  release();
  // eslint-disable-next-line eslint/no-await-expression-member -- direct await member access is intentional in this assertion.
  assert.equal((await pending).outcome.status, "ok");
});

test("runDelegate records one invocation per launch attempt, including the effort retry", async () => {
  const h = harness(posix);

  const spec = withReport(claude, {
    outcome: (out: ProcessResult, launch) =>
      // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
      launch.effort
        ? {
            status: "fail" as const,
            cls: "config" as const,
            detail: "effort unsupported",
            retryWithoutEffort: true,
          }
        : claude.report(out.stdout).outcome(out, launch),
  });

  const run = runDelegate(
    spec,
    { ...req, model: "sonnet", effort: "high" },
    "cli",
    h.ports
  );

  await flush();
  h.finish(ok({ durationMs: 7 }));
  await flush();
  await flush();
  h.finish(ok({ durationMs: 9 }));
  const done = await run;
  assert.equal(done.outcome.status, "ok");
  assert.deepEqual(
    done.invocations.map(({ usage: _usage, ...rest }) => rest),
    [
      {
        platform: "claude",
        model: "sonnet",
        mode: "cli",
        effort: "high",
        launched: true,
        durationMs: 7,
        startMs: 0,
        endMs: 0,
        outcome: "config",
        baseline: { known: false, endMs: 0 },
      },
      {
        platform: "claude",
        model: "sonnet",
        mode: "cli",
        effort: null,
        launched: true,
        durationMs: 9,
        startMs: 1,
        endMs: 0,
        outcome: "ok",
        baseline: { known: false, endMs: 0 },
      },
    ]
  );

  const throwingHarness = harness(posix);
  throwingHarness.ports.process.start = () => {
    throw new Error("spawn EACCES");
  };

  const error = await runDelegate(
    claude,
    { ...req, model: "sonnet" },
    "cli",
    throwingHarness.ports
    // eslint-disable-next-line promise/prefer-catch -- explicit deferred rejection is the pattern under test.
  ).then(
    () => null,
    (error_: unknown) => error_
  );

  assert.ok(
    typeof error === "object" && error !== null && "invocations" in error
  );
  assert.deepEqual(error.invocations, [
    {
      platform: "claude",
      model: "sonnet",
      mode: "cli",
      effort: null,
      launched: false,
      outcome: "launch-failed",
    },
  ]);
});
