import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { ToolError } from "./output.ts";
import { isRelativeLinkTarget, renderTemplate } from "./template-blocks.ts";

const ROLES = [
  "host",
  "child-orchestrator",
  "explorer",
  "verifier-lead",
] as const;

export type DispatchRulesRole = (typeof ROLES)[number];

export interface DispatchRulesInput {
  skillRoot: string;
  role: DispatchRulesRole;
  /** The orchestrator host; null renders the template blocks without host-file blocks. */
  platform: PlatformId | null;
  hostOs: NodeJS.Platform;
  diagnostics: boolean;
  /** The host's utility entry; the host role ignores it. */
  utility: { launchAs: string } | null;
}

const UNCONFIGURED =
  "Utility tier entry for this host is not configured; the orchestrator reports a blocker.";

/** A marked block opens with `role: a, b` and closes with the same list, each marker alone on its line. */
const ROLE_BLOCK =
  /<!--[ \t]*role:[ \t]*(?<roles>[^\r\n]*?)[ \t]*-->\r?\n(?<body>[\s\S]*?)<!--[ \t]*\/role:[ \t]*\k<roles>[ \t]*-->\r?\n?/gu;

const isRole = (value: string): value is DispatchRulesRole =>
  ROLES.some((role) => role === value);

const listsRole = (roles: string, role: DispatchRulesRole) =>
  roles.split(",").some((listed) => listed.trim() === role);

/** Keeps the body of each block whose role list holds `role` and drops every other block. */
const selectRoleBlocks = (text: string, role: DispatchRulesRole) =>
  text.replaceAll(ROLE_BLOCK, (_, roles: string, body: string) =>
    listsRole(roles, role) ? body : ""
  );

/** The bodies of the blocks marked for `role`, never the unmarked text around them. */
const markedBlocks = (text: string, role: DispatchRulesRole) =>
  [...text.matchAll(ROLE_BLOCK)]
    .flatMap(({ groups }) =>
      listsRole(groups?.["roles"] ?? "", role)
        ? [(groups?.["body"] ?? "").trim()]
        : []
    )
    .join("\n\n");

const readSource = (file: string) => {
  try {
    return fs.readFileSync(file, "utf-8").replaceAll("\r\n", "\n");
  } catch (error) {
    throw new ToolError(
      2,
      "fault",
      `Dispatch rules source ${file} cannot be read: ${errorMessage(error)}`
    );
  }
};

/** Rewrites relative links to absolute angle-bracket targets, so a recipient with no skill-root base can follow them and `renderTemplate` finds no relative link. */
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

/** One source file for a role: the H1 title, and the `##` sections that keep text after block selection; a heading whose section is empty goes. */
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

/** A host, OS or diagnostics file as one `##` section of the brief, with its own headings one level lower. */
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

/** The role- and platform-filtered dispatch rules: template blocks, then host, Windows (win32) and diagnostics (host and child orchestrator) sections. */
export const renderDispatchRules = (input: DispatchRulesInput) => {
  const { skillRoot, role, platform, hostOs, diagnostics, utility } = input;

  if (!isRole(role)) {
    throw new ToolError(
      1,
      "invalid-input",
      `Unknown dispatch-rules role ${String(role)}; expected one of ${ROLES.join(", ")}`
    );
  }

  const references = path.join(skillRoot, "references");
  const templates = path.join(references, "templates");
  const hosts = path.join(references, "hosts");
  const entry = role === "host" ? null : utility;

  const template = roleSections(
    readSource(path.join(templates, "dispatch-rules.md")),
    role
  ).body;

  // NOTE: the host reads `SKILL.md` itself, so only a lead brief copies its marked fallback.
  const fallback =
    role === "host"
      ? ""
      : absoluteLinks(
          markedBlocks(readSource(path.join(skillRoot, "SKILL.md")), role),
          skillRoot
        );

  const dispatchRules = renderTemplate(
    "dispatch-rules",
    absoluteLinks(template, templates),
    {
      slots: {
        fallback,
        utilityLaunch: entry
          ? `Utility tier for this host — ${entry.launchAs}.`
          : UNCONFIGURED,
      },
    }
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
