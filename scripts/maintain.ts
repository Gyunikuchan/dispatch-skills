import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { errorMessage } from "../skills/dispatch/scripts/lib/fs-ext.ts";
import { generateSkillHashes } from "../skills/dispatch/scripts/lib/integrity.ts";
import { isEntry } from "../skills/dispatch/scripts/lib/node-fs-ext.ts";
import {
  ACTION_CONTRACTS,
  GENERATED_MARKER,
  SESSION_CONTRACTS,
  renderCallTable,
} from "../skills/dispatch/scripts/toolkit/contracts.ts";
import { headingSlug } from "../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { briefGolden } from "./brief-golden.ts";
import { pointerErrors } from "./doc-links.ts";
import { VERBS } from "./reading-size.ts";

const TOOLKIT = "references/toolkit.md";
const HEURISTICS = "scripts/toolkit/domain/diagnostics-heuristics.ts";
const COMPONENTS = "scripts/toolkit/domain/components.ts";
const QUALITY_BAR = "references/templates/quality-bar.md";
const QUALITY_BAR_COPY = "references/quality-bar.md";
const COMMENT_ONLY_LINE = /^<!--(?:(?!-->).)*-->$/u;
const INLINE_COMMENT = /<!--.*?-->/gu;
const RELATIVE_LINK = /\]\((?<target>[^)\s]+)\)/gu;

const TABLE_HEADING = "### call table";
const COMMAND_PREFIX = /^(?:\r?\n)*/u;

interface ContractRegion {
  heading: string;
  text: string;
  prefix: string;
}

const contractRegions = () => {
  const regions = new Map<string, ContractRegion>([
    [
      "call-table",
      {
        heading: TABLE_HEADING,
        text: renderCallTable().slice(TABLE_HEADING.length + 1),
        prefix: "",
      },
    ],
  ]);

  for (const [heading, { arguments: args }] of Object.entries(
    ACTION_CONTRACTS
  )) {
    regions.set(`action:${headingSlug(heading)}`, {
      heading: `### ${heading}`,
      text: `\`${args}\``,
      prefix: "Arguments: ",
    });
  }

  for (const [action, { arguments: args }] of Object.entries(
    SESSION_CONTRACTS
  )) {
    regions.set(`session:${action}`, {
      heading: `### session ${action}`,
      text: `\`${args}\``,
      prefix: "",
    });
  }

  return regions;
};

/** Validates governed delimiters and replaces only the content between each pair. */
export const renderContractRegions = (markdown: string) => {
  const regions = contractRegions();

  const errors: string[] = [];
  const drift: string[] = [];

  const headings = [
    ...markdown.matchAll(/^(?<heading>#{1,3} [^\r\n]+)\r?\n/gmu),
  ];

  const seen = new Set<string>();
  let open: { id: string; index: number; end: number } | undefined;

  let cursor = 0;
  let text = "";

  for (const marker of markdown.matchAll(GENERATED_MARKER)) {
    // The id group is mandatory in GENERATED_MARKER; the default only satisfies the indexed type.
    const [token, closing, id = ""] = marker;
    const { index } = marker;
    const end = index + token.length;
    const region = regions.get(id);
    const label = `${TOOLKIT}: ${region?.heading ?? id}`;

    if (region === undefined) {
      errors.push(`${label}: unknown generated marker`);
    }

    if (closing === undefined || closing === "") {
      if (seen.has(id)) {
        errors.push(`${label}: duplicate opening marker`);
      }

      seen.add(id);

      if (open !== undefined) {
        errors.push(
          `${TOOLKIT}: ${open.id}: opening marker before closing marker`
        );
      }

      open = { id, index, end };
      continue;
    }

    if (open?.id !== id) {
      errors.push(`${label}: unmatched closing marker`);
      continue;
    }

    if (region !== undefined && open !== undefined) {
      const placement = resolvePlacement(
        markdown,
        headings,
        region,
        open,
        index,
        end,
        id
      );

      if (placement.correct) {
        if (placement.current !== placement.expected) {
          drift.push(`${label}: generated content differs`);
        }

        text +=
          markdown.slice(cursor, placement.bodyStart) + placement.expected;
        cursor = index;
      } else {
        errors.push(`${label}: generated markers at the wrong boundary`);
      }
    }

    open = undefined;
  }

  if (open !== undefined) {
    errors.push(`${TOOLKIT}: ${open.id}: missing closing marker`);
  }

  for (const [id, { heading }] of regions) {
    if (!seen.has(id)) {
      errors.push(`${TOOLKIT}: ${heading}: missing opening marker`);
    }
  }

  return {
    text: errors.length ? markdown : text + markdown.slice(cursor),
    errors,
    drift,
  };
};

const resolvePlacement = (
  markdown: string,
  headings: RegExpMatchArray[],
  region: ContractRegion,
  open: { id: string; index: number; end: number },
  index: number,
  end: number,
  id: string
) => {
  const headingIndex = headings.findIndex(
    (heading) => heading[1] === region.heading
  );

  const heading = headings[headingIndex];

  const sectionStart =
    heading === undefined || heading.index === undefined
      ? -1
      : heading.index + heading[0].length;

  const sectionEnd = headings[headingIndex + 1]?.index ?? markdown.length;
  const table = id === "call-table";
  // A session opener needs its own line so Markdown parses the command paragraph.
  const standalone = table || id.startsWith("session:");

  const delimiterNewline = standalone
    ? (/^\r?\n/u.exec(markdown.slice(open.end))?.[0] ?? "")
    : "";

  const bodyStart = open.end + delimiterNewline.length;
  const before = markdown.slice(sectionStart, open.index);
  const current = markdown.slice(bodyStart, index);

  const correct =
    sectionStart >= 0 &&
    open.index >= sectionStart &&
    index < sectionEnd &&
    (!standalone || delimiterNewline !== "") &&
    (table
      ? before === "" &&
        (current === "" || current.endsWith("\n")) &&
        /^(?:\r?\n)+$/u.test(markdown.slice(end, sectionEnd))
      : before.replace(COMMAND_PREFIX, "") === region.prefix &&
        /^`[^`\r\n]+`$/u.test(current));

  const expected =
    delimiterNewline === "\r\n"
      ? region.text.replaceAll("\n", "\r\n")
      : region.text;

  return { bodyStart, current, expected, correct };
};

/** Each toolkit action's handler module, found by export identity so the map follows `ACTION_CONTRACTS` and its imports. */
const toolModules = async (toolkitDir: string) => {
  const modules = await Promise.all(
    fs
      .readdirSync(toolkitDir)
      .filter((name) => name.endsWith(".ts"))
      .map(async (name) => {
        const namespace: unknown = await import(
          pathToFileURL(path.join(toolkitDir, name)).href
        );

        return {
          name: path.basename(name, ".ts"),
          exports: Object.values(namespace ?? {}),
        };
      })
  );

  const errors: string[] = [];
  const map = new Map<string, string>();

  for (const [action, { handler }] of Object.entries(ACTION_CONTRACTS)) {
    const owners = modules.filter(({ exports }) => exports.includes(handler));
    const [owner] = owners;

    if (owners.length === 1 && owner !== undefined) {
      map.set(action, owner.name);
    } else {
      errors.push(
        `${action}: handler must be exported by exactly one toolkit module (found ${owners.length})`
      );
    }
  }

  return { map, errors };
};

/** Regenerates the marked lines of one script; check mode reports drift instead of writing. */
const refreshRegion = (
  skillDir: string,
  relative: string,
  name: string,
  lines: readonly string[],
  check: boolean
) => {
  const file = path.join(skillDir, relative);
  const source = fs.readFileSync(file, "utf-8");

  const region = new RegExp(
    `(?<start> {2}// BEGIN GENERATED: ${name})(?<eol>\\r?\\n)[\\s\\S]*?(?<end> {2}// END GENERATED: ${name})`,
    "u"
  );

  if (!region.test(source)) {
    return [`${relative}: missing markers of the generated ${name}`];
  }

  const generated = source.replace(
    region,
    (_match, start: string, eol: string, end: string) =>
      [start, ...lines, end].join(eol)
  );

  if (generated === source) {
    return [];
  }

  if (check) {
    return [
      `${relative}: generated ${name} differ; run node scripts/maintain.ts`,
    ];
  }

  fs.writeFileSync(file, generated);

  return [];
};

/** Regenerates the H8 tool-module map. */
const refreshToolModules = async (skillDir: string, check: boolean) => {
  const { map, errors } = await toolModules(
    path.join(skillDir, "scripts/toolkit")
  );

  return errors.length
    ? errors.map((error) => `${HEURISTICS}: ${error}`)
    : refreshRegion(
        skillDir,
        HEURISTICS,
        "tool modules",
        [...map].map(
          ([action, module]) =>
            `  ${JSON.stringify(action)}: ${JSON.stringify(module)},`
        ),
        check
      );
};

/** One line per shipped file, or per directory and extension with several, which `files` expands. */
const componentLines = (shipped: readonly string[]) => {
  const groups = Map.groupBy(shipped, (file) =>
    path.posix.dirname(file) === "."
      ? file
      : `${path.posix.dirname(file)}:${path.posix.extname(file)}`
  );

  return [...groups.values()].map((group) => {
    const [first = ""] = group;

    if (group.length === 1) {
      return `  ${JSON.stringify(first)},`;
    }

    const extension = path.posix.extname(first);
    const names = group.map((file) => path.posix.basename(file, extension));

    return `  ...files(${JSON.stringify(path.posix.dirname(first))}, ${JSON.stringify(names)}, ${JSON.stringify(extension)}),`;
  });
};

/** Regenerates the list of shipped files that a finding can name. */
const refreshComponents = (skillDir: string, check: boolean) =>
  refreshRegion(
    skillDir,
    COMPONENTS,
    "diagnostic components",
    componentLines(Object.keys(generateSkillHashes(skillDir))),
    check
  );

/** Rebases a relative link from the templates directory to the directory of the copy; same-document and external targets stay. */
const rebaseLink = (target: string) => {
  if (target.startsWith("#") || /^[a-z][a-z0-9+.-]*:/iu.test(target)) {
    return target;
  }

  const hash = target.indexOf("#");
  const file = hash === -1 ? target : target.slice(0, hash);
  const anchor = hash === -1 ? "" : target.slice(hash);
  const resolved = path.posix.join(path.posix.dirname(QUALITY_BAR), file);

  return (
    path.posix.relative(path.posix.dirname(QUALITY_BAR_COPY), resolved) + anchor
  );
};

/** The agent-read copy of the quality bar: no HTML comment, and each relative link rebased to the copy's directory. */
export const qualityBarCopy = (source: string) => {
  const kept: string[] = [];
  const lines = source.split(/\r?\n/u);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (COMMENT_ONLY_LINE.test(line)) {
      if (lines[index + 1]?.trim() === "") {
        index += 1;
      }

      continue;
    }

    kept.push(line.replaceAll(INLINE_COMMENT, ""));
  }

  return kept
    .join("\n")
    .replace(/\n*$/u, "\n")
    .replaceAll(
      RELATIVE_LINK,
      (_match, target: string) => `](${rebaseLink(target)})`
    );
};

/** Writes the copy in generation mode; check mode reports it when it differs from the source or is missing. */
const syncQualityBarCopy = (skillDir: string, check: boolean) => {
  const file = path.join(skillDir, QUALITY_BAR_COPY);

  const expected = qualityBarCopy(
    fs.readFileSync(path.join(skillDir, QUALITY_BAR), "utf-8")
  );

  const current = fs.existsSync(file)
    ? fs.readFileSync(file, "utf-8")
    : undefined;

  if (current === expected) {
    return [];
  }

  if (check) {
    return [
      `${QUALITY_BAR_COPY}: generated copy is stale or missing; run node scripts/maintain.ts`,
    ];
  }

  fs.writeFileSync(file, expected);

  return [];
};

/** Checks the checkout, writing only an updated contract or copy in generation mode. */
export const maintain = (skillDir: string, check: boolean) => {
  const read = (relative: string) =>
    fs.readFileSync(path.join(skillDir, relative), "utf-8");

  // The copy is written first so that the links to it resolve in the same run that creates it.
  const copyErrors = syncQualityBarCopy(skillDir, check);

  const markdown = read(TOOLKIT);
  const result = renderContractRegions(markdown);

  const errors = [
    ...copyErrors,
    ...result.errors,
    ...[
      "SKILL.md",
      ...VERBS.map((verb) => `references/verbs/${verb}.md`),
    ].flatMap((guide) => pointerErrors(guide, read)),
    ...(check ? result.drift : []),
  ];

  if (errors.length === 0 && !check && result.text !== markdown) {
    fs.writeFileSync(path.join(skillDir, TOOLKIT), result.text);
  }

  return errors;
};

const main = async (args: readonly string[]) => {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
    process.stderr.write("Usage: node scripts/maintain.ts [--check]\n");

    return 2;
  }

  try {
    const skillDir = fileURLToPath(
      new URL("../skills/dispatch/", import.meta.url)
    );

    const check = args[0] === "--check";

    const errors = [
      ...maintain(skillDir, check),
      ...(await refreshToolModules(skillDir, check)),
      ...refreshComponents(skillDir, check),
    ];

    // NOTE: goldens embed contract-governed text, so they regenerate only from contracts that validate.
    if (errors.length === 0) {
      errors.push(...(await briefGolden(check)));
    }

    for (const error of errors) {
      process.stderr.write(`${error}\n`);
    }

    return errors.length ? 1 : 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);

    return 1;
  }
};

if (isEntry(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
