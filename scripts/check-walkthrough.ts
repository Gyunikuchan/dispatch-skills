// Renders the walkthrough of a real session with the toolkit of one commit, in a disposable copy.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { CONFIG_CANDIDATES } from "../skills/dispatch/scripts/lib/config.ts";
import { errorMessage } from "../skills/dispatch/scripts/lib/fs-ext.ts";
import { isRecord } from "../skills/dispatch/scripts/lib/json.ts";
import { isEntry } from "../skills/dispatch/scripts/lib/node-fs-ext.ts";
import { SESSION_ROOT } from "../skills/dispatch/scripts/lib/session-paths.ts";
import { canonicalRepositoryRoot } from "../skills/dispatch/scripts/lib/session.ts";
import { diagnosticSubject } from "../skills/dispatch/scripts/toolkit/domain/diagnostic-events.ts";
import {
  reviewGenerationDirectory,
  scanReviews,
} from "../skills/dispatch/scripts/toolkit/review-state.ts";

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface Shot {
  width: number;
  file: string;
}

export interface Ports {
  /** The checkout that is cloned. */
  root: string;
  /** The folder that holds the temporary folder of one call. */
  tmpRoot: string;
  git: (args: string[]) => Promise<Run>;
  render: (clone: string, session: string) => Promise<Run>;
  /** False when no browser is found. */
  screenshot: (
    page: string,
    shots: Shot[],
    profile: string
  ) => Promise<boolean>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const USAGE =
  "Usage: node scripts/check-walkthrough.ts <commit> <session folder> <output folder>";

const WIDTHS = [1280, 375];
const SCREENSHOT_LIMIT_MS = 60_000;

// SECTION: Paths

/** Resolves links of the part that exists, so a link cannot hide where a new folder lands. */
const realTarget = (target: string): string => {
  if (fs.existsSync(target)) {
    return fs.realpathSync.native(target);
  }

  return path.join(realTarget(path.dirname(target)), path.basename(target));
};

const within = (parent: string, child: string) => {
  const relative = path.relative(parent, child);

  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

const outputProblem = (root: string, session: string, output: string) => {
  if (within(session, output)) {
    return "The output folder is inside the live session folder";
  }

  if (within(root, output) && !within(path.join(root, ".scratch"), output)) {
    return "The output folder is inside the checkout and not below .scratch/";
  }

  return null;
};

// SECTION: The disposable copy

const gitOk = async (ports: Ports, args: string[]) => {
  const run = await ports.git(args);

  if (run.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${run.stderr.trim()}`);
  }

  return run.stdout.trim();
};

const cloneAt = async (ports: Ports, commit: string, clone: string) => {
  const id = await gitOk(ports, [
    "-C",
    ports.root,
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${commit}^{commit}`,
  ]);

  // A local clone without hard links copies every object, unreachable ones too.
  await gitOk(ports, [
    "clone",
    "--quiet",
    "--no-checkout",
    "--no-hardlinks",
    "--config",
    "core.longpaths=true",
    ports.root,
    clone,
  ]);
  await gitOk(ports, [
    "-C",
    clone,
    "fetch",
    "--quiet",
    "origin",
    "+refs/dispatch/*:refs/dispatch/*",
  ]);
  await gitOk(ports, ["-C", clone, "checkout", "--quiet", "--detach", id]);

  // Git ignores the user's configuration, whose prices set the cost on the page.
  for (const name of CONFIG_CANDIDATES) {
    const file = path.join("skills/dispatch", name);

    if (fs.existsSync(path.join(ports.root, file))) {
      fs.cpSync(path.join(ports.root, file), path.join(clone, file));
    }
  }
};

/** Maps the subject of each live review folder, under each spelling of the session path, to its subject in the copy. */
const copiedSubjects = (session: string, typed: string, copy: string) => {
  const folders = scanReviews(session).rounds.flatMap(({ dir, generations }) =>
    generations.map((generation) =>
      path.relative(session, reviewGenerationDirectory(dir, generation))
    )
  );

  return [session, typed].flatMap((spelling) =>
    folders.map(
      (folder) =>
        [
          diagnosticSubject(path.join(spelling, folder)),
          diagnosticSubject(path.join(copy, folder)),
        ] as const
    )
  );
};

const copySession = (session: string, typed: string, clone: string) => {
  const copy = path.join(clone, SESSION_ROOT, path.basename(session));
  const skipped = new Set(["controller", path.join(".state", "worktrees")]);

  fs.cpSync(session, copy, {
    recursive: true,
    // A copied link would let the render write through it into the live files.
    filter: (source) =>
      !skipped.has(path.relative(session, source)) &&
      !fs.lstatSync(source).isSymbolicLink(),
  });

  const db = new DatabaseSync(path.join(copy, "session.db"));

  try {
    const row = db.prepare("SELECT body FROM manifest").get();
    const manifest: unknown = JSON.parse(String(row?.["body"]));

    if (!isRecord(manifest)) {
      throw new Error("The session manifest is not an object");
    }

    db.prepare("UPDATE manifest SET body = ?").run(
      JSON.stringify({
        ...manifest,
        repositoryRoot: canonicalRepositoryRoot(clone),
      })
    );

    // Launch records name their review round by a hash of its folder path.
    for (const [from, to] of copiedSubjects(session, typed, copy)) {
      db.prepare(
        "UPDATE docs SET body = replace(body, ?, ?) WHERE store = 'diagnostics'"
      ).run(`"subject":"${from}"`, `"subject":"${to}"`);
    }
  } finally {
    db.close();
  }

  return copy;
};

// SECTION: The rendered page

/** Null for text that is no JSON. */
const parseJson = (text: string) => {
  try {
    const parsed: unknown = JSON.parse(text);

    return parsed;
  } catch {
    return null;
  }
};

const renderPage = async (ports: Ports, clone: string, copy: string) => {
  const run = await ports.render(clone, copy);
  const reply = parseJson(run.stdout.trim().split("\n").at(-1) ?? "");

  if (!isRecord(reply) || reply["ok"] !== true) {
    const message = isRecord(reply) ? reply["summary"] : undefined;

    throw new Error(
      `report render failed: ${typeof message === "string" ? message : run.stderr.trim() || run.stdout.trim()}`
    );
  }

  // A large value is written to a file that the reply names.
  const value =
    reply["value"] ??
    (typeof reply["path"] === "string"
      ? parseJson(fs.readFileSync(reply["path"], "utf-8"))
      : null);

  if (!isRecord(value) || typeof value["path"] !== "string") {
    throw new Error("report render named no page");
  }

  const story = isRecord(value["story"]) ? value["story"] : {};
  const { state, notice } = story;

  return {
    page: path.join(copy, value["path"]),
    state: typeof state === "string" ? state : "unknown",
    notice: typeof notice === "string" ? notice : "none",
  };
};

const ENTITIES = new Map([
  ["&lt;", "<"],
  ["&gt;", ">"],
  ["&quot;", '"'],
  ["&#39;", "'"],
  ["&amp;", "&"],
]);

const textOf = (html: string) =>
  html
    .replaceAll(/<[^>]*>/gu, "")
    .replaceAll(/&(?:lt|gt|quot|#39|amp);/gu, (entity) =>
      String(ENTITIES.get(entity))
    );

const figureOf = (html: string, label: string) => {
  const found = new RegExp(
    `<dt>${label}</dt><dd[^>]*>(?<value>.*?)</dd>`,
    "u"
  ).exec(html);

  return found?.groups?.["value"] === undefined
    ? "not on the page"
    : textOf(found.groups["value"]);
};

const pageLines = (html: string) => {
  const changes =
    /<h3>Changes after delivery<\/h3><ul>(?<list>.*?)<\/ul>/su.exec(html)
      ?.groups?.["list"] ?? "";

  const items = [...changes.matchAll(/<li>(?<item>.*?)<\/li>/gsu)].map(
    ({ groups }) => `- ${textOf(String(groups?.["item"]))}`
  );

  const findings =
    /<summary>(?<total>\d+ findings?(?: \(\d+ duplicates?\))? in \d+ review rounds?)<\/summary>/u.exec(
      html
    )?.groups?.["total"];

  return [
    ...[
      "Estimated cost",
      html.includes("<dt>Working time</dt>") ? "Working time" : "Total time",
      "Waiting for you",
    ].map((label) => `${label}: ${figureOf(html, label)}`),
    `Changes after delivery: ${items.length === 0 ? "none" : items.length}`,
    ...items,
    `Findings: ${findings ?? "none"}`,
  ];
};

const takeScreenshots = async (
  ports: Ports,
  page: string,
  output: string,
  profile: string
) => {
  const shots = WIDTHS.map((width) => ({
    width,
    file: path.join(output, `walkthrough-${width}.png`),
  }));

  try {
    return (await ports.screenshot(page, shots, profile))
      ? `Screenshots: ${shots.map(({ file }) => file).join(", ")}`
      : "Took no screenshots: found no Chrome or Edge; set CHROME_PATH";
  } catch (error) {
    return `Took no screenshots: ${errorMessage(error)}`;
  }
};

// SECTION: Browser over its DevTools port

const browserPath = () => {
  const { env, platform } = process;

  if (env["CHROME_PATH"] !== undefined) {
    return fs.existsSync(env["CHROME_PATH"]) ? env["CHROME_PATH"] : undefined;
  }

  const places = {
    win32: [
      env["PROGRAMFILES"],
      env["PROGRAMFILES(X86)"],
      env["LOCALAPPDATA"],
    ].flatMap((base) =>
      base === undefined
        ? []
        : [
            path.join(base, "Google/Chrome/Application/chrome.exe"),
            path.join(base, "Microsoft/Edge/Application/msedge.exe"),
          ]
    ),
    darwin: ["/Applications", path.join(os.homedir(), "Applications")].flatMap(
      (base) => [
        `${base}/Google Chrome.app/Contents/MacOS/Google Chrome`,
        `${base}/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`,
      ]
    ),
    linux: [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
    ],
  };

  return Object.entries(places)
    .find(([name]) => name === platform)?.[1]
    .find((file) => fs.existsSync(file));
};

interface Clip {
  x: number;
  y: number;
  width: number;
  height: unknown;
  scale: number;
}

/** The fields that this script reads of one DevTools message. */
interface Reply {
  result?: unknown;
  error?: unknown;
}

const connect = async (url: string) => {
  const socket = new WebSocket(url);
  const replies = new Map<number, (message: Reply) => void>();
  const loads: (() => void)[] = [];
  let id = 0;

  socket.addEventListener("message", ({ data }) => {
    const message = parseJson(String(data));

    if (!isRecord(message)) {
      return;
    }

    if (message["method"] === "Page.loadEventFired") {
      loads.shift()?.();
    }

    replies.get(Number(message["id"]))?.(message);
  });
  const opened = Promise.withResolvers<null>();

  socket.addEventListener("open", () => {
    opened.resolve(null);
  });
  socket.addEventListener("error", () => {
    opened.reject(new Error("The browser refused the DevTools connection"));
  });
  await opened.promise;

  return {
    loaded: async () => {
      const load = Promise.withResolvers<null>();

      loads.push(() => {
        load.resolve(null);
      });
      await load.promise;
    },
    send: async (
      method: string,
      params: Record<string, string | number | boolean | Clip> = {}
    ) => {
      id += 1;
      const sent = id;

      const reply = Promise.withResolvers<Reply>();

      replies.set(sent, reply.resolve);
      socket.send(JSON.stringify({ id: sent, method, params }));
      const message = await reply.promise;

      const { result } = message;

      if (!isRecord(result)) {
        throw new Error(`${method}: ${JSON.stringify(message.error)}`);
      }

      return result;
    },
  };
};

const capture = async (endpoint: string, page: string, shots: Shot[]) => {
  const list = await fetch(`http://${new URL(endpoint).host}/json`);
  const targets: unknown = await list.json();

  const url: unknown = Array.isArray(targets)
    ? targets.filter(isRecord).find((entry) => entry["type"] === "page")?.[
        "webSocketDebuggerUrl"
      ]
    : undefined;

  if (typeof url !== "string") {
    throw new TypeError("The browser opened no page");
  }

  const tab = await connect(url);

  await tab.send("Page.enable");

  // oxlint-disable eslint/no-await-in-loop -- One tab takes one width after the other.
  for (const { width, file } of shots) {
    await tab.send("Emulation.setDeviceMetricsOverride", {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const loaded = tab.loaded();

    await tab.send("Page.navigate", { url: pathToFileURL(page).href });
    await loaded;

    const { cssContentSize } = await tab.send("Page.getLayoutMetrics");
    const height = isRecord(cssContentSize) ? cssContentSize["height"] : 900;

    const { data } = await tab.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height, scale: 1 },
    });

    if (typeof data !== "string") {
      throw new TypeError("The browser returned no screenshot");
    }

    fs.writeFileSync(file, Buffer.from(data, "base64"));
  }
};

const screenshot = async (
  signal: AbortSignal,
  page: string,
  shots: Shot[],
  profile: string
) => {
  const executable = browserPath();

  if (executable === undefined) {
    return false;
  }

  const browser = spawn(
    executable,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    {
      stdio: ["ignore", "ignore", "pipe"],
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(SCREENSHOT_LIMIT_MS),
      ]),
    }
  );

  const closed = Promise.withResolvers<null>();
  // A browser that ends early, by itself or by the signal, ends every wait below.
  const ended = Promise.withResolvers<never>();
  const endpoint = Promise.withResolvers<string>();
  let log = "";

  browser.on("error", ended.reject);
  browser.on("close", () => {
    closed.resolve(null);
    ended.reject(new Error("The browser ended before the screenshots"));
  });
  browser.stderr.on("data", (chunk) => {
    log += String(chunk);
    const found = /DevTools listening on (?<url>ws:\S+)/u.exec(log);

    if (found?.groups?.["url"] !== undefined) {
      endpoint.resolve(found.groups["url"]);
    }
  });

  try {
    await Promise.race([
      ended.promise,
      (async () => {
        await capture(await endpoint.promise, page, shots);
      })(),
    ]);
  } finally {
    browser.kill();
    await closed.promise;
  }

  return true;
};

// SECTION: Command

const run = async (
  command: string,
  args: string[],
  signal: AbortSignal,
  cwd?: string
) => {
  const child = spawn(command, args, {
    cwd,
    signal,
    // Keeps a Git read in a live checkout from refreshing its index.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const closed = Promise.withResolvers<Run>();
  let stdout = "";
  let stderr = "";

  child.stdout.setEncoding("utf-8").on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.setEncoding("utf-8").on("data", (chunk) => {
    stderr += String(chunk);
  });
  child.on("error", (error) => {
    stderr += error.message;
  });
  // `close` follows `error` too, and only then has the process left the folder.
  child.on("close", (status) => {
    closed.resolve({ status, stdout, stderr });
  });

  return await closed.promise;
};

const nodePorts = (signal: AbortSignal): Ports => ({
  root: path.resolve(import.meta.dirname, ".."),
  tmpRoot: os.tmpdir(),
  git: async (args) => await run("git", args, signal),
  render: async (clone, session) =>
    await run(
      process.execPath,
      [
        "--no-warnings",
        path.join(clone, "skills/dispatch/scripts/dispatch.ts"),
        "report",
        "render",
        "--session",
        session,
      ],
      signal,
      clone
    ),
  screenshot: async (page, shots, profile) =>
    await screenshot(signal, page, shots, profile),
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
});

const check = async (
  ports: Ports,
  commit: string,
  session: string,
  typed: string,
  output: string,
  temporary: string
) => {
  const clone = path.join(temporary, "clone");

  await cloneAt(ports, commit, clone);
  const copy = copySession(session, typed, clone);
  const { page, state, notice } = await renderPage(ports, clone, copy);
  const html = fs.readFileSync(page, "utf-8");
  const written = path.join(output, path.basename(page));

  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(written, html);
  ports.stdout(
    `${[
      `Page: ${written}`,
      `Story: ${state}`,
      `Notice: ${notice}`,
      ...pageLines(html),
    ].join("\n")}\n`
  );
  ports.stdout(
    `${await takeScreenshots(ports, written, output, path.join(temporary, "browser"))}\n`
  );
};

export const main = async (argv: string[], ports: Ports) => {
  const [commit, session, output] = argv;

  if (
    argv.length !== 3 ||
    commit === undefined ||
    session === undefined ||
    output === undefined ||
    !fs.existsSync(path.join(session, "session.db"))
  ) {
    ports.stderr(`${USAGE}\n`);

    return 2;
  }

  const live = fs.realpathSync.native(session);
  const target = realTarget(path.resolve(output));

  const problem = outputProblem(
    fs.realpathSync.native(ports.root),
    live,
    target
  );

  if (problem !== null) {
    ports.stderr(`${problem}: ${target}\n`);

    return 2;
  }

  const temporary = fs.mkdtempSync(
    path.join(fs.realpathSync.native(ports.tmpRoot), "check-walkthrough-")
  );

  try {
    await check(ports, commit, live, path.resolve(session), target, temporary);

    return 0;
  } catch (error) {
    ports.stderr(`${errorMessage(error)}\n`);

    return 1;
  } finally {
    // Windows holds the files of an ended process for a moment.
    fs.rmSync(temporary, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 200,
    });
  }
};

if (isEntry(import.meta.url)) {
  const interrupt = new AbortController();

  // An unhandled signal would end this process before it removes its folder.
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
    process.on(name, () => {
      interrupt.abort();
    });
  }

  process.exitCode = await main(
    process.argv.slice(2),
    nodePorts(interrupt.signal)
  );
}
