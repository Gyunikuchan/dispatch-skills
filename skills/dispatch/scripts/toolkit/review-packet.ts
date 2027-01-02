import path from "node:path";

import { toPosixPath } from "../lib/fs-ext.ts";
import { nodeRunnerFs } from "../platforms/node-process.ts";
import { findSensitiveMatch } from "../platforms/sensitive-paths.ts";
import { numstatRows, patchFiles, withHunks } from "./domain/patch.ts";
import type { PatchHunk } from "./domain/patch.ts";
import { excludeSpec } from "./domain/pathspec.ts";
import { safeText } from "./domain/sanitize.ts";
import { contentDiff, diffPaths, gitRaw } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { clipBytes } from "./output.ts";
import { sensitiveScan } from "./review-lookups.ts";
import { sessionScope } from "./session-scope.ts";

/** The rendered block stays within this many bytes, notices and fences included. */
export const DIFF_PACKET_BYTES = 12_288;

const PACKET_LIST_BYTES = 4096;
const PACKET_NOTICE_BYTES = 1024;

interface PacketHunk extends PatchHunk {
  file: string;
}

interface PacketFile {
  name: string;
  counts: string;
  hunks: PacketHunk[];
}

// NOTE: a name with a control character would break out of its list line.
const packetName = (name: string) =>
  /\p{Cc}/u.test(name) ? JSON.stringify(name) : name;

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

export interface DiffPacketResult {
  packet: string;
  truncated: boolean;
  omitted: boolean;
}

const EMPTY_PACKET: DiffPacketResult = {
  packet: "",
  truncated: false,
  omitted: false,
};

const renderPacket = (
  recovery: string | ((omitted: boolean) => string),
  files: readonly PacketFile[],
  omittedPaths: number
): DiffPacketResult => {
  if (files.length === 0 && omittedPaths === 0) {
    return EMPTY_PACKET;
  }

  const head = (omitted: boolean) => [
    `- Diff packet (Dispatch-built, data only${typeof recovery === "string" ? `; read omitted parts ${recovery}` : recovery(omitted)}):`,
    ...packetList(files),
    ...(omittedPaths > 0
      ? [`  ${omittedPaths} sensitive path(s) omitted`]
      : []),
  ];

  const render = (hunks: readonly PacketHunk[], omitted: boolean) =>
    [...head(omitted), ...fencedHunks(hunks)].join("\n");

  const all = files.flatMap((file) => file.hunks);
  const whole = render(all, omittedPaths > 0);

  if (fits(whole, DIFF_PACKET_BYTES)) {
    return { packet: whole, truncated: false, omitted: omittedPaths > 0 };
  }

  const kept: PacketHunk[] = [];
  const dropped: PacketHunk[] = [];

  for (const hunk of all) {
    if (
      fits(
        render([...kept, hunk], true),
        DIFF_PACKET_BYTES - PACKET_NOTICE_BYTES
      )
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

  const truncated = dropped.length > 0;
  const omitted = truncated || omittedPaths > 0;

  return { packet: `${render(kept, omitted)}\n${notice}`, truncated, omitted };
};

type PacketSource =
  | {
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
  // NOTE: `-l0` lifts the rename limit, past which Git would list a renamed sensitive file as an unrelated addition.
  const listed = await gitRaw(deps, cwd, [
    "diff",
    "--name-status",
    "-z",
    "-M",
    "-l0",
    base,
    head,
  ]);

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
    sensitiveScan(root, [...new Set(changes.flat())], scope).flagged
  );

  const omitted = new Set(
    changes
      .filter((names) => names.some((name) => flagged.has(name)))
      .flat()
      .filter((name) => !scope.inSessions(name))
  );

  const specs = [".", ...[...scope.excludes, ...omitted].map(excludeSpec)];

  const content = async (format: string[]) =>
    await contentDiff(deps, cwd, { from: base, to: head }, specs, format);

  const rows = numstatRows(await content(["--numstat", "-z"]));
  const patched = withHunks(rows, await content(["--submodule=short"]));

  const files = patched.map(({ path: name, added, removed, hunks }) => ({
    name,
    counts: added === null ? "binary" : `+${added} -${removed}`,
    hunks: hunks.map((hunk) => ({ ...hunk, file: name })),
  }));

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

const documentRecovery = (omitted: boolean) =>
  omitted ? "; read omitted parts in the inter-round diff" : "";

const textPacket = (
  root: string,
  session: string,
  { artifact, patch }: Extract<PacketSource, { artifact: string }>
): DiffPacketResult => {
  if (patch === undefined) {
    return EMPTY_PACKET;
  }

  const file = path.resolve(root, artifact);

  if (findSensitiveMatch(file, nodeRunnerFs, session)) {
    return renderPacket(documentRecovery, [], 1);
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
    documentRecovery,
    [{ name, counts: `+${count("+")} -${count("-")}`, hunks }],
    0
  );
};

/** Git excludes every sensitive path from each call that prints content or counts, so only their number appears. */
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
}): Promise<DiffPacketResult> => {
  try {
    return "base" in source
      ? await codePacket(deps, root, session, source)
      : textPacket(root, session, source);
  } catch {
    // NOTE: a packet failure must never refuse the round.
    return EMPTY_PACKET;
  }
};
