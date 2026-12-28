import { escapeRegExp } from "../../lib/escape-regexp.ts";
import { toPosixPath } from "../../lib/fs-ext.ts";
import { defined } from "./defined.ts";
import { requirementCoverage } from "./document-lint.ts";
import type { LintDefect } from "./document-lint.ts";
import { lint, TRACE_FIELDS } from "./plan-schema.ts";
import type { advisoryLint } from "./plan-schema.ts";
import type { ParsedPlan, PlanChange } from "./types.ts";

const incrementPathMatches: (file: string, scope: string) => boolean = (
  file,
  scope
) => {
  const pattern = toPosixPath(scope).replace(/^\.\//u, "");

  if (pattern.endsWith("/")) {
    return file.startsWith(pattern);
  }

  const braces = /\{(?<cap1>[^{}]+)\}/u.exec(pattern);

  if (braces) {
    return defined(braces[1])
      .split(",")
      .some((part) =>
        incrementPathMatches(file, pattern.replace(braces[0], part))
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

  return new RegExp(`^${expression}$`, "u").test(file);
};

export const outsideIncrementFindings = (
  changes: readonly PlanChange[],
  increment: string,
  paths: readonly string[],
  report: typeof advisoryLint
) =>
  changes.flatMap(({ path, line }) =>
    paths.some((owned) => incrementPathMatches(path, owned))
      ? []
      : [
          report(
            "design-traceability",
            line,
            `Plan path ${path} is outside increment ${increment} Paths.`
          ),
        ]
  );

interface DesignBinding {
  path: string;
  revision: string;
  increment: string;
}

const traceDefect = (message: string) =>
  lint("design-traceability", null, message);

/** The revision comes from the design's bytes, never from artifact metadata. */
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

  const value = (name: string) => trace[name]?.replaceAll("`", "").trim();

  const missing = Object.values(TRACE_FIELDS).filter(
    (field) => (value(field) ?? "") === ""
  );

  const defects = missing.map((field) =>
    traceDefect(`### Technical-Design Traceability requires ${field}.`)
  );

  if (plan.parent?.path !== binding.path) {
    defects.push(
      traceDefect(`Parent must equal ${binding.path} · ${binding.increment}.`)
    );
  }

  if (
    !missing.includes(TRACE_FIELDS.revision) &&
    value(TRACE_FIELDS.revision) !== binding.revision
  ) {
    defects.push(
      traceDefect(`${TRACE_FIELDS.revision} must equal ${binding.revision}.`)
    );
  }

  if (missing.includes(TRACE_FIELDS.inherited)) {
    return defects;
  }

  const inherited = value(TRACE_FIELDS.inherited) ?? "";

  if (!new RegExp(`^${binding.increment}(?:\\s|$)`, "u").test(inherited)) {
    defects.push(
      traceDefect(`${TRACE_FIELDS.inherited} must name ${binding.increment}.`)
    );
  } else if (
    inherited.slice(binding.increment.length).replace(/^[\s:—–-]+/u, "") === ""
  ) {
    defects.push(
      traceDefect(
        `${TRACE_FIELDS.inherited} must summarize ${binding.increment} after its ID.`
      )
    );
  }

  return defects;
};

export const validateSpecTraceability = (
  plan: ParsedPlan,
  reqIds: readonly string[]
) => {
  const { unknown, uncited } = requirementCoverage(
    reqIds,
    plan.criteria.flatMap(({ satisfies }) => satisfies)
  );

  return [
    ...plan.criteria.flatMap(({ id: criterion, line, satisfies }) =>
      satisfies
        .filter((id) => unknown.includes(id))
        .map((id) =>
          lint(
            "unknown-requirement",
            line,
            `Criterion ${criterion} cites unknown requirement ${id}.`
          )
        )
    ),
    ...uncited.map((id) =>
      lint(
        "unsatisfied-requirement",
        null,
        `Requirement ${id} is not cited by a criterion.`
      )
    ),
  ];
};
