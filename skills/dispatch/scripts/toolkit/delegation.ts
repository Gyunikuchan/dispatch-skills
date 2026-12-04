import fs from "node:fs";
import path from "node:path";

import type { ProviderKey } from "../lib/platform.ts";
import { DEFAULT_RESEARCH_REPLY_LIMIT } from "./domain/context.ts";
import { ToolError } from "./output.ts";
import { fillSlots } from "./template-blocks.ts";

const ROLES = ["host", "child-orchestrator", "writer", "explorer"] as const;

export type DelegationRole = (typeof ROLES)[number];

export interface DelegationInput {
  skillRoot: string;
  role: DelegationRole;
  /** The orchestrator host; null renders the template blocks without host-file blocks. */
  platform: ProviderKey | null;
  osPlatform: NodeJS.Platform;
  diagnostics: boolean;
  /** The host's utility entry; the host role ignores it. */
  utility: { launchAs: string; contextLimit: number } | null;
}

const UNCONFIGURED =
  "Utility tier entry for this host is not configured; the orchestrator reports a blocker.";

/** A marked block opens with `role: a, b` and closes with the same list, each marker alone on its line. */
const ROLE_BLOCK =
  /<!--[ \t]*role:[ \t]*(?<roles>[^\r\n]*?)[ \t]*-->\r?\n(?<body>[\s\S]*?)<!--[ \t]*\/role:[ \t]*\k<roles>[ \t]*-->\r?\n?/gu;

const isRole = (value: string): value is DelegationRole =>
  ROLES.some((role) => role === value);

/** Keeps the body of each block whose role list holds `role` and drops every other block. */
const selectRoleBlocks = (text: string, role: DelegationRole) =>
  text.replaceAll(ROLE_BLOCK, (_, roles: string, body: string) =>
    roles.split(",").some((listed) => listed.trim() === role) ? body : ""
  );

const readSource = (file: string) => {
  try {
    return fs.readFileSync(file, "utf-8").replaceAll("\r\n", "\n");
  } catch (error) {
    throw new ToolError(
      2,
      "fault",
      `Delegation source ${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`
    );
  }
};

/** Rewrites relative links to absolute angle-bracket targets, so a recipient with no skill-root base can follow them and `assertFilled` finds no relative link. */
const absoluteLinks = (text: string, directory: string) =>
  text.replaceAll(
    /\[(?<label>[^\]]+)\]\((?<target>[^)\s]+)\)/gu,
    (link, label: string, target: string) => {
      if (/^(?:#|<|[a-zA-Z][a-zA-Z0-9+.-]*:)/u.test(target)) {
        return link;
      }

      const [file = "", ...anchor] = target.split("#");

      return `[${label}](<${path.resolve(directory, file)}${anchor.length > 0 ? `#${anchor.join("#")}` : ""}>)`;
    }
  );

/** One source file for a role: the H1 title, and the `##` sections that keep text after block selection; a heading whose section is empty goes. */
const roleSections = (source: string, role: DelegationRole) => {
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

/** A host, OS or diagnostics file as one `##` section of the brief, with its own headings one level lower. */
const sourceSection = (
  file: string,
  role: DelegationRole,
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

/** The role- and platform-filtered delegation rules: template blocks, then host, Windows (win32) and diagnostics (host and child orchestrator) sections. */
export const renderDelegation = (input: DelegationInput) => {
  const { skillRoot, role, platform, osPlatform, diagnostics, utility } = input;

  if (!isRole(role)) {
    throw new ToolError(
      1,
      "invalid-input",
      `Unknown delegation role ${String(role)}; expected one of ${ROLES.join(", ")}`
    );
  }

  const references = path.join(skillRoot, "references");
  const templates = path.join(references, "templates");
  const hosts = path.join(references, "hosts");
  const entry = role === "host" ? null : utility;

  const template = roleSections(
    readSource(path.join(templates, "delegation.md")),
    role
  ).body;

  const delegation = absoluteLinks(
    fillSlots("delegation", template, {
      utilityLaunch: entry
        ? `Utility tier for this host — ${entry.launchAs}.`
        : UNCONFIGURED,
      contextLimit: entry
        ? `${entry.contextLimit.toLocaleString("en-US")} tokens`
        : "not configured",
      replyLimit: DEFAULT_RESEARCH_REPLY_LIMIT.toLocaleString("en-US"),
    }),
    templates
  );

  return [
    delegation,
    ...(platform === null
      ? []
      : [sourceSection(path.join(hosts, `${platform}.md`), role, hosts)]),
    ...(osPlatform === "win32"
      ? [sourceSection(path.join(hosts, "windows.md"), role, hosts)]
      : []),
    ...(diagnostics && (role === "host" || role === "child-orchestrator")
      ? [
          sourceSection(
            path.join(references, "diagnostics.md"),
            role,
            references
          ),
        ]
      : []),
  ]
    .filter((section) => section !== "")
    .join("\n\n");
};
