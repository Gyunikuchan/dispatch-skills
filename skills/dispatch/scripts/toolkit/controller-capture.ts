// `session controller-capture`: freezes the committed `skills/dispatch` tree of one commit inside the session as the self-build controller.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { readConfig } from "../lib/config.ts";
import { errorMessage } from "../lib/fs-ext.ts";
import { generateSkillHashes } from "../lib/integrity.ts";
import { renameRetrying } from "../lib/node-fs-ext.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { reactivateSession, readManifest } from "../lib/session.ts";
import { containedSessionPath } from "./contained-path.ts";
import { doctorReport } from "./doctor.ts";
import { isGitObjectId } from "./domain/ids.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { git, gitFault, gitOk, gitRaw } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { ToolError } from "./output.ts";

const SKILL_TREE = "skills/dispatch";

// Git modes of a regular file; a link, submodule or other entry cannot be a faithful copy.
const REGULAR_MODES = new Set(["100644", "100755"]);

const refusal = (message: string) => new ToolError(2, "fault", message);

const resolveCommit = async (deps: GitDeps, root: string, ref: string) => {
  // NOTE: a leading `-` would read as a Git option.
  const unresolved = new ToolError(
    1,
    "invalid-input",
    `--ref ${ref} does not resolve to a commit`
  );

  if (ref.startsWith("-")) {
    throw unresolved;
  }

  const args = ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`];
  const found = await git(deps, root, args);
  const commit = found.stdout.trim();

  if (found.exit > 1) {
    throw gitFault(args, root, found);
  }

  if (found.exit === 1 || !isGitObjectId(commit)) {
    throw unresolved;
  }

  return commit;
};

const assertRegularFiles = async (
  deps: GitDeps,
  root: string,
  tree: string
) => {
  const listing = await gitRaw(deps, root, ["ls-tree", "-r", "-z", tree]);
  const entries = listing.split("\0").filter(Boolean);

  if (entries.length === 0) {
    throw refusal(`${tree} holds no files`);
  }

  for (const entry of entries) {
    const [info = "", file = ""] = entry.split("\t");
    const [mode = ""] = info.split(" ");

    if (!REGULAR_MODES.has(mode)) {
      throw refusal(
        `${tree} holds a non-regular entry (mode ${mode}): ${file}`
      );
    }
  }
};

const assertNoLinks = (dir: string) => {
  for (const entry of fs.readdirSync(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isSymbolicLink()) {
      throw refusal(
        `Captured tree holds a link: ${path.join(entry.parentPath, entry.name)}`
      );
    }
  }
};

/** An absent or empty directory takes the capture; anything else stays untouched. */
const assertDestinationFree = (destination: string) => {
  if (
    fs.existsSync(destination) &&
    !(
      fs.statSync(destination).isDirectory() &&
      fs.readdirSync(destination).length === 0
    )
  ) {
    throw refusal(`Controller destination ${destination} already exists`);
  }
};

/** The first existing config of the checkout when Git ignores it; a tracked config stays as committed. */
const ignoredActiveConfig = async (deps: GitDeps, root: string) => {
  const config = readConfig(path.join(root, SKILL_TREE));

  if (config.state === "absent") {
    return null;
  }

  const file = config.path;
  const name = path.basename(file);
  const args = ["check-ignore", "-q", "--", `${SKILL_TREE}/${name}`];
  const checked = await git(deps, root, args);

  if (checked.exit === 1) {
    return null;
  }

  if (checked.exit !== 0) {
    throw gitFault(args, root, checked);
  }

  const fault = (detail: string) =>
    refusal(`Active config ${file} is unreadable or invalid: ${detail}`);

  if (config.state === "unreadable") {
    throw fault(config.message);
  }

  try {
    if (!fs.lstatSync(file).isFile()) {
      throw new Error("not a regular file");
    }

    return { name, bytes: fs.readFileSync(file) };
  } catch (error) {
    throw fault(errorMessage(error));
  }
};

export interface CaptureOptions {
  sessionDir: string;
  repositoryRoot: string;
  host: PlatformId;
  ref: string | undefined;
  deps: GitDeps;
}

/** Writes `<session>/controller/<commit>/` and its inventory; any refusal removes every partial write. */
export const captureController = async ({
  sessionDir,
  repositoryRoot,
  host,
  ref,
  deps,
}: CaptureOptions) => {
  const session = reactivateSession(path.resolve(sessionDir), repositoryRoot);
  const root = readManifest(session).repositoryRoot;
  const commit = await resolveCommit(deps, root, ref ?? "HEAD");
  const tree = `${commit}:${SKILL_TREE}`;

  const controller = path.join(session, "controller");
  const controllerExisted = fs.existsSync(controller);

  // A controller folder that links out of the session must refuse before any write.
  if (controllerExisted) {
    containedSessionPath(session, "controller");
  }

  const destinationRelative = `controller/${commit}`;
  const destination = path.join(controller, commit);
  const inventory = path.join(controller, `inventory-${commit}.json`);

  assertDestinationFree(destination);

  await assertRegularFiles(deps, root, tree);

  const stagingRelative = `controller/.stage-${crypto.randomUUID()}`;
  const staging = path.join(session, ...stagingRelative.split("/"));
  const index = `${staging}.index`;
  let published = false;
  let inventoried = false;
  let captured = false;

  try {
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    containedSessionPath(session, stagingRelative);

    // NOTE: a temporary index keeps the repository index and working tree untouched; `core.autocrlf=false` keeps the bytes equal to the committed blobs.
    const env = { GIT_INDEX_FILE: index };
    await gitOk(deps, root, ["read-tree", tree], env);

    await gitOk(
      deps,
      root,
      [
        "-c",
        "core.autocrlf=false",
        "checkout-index",
        "-a",
        `--prefix=${toPosixPath(staging)}/`,
      ],
      env
    );

    assertNoLinks(staging);

    const config = await ignoredActiveConfig(deps, root);

    if (config !== null) {
      fs.writeFileSync(path.join(staging, config.name), config.bytes);
    }

    if (fs.existsSync(destination)) {
      fs.rmdirSync(destination);
    }

    renameRetrying(staging, destination);
    published = true;
    containedSessionPath(session, destinationRelative);

    const doctor = doctorReport({
      session,
      skillRoot: destination,
      host,
    });

    if (!doctor.ok || doctor.integrity.status !== "ok") {
      const problems = doctor.config.problems.join("; ");

      throw refusal(
        `Doctor refused the captured controller: ${doctor.reason ?? `integrity ${doctor.integrity.status}`}${problems ? `; ${problems}` : ""}`
      );
    }

    inventoried = true;

    fs.writeFileSync(
      inventory,
      `${JSON.stringify(generateSkillHashes(destination), null, 2)}\n`
    );

    captured = true;

    return { path: destination, commit, inventory, doctor };
  } catch (error) {
    if (inventoried) {
      fs.rmSync(inventory, { force: true });
    }

    if (published) {
      fs.rmSync(destination, { recursive: true, force: true });
    }

    throw error;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });

    for (const file of [index, `${index}.lock`]) {
      fs.rmSync(file, { force: true });
    }

    if (!captured && !controllerExisted) {
      try {
        fs.rmdirSync(controller);
      } catch {
        // NOTE: a folder another capture filled meanwhile stays.
      }
    }
  }
};
