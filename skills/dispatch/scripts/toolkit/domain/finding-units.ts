import { toPosixPath } from "../../lib/fs-ext.ts";
import { defined } from "./defined.ts";
import {
  isUnresolvedLocus,
  parseCodeLocus,
  stripUnresolved,
} from "./finding-identity.ts";
import {
  CRITERION_ID_SOURCE,
  DEC_ID_SOURCE,
  documentIds,
  REQ_ID_SOURCE,
} from "./ids.ts";
import { structuralLines } from "./markdown-structure.ts";
import type { ReviewKind } from "./types.ts";

/** Where the findings of a round cluster: a plan or design section, a code declaration or file, a spec row. */
export interface FindingUnit {
  unit: string;
  findings: string[];
  hot: boolean;
  hotStreak: number;
  // An accepted MUST on the unit in the prior round drew a MUST again.
  mustRecurrence?: true;
  bytes?: number;
  delta?: number;
  growthStreak?: number;
}

const SPEC_ROW = new RegExp(
  `\\b(?:${REQ_ID_SOURCE}|${DEC_ID_SOURCE})\\b`,
  "iu"
);

const CRITERION = new RegExp(`\\b${CRITERION_ID_SOURCE}\\b`, "iu");

interface UnitFinding {
  id: string;
  locus: string;
  symbol?: string;
  // Gating severity is MUST at the next round's start.
  must: boolean;
}

interface UnitRound {
  findings: readonly UnitFinding[];
  text?: string;
  startSeq: number;
}

const normalizeHeading = (s: string) =>
  s.toLowerCase().replaceAll(/[–—]/gu, "-").replaceAll(/\s+/gu, " ").trim();

const markdownSections = (text: string | undefined) => {
  if (text === undefined) {
    return [];
  }

  const lines = text.split(/(?<=\n)/u);

  const headings = structuralLines(text).flatMap((line) => {
    const m = /^(?<cap1>#{2,3})\s+(?<cap2>.+?)\s*#*\s*$/u.exec(line.text);

    if (!m) {
      return [];
    }

    // Both groups are mandatory in the pattern.
    const [, marks = "", title = ""] = m;

    const [first] = marks === "###" ? documentIds(title) : [];
    const id = first?.index === 0 ? first : undefined;

    return [{ level: marks.length, title, id, line: line.line - 1 }];
  });

  return headings.map((h, i) => ({
    ...h,
    unit: h.id?.text ?? `§ ${h.title}`,
    bytes: Buffer.byteLength(
      lines
        .slice(
          h.line,
          headings.slice(i + 1).find((next) => next.level <= h.level)?.line ??
            lines.length
        )
        .join("")
    ),
  }));
};

export const findingUnits = (input: {
  kind: ReviewKind;
  round: number;
  rounds: readonly UnitRound[];
  ruling: (id: string, seq: number) => string | undefined;
}) => {
  const allSections = input.rounds.map((r) => markdownSections(r.text));

  const classify = (finding: UnitFinding, index: number) => {
    if (input.kind === "code") {
      const location = parseCodeLocus(finding.locus);

      if (location === null) {
        return "unresolved";
      }

      const key = toPosixPath(location.file);

      return finding.symbol === undefined ? key : `${key}::${finding.symbol}`;
    }

    const locus = stripUnresolved(finding.locus).replace(/^§\s*/u, "");
    const spec = SPEC_ROW.exec(locus)?.[0];

    if (spec !== undefined) {
      return `spec:${spec.toUpperCase()}`;
    }

    const namedSpec = /\bSpec:\s*(?<cap1>.+)/iu.exec(locus);

    if (namedSpec) {
      return `spec:${String(namedSpec[1]).trim()}`;
    }

    const headings = allSections[index] ?? [];

    for (const { key } of documentIds(locus)) {
      const heading = headings.find((h) => h.id?.key === key);

      if (heading) {
        return heading.unit;
      }
    }

    if (CRITERION.test(locus)) {
      return "§ Success Criteria";
    }

    const folded = normalizeHeading(locus.replace(/^#{2,3}\s+/u, ""));

    const heading = headings.find((h) => {
      const title = normalizeHeading(h.title);

      const short =
        h.id === undefined
          ? title
          : title.slice(h.id.text.length).replace(/^\s*-\s*/u, "");

      return !!folded && (folded === title || (!!short && folded === short));
    });

    return heading?.unit ?? "artifact";
  };

  const classified = input.rounds.map((r, i) =>
    r.findings.map((finding) => ({ finding, unit: classify(finding, i) }))
  );

  const grouped = classified.map((round) => {
    const units = new Map<string, string[]>();

    for (const { finding, unit } of round) {
      units.set(unit, [...(units.get(unit) ?? []), finding.id]);
    }

    return units;
  });

  const anyAccepted = (ids: readonly string[], index: number) =>
    ids.some(
      (id) =>
        input.ruling(id, defined(input.rounds[index]).startSeq) === "accepted"
    );

  const hot = (unit: string, index: number) =>
    index > 0 &&
    unit !== "artifact" &&
    unit !== "unresolved" &&
    grouped[index]?.has(unit) === true &&
    anyAccepted(grouped[index - 1]?.get(unit) ?? [], index);

  // Plan and design classification folds an unresolved locus into a heading or `artifact`, so it never counts as a recurring MUST.
  const mustOn = (unit: string, index: number) =>
    (classified[index] ?? []).filter(
      (entry) =>
        entry.unit === unit &&
        entry.finding.must &&
        !isUnresolvedLocus(entry.finding.locus)
    );

  const mustRecurs = (unit: string, index: number) =>
    index > 0 &&
    unit !== "unresolved" &&
    mustOn(unit, index).length > 0 &&
    anyAccepted(
      mustOn(unit, index - 1).map(({ finding }) => finding.id),
      index
    );

  const size = (unit: string, index: number) => {
    const text = input.rounds[index]?.text;

    if (text === undefined) {
      // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the missing-text and sized branches.
      return undefined;
    }

    return unit === "artifact"
      ? Buffer.byteLength(text)
      : (allSections[index]?.find(
          (h) => h.unit.toLowerCase() === unit.toLowerCase()
        )?.bytes ?? 0);
  };

  const index = input.round - 1;

  return [...(grouped[index] ?? new Map<string, string[]>())].map(
    ([unit, findings]) => {
      let hotStreak = 0;

      for (let i = index; i >= 0 && hot(unit, i); i -= 1) {
        hotStreak += 1;
      }

      const result: FindingUnit = {
        unit,
        findings,
        hot: hotStreak > 0,
        hotStreak,
      };

      if (mustRecurs(unit, index)) {
        result.mustRecurrence = true;
      }

      if (input.kind !== "code" && !unit.startsWith("spec:")) {
        const bytes = size(unit, index);

        if (bytes !== undefined) {
          result.bytes = bytes;
          const previous = index > 0 ? size(unit, index - 1) : undefined;

          if (previous !== undefined) {
            result.delta = bytes - previous;
          }

          let growth = 0;

          for (let i = index; i > 0; i -= 1) {
            const a = size(unit, i);
            const b = size(unit, i - 1);

            if (a === undefined || b === undefined || a <= b) {
              break;
            }

            growth += 1;
          }

          result.growthStreak = growth;
        }
      }

      return result;
    }
  );
};
