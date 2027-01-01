import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { ToolError } from "../lib/tool-error.ts";
import type { LaunchRole } from "./domain/dispatch-role.ts";
import { isRelativeLinkTarget } from "./template-blocks.ts";

export const DISPATCH_RULES_ROLES = [
  "host",
  "child-orchestrator",
  "explorer",
  "verifier-lead",
] as const satisfies readonly (LaunchRole | "host")[];

export type DispatchRulesRole = (typeof DISPATCH_RULES_ROLES)[number];

export interface DispatchRulesInput {
  skillRoot: string;
  role: DispatchRulesRole;
  /** The orchestrator host; null renders the template blocks without host-file blocks. */
  platform: PlatformId | null;
  hostOs: NodeJS.Platform;
  diagnostics: boolean;
  utility: { launchAs: string } | null;
}

const UNCONFIGURED =
  "Utility tier entry for this host is not configured; the orchestrator reports a blocker.";

/** A marked block opens with `role: a, b` and closes with the same list, each marker alone on its line. */
const ROLE_BLOCK =
  /<!--[ \t]*role:[ \t]*(?<roles>[^\r\n]*?)[ \t]*-->\r?\n(?<body>[\s\S]*?)<!--[ \t]*\/role:[ \t]*\k<roles>[ \t]*-->\r?\n?/gu;

const listsRole = (roles: string, role: DispatchRulesRole) =>
  roles.split(",").some((listed) => listed.trim() === role);

const selectRoleBlocks = (text: string, role: DispatchRulesRole) =>
  text.replaceAll(ROLE_BLOCK, (_, roles: string, body: string) =>
    listsRole(roles, role) ? body : ""
  );

const readSource = (file: string) => {
  try {
    return fs.readFileSync(file, "utf-8").replaceAll("\r\n", "\n");
  } catch (error) {
    throw new ToolError(
      "fault",
      `Dispatch rules source ${file} cannot be read: ${errorMessage(error)}`
    );
  }
};

/** A recipient has no skill-root base. */
const absoluteLinks = (text: string, directory: string) =>
  text.replaceAll(
    /\[(?<label>[^\]]+)\]\((?<target>[^)\s]+)\)/gu,
    (link, label: string, target: string) => {
      if (!isRelativeLinkTarget(target)) {
        return link;
      }

      const [file = "", ...anchor] = target.split("#");

      return `[${label}](<${path.resolve(directory, file)}${anchor.length > 0 ? `#${anchor.join("#")}` : ""}>)`;
    }
  );

const roleSections = (source: string, role: DispatchRulesRole) => {
  const kept = selectRoleBlocks(source, role);
  const title = /^# (?<title>.+)$/mu.exec(kept)?.groups?.["title"] ?? "";

  const body = kept
    .replace(/^# .+$/mu, "")
    .split(/^(?=## )/mu)
    .filter((part) => part.replace(/^## .*$/mu, "").trim() !== "")
    .join("\n")
    .replaceAll(/\n{3,}/gu, "\n\n")
    .trim();

  return { title, body };
};

const sourceSection = (
  file: string,
  role: DispatchRulesRole,
  directory: string
) => {
  const { title, body } = roleSections(readSource(file), role);

  return body === ""
    ? ""
    : absoluteLinks(
        `## ${title}\n\n${body.replaceAll(/^## /gmu, "### ")}`,
        directory
      );
};

// NOTE: a pointer keeps the collection rules out of every host brief; the read keeps a missing file fail-closed.
const diagnosticsPointer = (references: string) => {
  readSource(path.join(references, "diagnostics.md"));

  return absoluteLinks(
    "## Diagnostics\n\nIn the turn it happens, note in `<session>/.state/retro.json` whatever in Dispatch misled, slowed or failed anyone (e.g. a guess, workaround, rework), and each grounding round. Read [diagnostics rules](diagnostics.md) before your first note and at each verb's final handoff, to finish and render them (`[]` if none).",
    references
  );
};

export const renderDispatchRules = (input: DispatchRulesInput) => {
  const { skillRoot, role, platform, hostOs, diagnostics, utility } = input;

  const references = path.join(skillRoot, "references");
  const templates = path.join(references, "templates");
  const hosts = path.join(references, "hosts");

  const template = roleSections(
    readSource(path.join(templates, "dispatch-rules.md")),
    role
  ).body;

  const dispatchRules = absoluteLinks(template, templates).replace(
    "{{utilityLaunch}}",
    () =>
      utility
        ? `Utility tier for this host — ${utility.launchAs}.`
        : UNCONFIGURED
  );

  return [
    dispatchRules,
    ...(platform === null
      ? []
      : [sourceSection(path.join(hosts, `${platform}.md`), role, hosts)]),
    ...(hostOs === "win32"
      ? [sourceSection(path.join(hosts, "windows.md"), role, hosts)]
      : []),
    ...(diagnostics && (role === "host" || role === "child-orchestrator")
      ? [diagnosticsPointer(references)]
      : []),
  ]
    .filter((section) => section !== "")
    .join("\n\n");
};
