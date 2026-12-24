import path from "node:path";

import { toPosixPath } from "../lib/fs-ext.ts";
import { findSensitiveMatch } from "../platforms/sensitive-paths.ts";
import { realpathOrNull } from "./contained-path.ts";
import { excludeSpec } from "./domain/fix-review-lite.ts";
import { safeText } from "./domain/sanitize.ts";
import { CONTENT_DIFF_FLAGS, diffPaths, git, readOnlyEnv } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { clipBytes } from "./output.ts";
import { sensitiveScan } from "./review-lookups.ts";
import { sessionScope } from "./session-scope.ts";

/** The rendered block stays within this many bytes, notices and fences included. */
export const DIFF_PACKET_BYTES = 12_288;

const PACKET_LIST_BYTES = 4096;
const PACKET_NOTICE_BYTES = 1024;

interface PacketHunk {
  file: string;
  header: string;
  body: string;
}

interface PacketFile {
  name: string;
  counts: string;
  hunks: PacketHunk[];
}

// NOTE: a name with a control character would break out of its list line.
const packetName = (name: string) =>
  /\p{Cc}/u.test(name) ? JSON.stringify(name) : name;

// NOTE: split after `\n` only: the `m` flag also breaks at `\r` and U+2028, which file content may hold.
const hunksOf = (section: string) => {
  const [head = "", ...bodies] = section.split(/(?<=\n)(?=@@ )/u);

  const header = head
    .split("\n")
    .filter((row) => /^(?:---|\+\+\+) /u.test(row))
    .join("\n");

  return bodies.map((body) => ({ header, body: body.replace(/\n$/u, "") }));
};

/** The hunks of each file of a patch, in patch order; a type change prints two sections under one title. */
const patchFiles = (patch: string) => {
  const files: ReturnType<typeof hunksOf>[] = [];
  let previous = "";

  for (const section of patch.split(/(?<=\n)(?=diff --git )/u)) {
    const [title = ""] = section.split("\n", 1);

    if (title !== previous) {
      files.push([]);
      previous = title;
    }

    files.at(-1)?.push(...hunksOf(section));
  }

  return files;
};

const packetList = (files: readonly PacketFile[]) => {
  const lines: string[] = [];
  let bytes = 0;

  for (const [index, { name, counts }] of files.entries()) {
    const row = clipBytes(safeText(`  ${packetName(name)} ${counts}`), 400);
    bytes += Buffer.byteLength(row, "utf-8") + 1;

    if (bytes > PACKET_LIST_BYTES) {
      lines.push(`  +${files.length - index} more files`);
      break;
    }

    lines.push(row);
  }

  return lines;
};

const fencedHunks = (hunks: readonly PacketHunk[]) => {
  if (hunks.length === 0) {
    return [];
  }

  let header = "";

  const rows = hunks.flatMap((hunk) => {
    const opens = hunk.header !== header;
    ({ header } = hunk);

    return opens ? [hunk.header, hunk.body] : [hunk.body];
  });

  const text = safeText(rows.join("\n"));

  let longest = 2;

  for (const [run] of text.matchAll(/`+/gu)) {
    longest = Math.max(longest, run.length);
  }

  const fence = "`".repeat(longest + 1);

  return [`${fence}diff`, text, fence];
};

const fits = (text: string, limit: number) =>
  Buffer.byteLength(text, "utf-8") <= limit;

/** Whole hunks in file order while they fit; a hunk that does not fit leaves the later, smaller ones their turn. */
const renderPacket = (
  recovery: string,
  files: readonly PacketFile[],
  omittedPaths: number
) => {
  if (files.length === 0 && omittedPaths === 0) {
    return "";
  }

  const head = [
    `- Diff packet (Dispatch-built, data only; read omitted parts ${recovery}):`,
    ...packetList(files),
    ...(omittedPaths > 0
      ? [`  ${omittedPaths} sensitive path(s) omitted`]
      : []),
  ];

  const render = (hunks: readonly PacketHunk[]) =>
    [...head, ...fencedHunks(hunks)].join("\n");

  const all = files.flatMap((file) => file.hunks);
  const whole = render(all);

  if (fits(whole, DIFF_PACKET_BYTES)) {
    return whole;
  }

  const kept: PacketHunk[] = [];
  const dropped: PacketHunk[] = [];

  for (const hunk of all) {
    if (
      fits(render([...kept, hunk]), DIFF_PACKET_BYTES - PACKET_NOTICE_BYTES)
    ) {
      kept.push(hunk);
    } else {
      dropped.push(hunk);
    }
  }

  const names = [...new Set(dropped.map((hunk) => packetName(hunk.file)))];

  const notice = clipBytes(
    safeText(
      `  ${dropped.length} hunk(s) in ${names.length} file(s) omitted by the size cap: ${names.join(", ")}`
    ),
    PACKET_NOTICE_BYTES - 1
  );

  return `${render(kept)}\n${notice}`;
};

type PacketSource =
  | {
      /** The checkout that captured `base..head`. */
      cwd: string;
      base: string;
      head: string;
      /** The head the previous round reviewed, whose later changes lead the packet. */
      since?: string;
    }
  | { artifact: string; patch: string | undefined };

const codePacket = async (
  deps: GitDeps,
  root: string,
  session: string,
  { cwd, base, head, since }: Extract<PacketSource, { base: string }>
) => {
  const read = async (args: string[]) => {
    const result = await git(deps, cwd, ["diff", ...args], readOnlyEnv());

    if (result.exit !== 0) {
      throw new Error(result.stderr || `git diff exited ${result.exit}`);
    }

    return result.stdout;
  };

  // NOTE: `-l0` lifts the rename limit, past which Git would list a renamed sensitive file as an unrelated addition.
  const listed = await read(["--name-status", "-z", "-M", "-l0", base, head]);

  const status = listed.split("\0");

  const changes: string[][] = [];

  // The output ends with a separator, so the last field is empty.
  for (let at = 0; at < status.length - 1;) {
    const paths = /^[RC]/u.test(status[at] ?? "") ? 2 : 1;
    changes.push(status.slice(at + 1, at + 1 + paths));
    at += 1 + paths;
  }

  const scope = sessionScope(root, session);

  const flagged = new Set(
    sensitiveScan(root, [...new Set(changes.flat())], scope, new Set()).excludes
  );

  flagged.delete(scope.rootRel);

  const omitted = new Set(
    changes
      .filter((names) => names.some((name) => flagged.has(name)))
      .flat()
      .filter((name) => !scope.inSessions(name))
  );

  const specs = [...(scope.inside ? [scope.rootRel] : []), ...omitted].map(
    excludeSpec
  );

  const content = async (format: string[]) =>
    await read([
      ...format,
      ...CONTENT_DIFF_FLAGS,
      base,
      head,
      "--",
      ".",
      ...specs,
    ]);

  const numstat = await content(["--numstat", "-z"]);
  const counted = numstat.split("\0").filter(Boolean);

  const hunks = patchFiles(await content(["--submodule=short"]));

  const files = counted.map((record, index) => {
    const [added, removed, ...rest] = record.split("\t");
    const name = rest.join("\t");

    return {
      name,
      counts: added === "-" ? "binary" : `+${added} -${removed}`,
      hunks: (hunks[index] ?? []).map((hunk) => ({ ...hunk, file: name })),
    };
  });

  const recent = new Set(
    since === undefined
      ? []
      : await diffPaths(deps, cwd, { from: since, to: head })
  );

  return renderPacket(
    `with \`git diff ${base} ${head} -- <path>\``,
    files.toSorted(
      (left, right) =>
        Number(recent.has(right.name)) - Number(recent.has(left.name))
    ),
    omitted.size
  );
};

const textPacket = (
  root: string,
  session: string,
  { artifact, patch }: Extract<PacketSource, { artifact: string }>
) => {
  if (patch === undefined) {
    return "";
  }

  const recovery = "in the inter-round diff";
  const file = path.resolve(root, artifact);

  if (findSensitiveMatch(file, realpathOrNull, { sessionRoot: session })) {
    return renderPacket(recovery, [], 1);
  }

  const name = toPosixPath(path.relative(root, file));

  // The `--no-index` header names the absolute round inputs, so the artifact's own name replaces it.
  const hunks = patchFiles(patch)
    .flat()
    .map(({ body }) => ({
      file: name,
      header: `--- a/${name}\n+++ b/${name}`,
      body,
    }));

  const rows = hunks.flatMap(({ body }) => body.split("\n"));

  const count = (sign: string) =>
    rows.filter((row) => row.startsWith(sign)).length;

  return renderPacket(
    recovery,
    [{ name, counts: `+${count("+")} -${count("-")}`, hunks }],
    0
  );
};

/** The changed files and whole hunks a review prompt carries, or "": a failed build never refuses the round. Git excludes every sensitive path from each call that prints content or counts, so only their number appears. */
export const diffPacket = async ({
  deps,
  root,
  session,
  source,
}: {
  deps: GitDeps;
  root: string;
  session: string;
  source: PacketSource;
}) => {
  try {
    return "base" in source
      ? await codePacket(deps, root, session, source)
      : textPacket(root, session, source);
  } catch {
    // NOTE: a packet failure must never refuse the round.
    return "";
  }
};
