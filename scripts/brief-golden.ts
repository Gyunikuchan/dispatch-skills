import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { toPosixPath } from "../skills/dispatch/scripts/lib/fs-ext.ts";
import { briefRenders, renderAll, withBriefFixture } from "./brief-fixture.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

export const BRIEF_GOLDEN_DIR = path.join(
  REPO_ROOT,
  "tests",
  "fixtures",
  "brief-golden"
);

const REGENERATE = "run npm run maintain";

interface BriefGoldenOptions {
  /** Directory that holds the throwaway fixture; defaults to the OS temp directory. */
  fixtureParent?: string;
  /** Skill tree that the fixture copies; defaults to this checkout's. Its config files never reach a render. */
  skillRoot?: string;
}

// SECTION: Renders

// NOTE: diagnostics are on so the host and child-orchestrator goldens show their fullest variant.
/** Renders every brief type from the fixed inputs in a throwaway session and removes it; maps file name to portable text. */
export const renderBriefGoldens = async (options: BriefGoldenOptions = {}) =>
  await withBriefFixture(
    {
      ...options,
      skillRoot:
        options.skillRoot ?? path.join(REPO_ROOT, "skills", "dispatch"),
      diagnostics: true,
    },
    async (fixture) => {
      const rendered = await renderAll(fixture, briefRenders(fixture));

      return new Map(
        rendered.map(({ name, portable }) => [`${name}.md`, portable])
      );
    }
  );

// SECTION: Golden files

const goldenLabel = (dir: string, name: string) =>
  toPosixPath(path.relative(REPO_ROOT, path.join(dir, name)));

/** One message per golden that differs, is missing or has no render; each names the regenerate command. */
export const compareBriefGoldens = (
  dir: string,
  rendered: ReadonlyMap<string, string>
) => {
  const errors: string[] = [];

  for (const [name, text] of rendered) {
    const file = path.join(dir, name);

    if (!fs.existsSync(file)) {
      errors.push(`${goldenLabel(dir, name)}: golden missing; ${REGENERATE}`);
    } else if (fs.readFileSync(file, "utf-8") !== text) {
      errors.push(
        `${goldenLabel(dir, name)}: golden differs from the render; ${REGENERATE}`
      );
    }
  }

  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!rendered.has(name)) {
        errors.push(
          `${goldenLabel(dir, name)}: unexpected file, no brief type renders it; ${REGENERATE}`
        );
      }
    }
  }

  return errors;
};

/** Replaces the directory content with the renders. */
export const writeBriefGoldens = (
  dir: string,
  rendered: ReadonlyMap<string, string>
) => {
  fs.mkdirSync(dir, { recursive: true });

  for (const name of fs.readdirSync(dir)) {
    if (!rendered.has(name)) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  }

  for (const [name, text] of rendered) {
    fs.writeFileSync(path.join(dir, name), text);
  }
};

/** Checks the goldens, or rewrites them in generation mode; returns the errors. */
export const briefGolden = async (check: boolean, dir = BRIEF_GOLDEN_DIR) => {
  const rendered = await renderBriefGoldens();

  if (check) {
    return compareBriefGoldens(dir, rendered);
  }

  writeBriefGoldens(dir, rendered);

  return [];
};
