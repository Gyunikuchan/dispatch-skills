import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { escapeRegExp } from "../skills/dispatch/scripts/lib/escape-regexp.ts";
import { errorMessage } from "../skills/dispatch/scripts/lib/fs-ext.ts";
import { generateSkillHashes } from "../skills/dispatch/scripts/lib/integrity.ts";
import { isEntry } from "../skills/dispatch/scripts/lib/node-fs-ext.ts";
import {
  ACTION_CONTRACTS,
  renderCallTable,
} from "../skills/dispatch/scripts/toolkit/contracts.ts";
import { filterBullets } from "../skills/dispatch/scripts/toolkit/domain/quality-bar.ts";
import {
  isToolAction,
  USAGE,
} from "../skills/dispatch/scripts/toolkit/domain/tool-actions.ts";
import { briefGolden } from "./brief-golden.ts";
import { rebaseLinks, TOOLKIT } from "./doc-links.ts";

const HEURISTICS = "scripts/toolkit/domain/diagnostics-heuristics.ts";
const COMPONENTS = "scripts/toolkit/domain/components.ts";
const QUALITY_BAR = "references/templates/quality-bar.md";
const QUALITY_BAR_COPY = "references/quality-bar.md";
const COMMENT_ONLY_LINE = /^<!--(?:(?!-->).)*-->$/u;
const INLINE_COMMENT = /<!--.*?-->/gu;

const SIGNATURE = /`[^`\r\n]+`/u;
const TO_NEXT_HEADING = /[\s\S]*?(?=^#{1,3} )/u;

/** Per heading of toolkit.md: what stands before its generated text, the form of that text, and the text itself. */
const contractTexts = () => [
  {
    heading: "call table",
    prefix: "",
    form: TO_NEXT_HEADING,
    text: `${renderCallTable().replace("### call table\n", "")}\n`,
  },
  ...Object.entries(USAGE).map(([heading, usageLine]) => ({
    heading,
    prefix: isToolAction(heading) ? "Arguments: " : "",
    form: SIGNATURE,
    text: `\`${usageLine}\``,
  })),
];

export const renderContracts = (markdown: string) => {
  const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
  const errors: string[] = [];
  const drift: string[] = [];
  let text = markdown;

  for (const contract of contractTexts()) {
    const label = `${TOOLKIT}: ### ${contract.heading}`;
    const expected = contract.text.replaceAll("\n", eol);

    const place = new RegExp(
      `(?<=^### ${escapeRegExp(contract.heading)}(?:\\r?\\n)+${contract.prefix})${contract.form.source}`,
      "mu"
    );

    const current = place.exec(text)?.[0];

    if (current === undefined) {
      errors.push(
        `${label}: heading missing, or its text does not start with the generated content`
      );
    } else if (current !== expected) {
      drift.push(`${label}: generated content differs`);
      text = text.replace(place, () => expected);
    }
  }

  return { text, errors, drift };
};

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

const refreshComponents = (skillDir: string, check: boolean) =>
  refreshRegion(
    skillDir,
    COMPONENTS,
    "diagnostic components",
    componentLines(Object.keys(generateSkillHashes(skillDir))),
    check
  );

export const qualityBarCopy = (source: string) => {
  const kept: string[] = [];

  const lines = filterBullets(
    source,
    (audiences) => audiences.length !== 1 || audiences[0] !== "writer"
  ).split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (!COMMENT_ONLY_LINE.test(line)) {
      kept.push(line.replaceAll(INLINE_COMMENT, ""));
    } else if (lines[index + 1]?.trim() === "") {
      index += 1;
    }
  }

  return rebaseLinks(
    kept.join("\n").replace(/\n*$/u, "\n"),
    QUALITY_BAR,
    QUALITY_BAR_COPY
  );
};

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

export const maintain = (skillDir: string, check: boolean) => {
  const copyErrors = syncQualityBarCopy(skillDir, check);

  const file = path.join(skillDir, TOOLKIT);
  const markdown = fs.readFileSync(file, "utf-8");
  const { text, errors, drift } = renderContracts(markdown);

  if (!check && text !== markdown) {
    fs.writeFileSync(file, text);
  }

  return [...copyErrors, ...errors, ...(check ? drift : [])];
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
