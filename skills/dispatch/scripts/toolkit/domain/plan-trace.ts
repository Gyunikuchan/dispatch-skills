// Traceability of a parsed plan to its governing design increment and spec.
import { escapeRegExp } from "../../lib/escape-regexp.ts";
import { defined } from "./defined.ts";
import { lint } from "./plan-schema.ts";
import { toPosixPath } from "./relative-path.ts";
import type { LintDefect, ParsedPlan, PlanChange } from "./types.ts";

const normalizeScopePath = (value: string) =>
  toPosixPath(value).replace(/^\.\//u, "");

const incrementPathMatches: (file: string, scope: string) => boolean = (
  file,
  scope
) => {
  const target = normalizeScopePath(file);
  const pattern = normalizeScopePath(scope);

  if (
    target.split("/").some((part) => part === "." || part === "..") ||
    target.startsWith("/") ||
    /^[a-z]:/iu.test(target)
  ) {
    return false;
  }

  if (pattern.endsWith("/")) {
    return target.startsWith(pattern);
  }

  const braces = /\{(?<cap1>[^{}]+)\}/u.exec(pattern);

  if (braces) {
    return defined(braces[1])
      .split(",")
      .some((part) =>
        incrementPathMatches(target, pattern.replace(braces[0], part))
      );
  }

  let expression = "";

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern.charAt(i);

    if (ch === "*" && pattern[i + 1] === "*") {
      i += 1;

      if (pattern[i + 1] === "/") {
        i += 1;
        expression += "(?:.*/)?";
      } else {
        expression += ".*";
      }
    } else if (ch === "*") {
      expression += "[^/]*";
    } else if (ch === "?") {
      expression += "[^/]";
    } else {
      expression += escapeRegExp(ch);
    }
  }

  return new RegExp(`^${expression}$`, "u").test(target);
};

/** One warning per change path outside the increment's Paths, on that change's line. */
export const outsideIncrementWarnings = (
  changes: readonly PlanChange[],
  paths: readonly string[],
  increment: string
) =>
  changes.flatMap(({ path, line }) =>
    paths.some((owned) => incrementPathMatches(path, owned))
      ? []
      : [
          lint(
            "outside-increment",
            line,
            `Plan path ${path} is outside increment ${increment} Paths.`
          ),
        ]
  );

export interface DesignBinding {
  path: string;
  revision: string;
  increment: string;
  paths?: readonly string[];
}

const traceDefect = (message: string, line: number | null = null) =>
  lint("design-traceability", line, message);

const approvedTraceDefects = (
  plan: ParsedPlan,
  binding: DesignBinding,
  value: (name: string) => string | undefined
) => {
  const defects: LintDefect[] = [];
  const parent = plan.box["Parent"]?.replaceAll("`", "").trim();

  if (parent !== `${binding.path} · ${binding.increment}`) {
    defects.push(
      traceDefect(`Parent must equal ${binding.path} · ${binding.increment}.`)
    );
  }

  if (value("Approved revision") !== binding.revision) {
    defects.push(
      traceDefect(`Approved revision must equal ${binding.revision}.`)
    );
  }

  const inherited = value("Increment ID and inherited contract") ?? "";

  if (!new RegExp(`^${binding.increment}(?:\\s|$)`, "u").test(inherited)) {
    defects.push(
      traceDefect(
        `Increment ID and inherited contract must name ${binding.increment}.`
      )
    );
  } else if (
    inherited.slice(binding.increment.length).replace(/^[\s:—–-]+/u, "") === ""
  ) {
    defects.push(
      traceDefect(
        `Increment ID and inherited contract must summarize ${binding.increment} after its ID.`
      )
    );
  }

  for (const key of ["Prerequisite evidence", "Acceptance mapping"]) {
    const entry = value(key);

    if (entry === undefined || entry === "") {
      defects.push(
        traceDefect(`### Technical-Design Traceability requires ${key}.`)
      );
    }
  }

  return defects;
};

/** Admission uses the journal-owned design binding, never artifact metadata as approval. */
export const validateDesignTraceability = (
  plan: ParsedPlan,
  binding: DesignBinding
): LintDefect[] => {
  const trace = plan.traceability;

  if (!trace) {
    return [
      traceDefect(
        "### Technical-Design Traceability under ## Agent Details is required for a design-bound plan."
      ),
    ];
  }

  const value = (name: string) =>
    Object.entries(trace)
      .find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
      ?.replaceAll("`", "")
      .trim();

  const defects: LintDefect[] = [];

  for (const change of plan.changes) {
    if (
      binding.paths &&
      !binding.paths.some((owned) => incrementPathMatches(change.path, owned))
    ) {
      defects.push(
        traceDefect(
          `Plan path ${change.path} is outside increment ${binding.increment} scope.`,
          change.line
        )
      );
    }
  }

  if (value("Approved revision") === undefined) {
    return [
      ...defects,
      traceDefect(
        "### Technical-Design Traceability requires Approved revision."
      ),
    ];
  }

  return [...defects, ...approvedTraceDefects(plan, binding, value)];
};

export const validateSpecTraceability = (
  plan: ParsedPlan,
  reqIds: readonly string[]
) => {
  const known = new Set(reqIds);
  const cited = new Set<string>();
  const defects: LintDefect[] = [];

  for (const criterion of plan.criteria) {
    for (const id of criterion.satisfies) {
      cited.add(id);

      if (!known.has(id)) {
        defects.push(
          lint(
            "unknown-requirement",
            criterion.line,
            `Criterion ${criterion.id} cites unknown requirement ${id}.`
          )
        );
      }
    }
  }

  for (const id of known) {
    if (!cited.has(id)) {
      defects.push(
        lint(
          "unsatisfied-requirement",
          null,
          `Requirement ${id} is not cited by a criterion.`
        )
      );
    }
  }

  return defects;
};
