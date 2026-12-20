import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import { renderDispatchRules } from "../../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import type {
  DispatchRulesInput,
  DispatchRulesRole,
} from "../../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import { ToolError } from "../../../skills/dispatch/scripts/toolkit/output.ts";

const skillRoot = path.resolve("skills/dispatch");

const ROLES: readonly DispatchRulesRole[] = [
  "host",
  "child-orchestrator",
  "explorer",
  "verifier-lead",
];

const UTILITY = {
  launchAs: "launch: model util-a, effort medium, else util-b",
} as const;

const BLOCKER =
  "Utility tier entry for this host is not configured; the orchestrator reports a blocker.";

const render = (
  role: DispatchRulesRole,
  overrides: Partial<DispatchRulesInput> = {}
) =>
  renderDispatchRules({
    skillRoot,
    role,
    platform: "claude",
    hostOs: "linux",
    diagnostics: false,
    utility: UTILITY,
    ...overrides,
  });

/** Copy of the skill's dispatch-rules sources, so a test can remove or change one file. */
const skillCopy = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-rules-"));

  for (const rel of [
    "SKILL.md",
    "references/templates/dispatch-rules.md",
    "references/diagnostics.md",
    "references/hosts/claude.md",
    "references/hosts/windows.md",
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.copyFileSync(path.join(skillRoot, rel), path.join(root, rel));
  }

  return root;
};

/** One tagged block of the template: the `##` heading that holds it, the roles it names and its text. */
interface RuleBlock {
  heading: string;
  roles: readonly string[];
  body: string;
}

const TEMPLATE_SOURCE = fs
  .readFileSync(
    path.join(skillRoot, "references/templates/dispatch-rules.md"),
    "utf-8"
  )
  .replaceAll("\r\n", "\n");

const templateBlocks = (): RuleBlock[] =>
  TEMPLATE_SOURCE.split(/^(?=## )/mu).flatMap((part) => {
    const heading = /^## (?<title>.+)$/mu.exec(part)?.groups?.["title"] ?? "";

    return [
      ...part.matchAll(
        /<!--[ \t]*role:[ \t]*(?<roles>[^\n]*?)[ \t]*-->\n(?<body>[\s\S]*?)<!--[ \t]*\/role:/gu
      ),
    ].map((match) => ({
      heading,
      roles: (match.groups?.["roles"] ?? "")
        .split(",")
        .map((role) => role.trim()),
      body: match.groups?.["body"] ?? "",
    }));
  });

/** The start of a block's first line, cut before any link or slot, so the render finds it whatever the rest says. */
const probeOf = (block: RuleBlock) =>
  (block.body.trim().split("\n")[0] ?? "").split(/\[|\{\{/u)[0]?.trim() ?? "";

/** The text of one `##` section of a render, up to the next `##` heading. */
const renderedSection = (text: string, heading: string) =>
  text.split(`## ${heading}\n`)[1]?.split(/^## /mu)[0] ?? "";

test("the host render ignores the utility entry and states no utility line", () => {
  const text = render("host", { utility: null });

  assert.ok(!text.includes(BLOCKER));
  assert.doesNotMatch(text, /Utility tier for this host/u);
  assert.equal(text, render("host", { utility: UTILITY }));
});

test("only the host role is told to pass pins", () => {
  // NOTE: anchor: the role-block marker selects the `--pins` block, and `--pins` is the flag `delegate run` and `review run` parse.
  assert.match(render("host"), /--pins/u);

  for (const role of [
    "child-orchestrator",
    "explorer",
    "verifier-lead",
  ] as const) {
    assert.doesNotMatch(render(role), /--pins/u, role);
  }
});

test("non-host roles state the utility launch line from the host entry", () => {
  for (const role of [
    "child-orchestrator",
    "explorer",
    "verifier-lead",
  ] as const) {
    assert.match(
      render(role),
      /Utility tier for this host — launch: model util-a, effort medium, else util-b\./u,
      role
    );
  }
});

test("a missing utility entry renders the blocker sentence for each non-host role", () => {
  for (const role of [
    "child-orchestrator",
    "explorer",
    "verifier-lead",
  ] as const) {
    const text = render(role, { utility: null });

    assert.ok(text.includes(BLOCKER), role);
    assert.doesNotMatch(text, /Utility tier for this host/u, role);
  }
});

test("each role keeps only the rule blocks tagged for it, on every platform", () => {
  const blocks = templateBlocks().filter((block) => probeOf(block).length > 12);

  assert.ok(blocks.length > 0, "the template holds tagged rule blocks");
  assert.equal(
    new Set(blocks.map(probeOf)).size,
    blocks.length,
    "each block opens with its own text"
  );

  for (const platform of [null, ...PLATFORMS]) {
    for (const role of ROLES) {
      const text = render(role, { platform });

      for (const block of blocks) {
        assert.equal(
          text.includes(probeOf(block)),
          block.roles.includes(role),
          `${String(platform)} ${role}: ${block.heading}: ${probeOf(block)}`
        );
      }
    }
  }
});

test("every role states the launch rule, every launcher states the write-capable rule, the explorer launchers add the read-only rule, and the verifier lead continues retained agents beside the orchestrators", () => {
  for (const platform of [null, ...PLATFORMS]) {
    for (const role of ROLES) {
      const where = `${String(platform)} ${role}`;
      const launch = renderedSection(render(role, { platform }), "Launch");

      // A launch that writes is write-capable; a research explorer is read-only, and the verifier lead launches none.
      assert.match(
        launch,
        /\bwrite-capable\b[^.:;]*\bwrites\b/u,
        `${where}: write-capable`
      );
      assert.equal(
        /\bresearch explorer\b[^.:;]*\bread-only\b/u.test(launch),
        role !== "verifier-lead",
        `${where}: read-only`
      );

      assert.ok(
        launch.includes("`launchAs`") && launch.includes("any effort control"),
        `${where}: launchAs line and effort control`
      );

      const continuing = renderedSection(
        render(role, { platform }),
        "Await and continue"
      );

      // The shared rule continues a retained agent when its reading is reused; only the orchestrators also retain handles and launch fresh.
      assert.equal(
        /\bContinue a retained agent\b[^.]*\bwrite boundary\b/u.test(
          continuing
        ),
        role !== "explorer",
        `${where}: continuation`
      );
      assert.equal(
        /\bRetain handles\b[\s\S]*\blaunch fresh\b/iu.test(continuing),
        role === "host" || role === "child-orchestrator",
        where
      );
    }
  }
});

/** Role sets per heading, each once and in order: a rewrite may merge or reorder blocks of one role set. */
const sorted = (map: Record<string, readonly string[]>) =>
  Object.fromEntries(
    Object.entries(map).map(([heading, sets]) => [
      heading,
      [...new Set(sets)].toSorted(),
    ])
  );

test("the template keeps each rule under the roles that get it", () => {
  const rolesByHeading: Record<string, string[]> = {};

  for (const { heading, roles, body } of templateBlocks()) {
    // A block that a rewrite empties keeps its markers but drops its rule.
    assert.notEqual(
      body.trim(),
      "",
      `${heading}: ${roles.join(",")} block has text`
    );
    (rolesByHeading[heading] ??= []).push(roles.toSorted().join(","));
  }

  // A rewrite may not move a rule to other roles.
  assert.deepEqual(
    sorted(rolesByHeading),
    sorted({
      Launch: [
        "child-orchestrator,explorer,verifier-lead",
        "host",
        "child-orchestrator,host",
        "child-orchestrator,explorer,host",
        "child-orchestrator,explorer,host,verifier-lead",
      ],
      "Await and continue": [
        "child-orchestrator,host",
        "child-orchestrator,host,verifier-lead",
        "child-orchestrator,explorer,host,verifier-lead",
      ],
      "Replies and fallback": [
        "child-orchestrator",
        "child-orchestrator,explorer,host,verifier-lead",
        "explorer,verifier-lead",
      ],
      "Explorer leads": ["child-orchestrator,explorer,host"],
      "Two writers": ["child-orchestrator,host"],
      "Write boundaries": ["host", "child-orchestrator,host"],
    })
  );
});

test("the write-boundaries section lists the role bullets, and only the host sees the child orchestrator", () => {
  for (const role of ["host", "child-orchestrator"] as const) {
    const boundaries = renderedSection(render(role), "Write boundaries");

    for (const label of [
      "Utility worker",
      "Writer",
      "Reviewer",
      "Explorer",
      "Verifier lead",
    ]) {
      assert.ok(boundaries.includes(label), `${role}: ${label}`);
    }

    assert.equal(
      boundaries.includes("Child orchestrator"),
      role === "host",
      role
    );
    assert.ok(boundaries.includes("](<"), `${role}: Git boundary link`);
  }

  for (const role of ["explorer", "verifier-lead"] as const) {
    assert.equal(renderedSection(render(role), "Write boundaries"), "", role);
  }
});

test("the explorer render holds no writer, verifier or reviewer launch text on any platform", () => {
  for (const platform of [null, ...PLATFORMS]) {
    assert.doesNotMatch(
      render("explorer", { platform }),
      /writers|verifiers|reviewers/u,
      String(platform)
    );
  }
});

test("Antigravity maps research explorers to the research type and write-capable roles to self", () => {
  for (const role of ROLES) {
    const text = render(role, { platform: "agy" });

    assert.match(text, /TypeName: research/u, role);
    assert.match(text, /TypeName: self/u, role);
    assert.match(text, /map only `Model`/u, role);
  }

  assert.doesNotMatch(render("host", { platform: "claude" }), /TypeName/u);

  const explorer = render("explorer", { platform: "agy" });

  assert.match(
    explorer,
    /map explorer as `TypeName: self`.*research explorer as `TypeName: research` \(read-only\)/u
  );

  assert.match(
    render("host", { platform: "agy" }),
    /research explorers as `TypeName: research` \(read-only\)/u
  );
});

const fallback = (role: DispatchRulesRole) =>
  renderedSection(render(role), "Replies and fallback");

/** The fallback sentence that `SKILL.md` marks for the explorer and verifier lead roles. */
const SKILL_FALLBACK = (
  /<!-- role: explorer, verifier-lead -->\n(?<body>[^<]+)<!-- \/role: explorer, verifier-lead -->/u.exec(
    fs
      .readFileSync(path.join(skillRoot, "SKILL.md"), "utf-8")
      .replaceAll("\r\n", "\n")
  )?.groups?.["body"] ?? ""
).trim();

test("the explorer and verifier lead copy the fallback from SKILL.md; the host render holds no copy and the child orchestrator returns blocked", () => {
  assert.match(
    SKILL_FALLBACK,
    /\bcannot launch subagents\b[^.;]*\bdo the work yourself\b/u
  );
  assert.ok(fallback("explorer").includes(SKILL_FALLBACK));
  assert.ok(fallback("verifier-lead").includes(SKILL_FALLBACK));
  assert.ok(!render("host").includes(SKILL_FALLBACK));

  // NOTE: parity: the child orchestrator returns the `blocked` status that the increment routes on, so its parent can run the increment with independent agents.
  assert.match(
    fallback("child-orchestrator"),
    /`blocked`[^.;]*\bcannot launch\b/u
  );

  for (const role of ["host", "child-orchestrator"] as const) {
    assert.doesNotMatch(render(role), /do the work yourself/u, role);
  }

  for (const role of ["explorer", "verifier-lead"] as const) {
    assert.ok(!fallback(role).includes("`blocked`"), role);
  }
});

test("the copied fallback is the marked block of SKILL.md only, never the text around it", () => {
  const root = skillCopy();

  try {
    fs.writeFileSync(
      path.join(root, "SKILL.md"),
      "Unmarked text.\n\n<!-- role: explorer, verifier-lead -->\nOnly this.\n<!-- /role: explorer, verifier-lead -->\n\n<!-- role: child-orchestrator -->\nNot for the explorer.\n<!-- /role: child-orchestrator -->\n"
    );

    for (const role of ["explorer", "verifier-lead"] as const) {
      const text = render(role, { skillRoot: root });

      assert.ok(text.includes("Only this."), role);
      assert.doesNotMatch(text, /Unmarked text|Not for the explorer/u, role);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a missing SKILL.md refuses a non-host render and leaves the host render alone", () => {
  const root = skillCopy();

  try {
    fs.rmSync(path.join(root, "SKILL.md"));

    assert.ok(render("host", { skillRoot: root }).length > 0);

    for (const role of [
      "child-orchestrator",
      "explorer",
      "verifier-lead",
    ] as const) {
      assert.throws(
        () => render(role, { skillRoot: root }),
        (error: unknown) =>
          error instanceof ToolError &&
          error.message.includes("Dispatch rules source") &&
          error.message.includes(path.join(root, "SKILL.md")),
        role
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const PLATFORMS: readonly PlatformId[] = [
  "claude",
  "opencode",
  "codex",
  "agy",
  "copilot",
];

/** The roles whose render a platform file adds text to; a file that names no block for a role leaves that render equal to the null-platform render. */
const HOST_FILE_ROLES: Record<PlatformId, readonly DispatchRulesRole[]> = {
  claude: ["host", "child-orchestrator"],
  opencode: ["host", "child-orchestrator", "explorer", "verifier-lead"],
  codex: [],
  agy: ["host", "child-orchestrator", "explorer", "verifier-lead"],
  copilot: [],
};

test("a platform adds its host file after the template blocks only for the roles its file names", () => {
  for (const role of ROLES) {
    const bare = render(role, { platform: null });

    assert.notEqual(bare, "", role);

    for (const platform of PLATFORMS) {
      const text = render(role, { platform });

      assert.ok(text.startsWith(bare), `${platform} ${role}`);

      if (HOST_FILE_ROLES[platform].includes(role)) {
        assert.ok(text.length > bare.length, `${platform} ${role}`);
      } else {
        assert.equal(text, bare, `${platform} ${role}`);
      }
    }
  }

  assert.notEqual(
    render("host", { platform: "claude" }),
    render("host", { platform: "opencode" })
  );
});

test("the pins rule renders for the host role on every platform, OS and diagnostics value and for no other role", () => {
  // NOTE: parity: `delegate run` and `review run` parse `--pins`; one rule line names the invocation form, the flag and both commands.
  const pinTokens = [
    "`(pins)`",
    "pass",
    '`--pins "<pins>"`',
    "`delegate run`",
    "`review run`",
  ];

  const pins = (text: string) =>
    text
      .split("\n")
      .some((line) => pinTokens.every((token) => line.includes(token)));

  for (const platform of [null, ...PLATFORMS]) {
    for (const hostOs of ["linux", "win32"] as const) {
      for (const diagnostics of [false, true]) {
        const where = `${String(platform)} ${hostOs} ${String(diagnostics)}`;
        const options = { platform, hostOs, diagnostics };

        assert.ok(pins(render("host", options)), where);

        for (const role of [
          "child-orchestrator",
          "explorer",
          "verifier-lead",
        ] as const) {
          assert.doesNotMatch(render(role, options), /--pins/u, role + where);
        }
      }
    }
  }
});

test("the generic launch rule states the no-effort rule once for each launching role on every platform, and Antigravity keeps its model-only mapping beside it", () => {
  for (const platform of [null, ...PLATFORMS]) {
    for (const role of ROLES) {
      const text = render(role, { platform });

      assert.equal(
        text.split("no effort set").length - 1,
        1,
        `${String(platform)} ${role}`
      );
    }
  }

  for (const role of ROLES) {
    const text = render(role, { platform: "agy" });

    // NOTE: anchor: the Antigravity host file states the model-only mapping and its lack of effort control.
    assert.match(text, /map only `Model`/u, role);
    assert.match(text, /no effort control/u, role);
  }
});

test("the host render states the child orchestrator model rule once, and only the claude host file declares inheritance", () => {
  // NOTE: anchor: the template's host-role block states the rule; only a host file that declares inheritance adds text about it.
  const rule = /set the parent's model and any effort control explicitly/gu;
  const inherits = /child orchestrator inherits the parent's/gu;

  for (const platform of PLATFORMS) {
    const text = render("host", { platform });

    assert.equal(text.match(rule)?.length, 1, `${platform}: model rule`);
    assert.equal(
      text.match(inherits)?.length ?? 0,
      platform === "claude" ? 1 : 0,
      `${platform}: inheritance`
    );
    assert.doesNotMatch(text, /no documented model inheritance/u, platform);
  }

  for (const role of [
    "child-orchestrator",
    "explorer",
    "verifier-lead",
  ] as const) {
    assert.doesNotMatch(render(role), rule, role);
  }
});

test("a host file with only a title renders no section", () => {
  for (const platform of ["codex", "copilot"] as const) {
    for (const role of ROLES) {
      const text = render(role, { platform });

      assert.equal(
        text,
        render(role, { platform: null }),
        `${platform} ${role}`
      );
      assert.doesNotMatch(text, /^## (?:Codex|GitHub Copilot)$/mu, platform);
    }
  }
});

test("Windows rules render for win32 and the roles that pipe toolkit stdin or run its commands", () => {
  const stdin = /\$OutputEncoding = \[Text\.Encoding\]::UTF8/u;

  for (const role of ["host", "child-orchestrator", "verifier-lead"] as const) {
    assert.match(render(role, { hostOs: "win32" }), stdin, role);
    assert.doesNotMatch(render(role, { hostOs: "linux" }), stdin, role);
    assert.doesNotMatch(render(role, { hostOs: "darwin" }), stdin, role);
  }

  assert.doesNotMatch(render("explorer", { hostOs: "win32" }), stdin);
});

test("sandbox recovery renders for the host and child orchestrator only", () => {
  const recovery = /host-sandboxed/u;

  assert.match(render("host"), recovery);
  assert.match(render("child-orchestrator"), recovery);
  assert.doesNotMatch(render("explorer"), recovery);
  assert.doesNotMatch(render("host", { platform: "codex" }), recovery);
});

test("the verifier lead render names its launch, await, fallback and write rules and holds no host-only text", () => {
  const text = render("verifier-lead", { platform: null });

  // NOTE: anchor: the role-block markers select the launch line, the `{{utilityLaunch}}` slot and the `SKILL.md` fallback for the verifier lead.
  assert.match(text, /`launchAs` line/u);
  assert.match(text, /Utility tier for this host/u);
  assert.match(text, /Await completion notices: polling\b/u);
  assert.ok(text.includes(SKILL_FALLBACK));
  assert.doesNotMatch(
    text,
    /--pins|retro\.json|host-sandboxed|Child orchestrator|Retain handles/u
  );
});

test("the host and child orchestrator write boundaries name the verifier lead as a Utility role that writes only in the verification directory", () => {
  for (const role of ["host", "child-orchestrator"] as const) {
    assert.match(
      render(role),
      /Verifier lead \(Utility\): may launch verifiers/u,
      role
    );
  }
});

test("diagnostics rules render only for the host and child orchestrator when on", () => {
  for (const role of ["host", "child-orchestrator"] as const) {
    assert.match(render(role, { diagnostics: true }), /retro\.json/u, role);
    assert.doesNotMatch(render(role, { diagnostics: false }), /retro\.json/u);
  }

  for (const role of ["explorer", "verifier-lead"] as const) {
    for (const hostOs of ["win32", "linux"] as const) {
      assert.doesNotMatch(
        render(role, { diagnostics: true, hostOs }),
        /retro\.json|diagnostics/iu,
        role
      );
    }
  }
});

test("rendered links are absolute angle-bracket targets on every OS", () => {
  const text = render("host", { diagnostics: true });

  assert.ok(text.includes("`help diagnostics render`"), text);
  assert.ok(
    text.includes(
      `](<${path.join(skillRoot, "references", "templates", "quality-bar.md")}#shared>)`
    ),
    text
  );

  for (const role of ROLES) {
    assert.doesNotMatch(
      render(role, { hostOs: "win32", diagnostics: true }),
      /\]\((?![a-zA-Z][a-zA-Z0-9+.-]*:)(?![#<])[^)]+\)/u,
      role
    );
  }
});

test("rendered text holds no placeholder, role marker or document title", () => {
  for (const role of ROLES) {
    const text = render(role, { hostOs: "win32", diagnostics: true });

    assert.doesNotMatch(text, /\{\{\w+\}\}/u, role);
    assert.doesNotMatch(text, /<!--/u, role);
    assert.doesNotMatch(text, /^# /mu, role);
    assert.doesNotMatch(text, /\n{3,}/u, role);
  }
});

const headings = (role: DispatchRulesRole) =>
  [...render(role, { platform: null }).matchAll(/^## (?<title>.+)$/gmu)].map(
    (match) => match.groups?.["title"]
  );

test("a section that keeps no block for the role drops its heading", () => {
  // NOTE: anchor: renderDispatchRules splits the template on `##` headings and drops a heading whose blocks all fall away for the role.
  const launchers = [
    "Launch",
    "Await and continue",
    "Replies and fallback",
    "Explorer leads",
    "Two writers",
    "Write boundaries",
  ];

  for (const role of ["host", "child-orchestrator"] as const) {
    assert.deepEqual(headings(role), launchers, role);
  }

  assert.deepEqual(headings("explorer"), launchers.slice(0, 4));
  assert.deepEqual(headings("verifier-lead"), launchers.slice(0, 3));
});

test("host files render under their own heading with nested headings demoted", () => {
  const text = render("host", { hostOs: "win32" });

  assert.match(text, /^## Claude Code$/mu);
  assert.doesNotMatch(text, /^### Launch$/mu);
  assert.match(text, /^### Child orchestrators$/mu);
  assert.match(text, /^## Windows$/mu);
});

test("an unknown role refuses", () => {
  let refusal: unknown;

  try {
    // SAFETY: the role is outside the type on purpose; the renderer's runtime check is the behaviour under test.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the unknown role must reach the runtime check.
    render("auditor" as DispatchRulesRole);
  } catch (error) {
    refusal = error;
  }

  assert.ok(refusal instanceof ToolError);
  assert.match(refusal.message, /Unknown dispatch-rules role.*auditor/u);
});

test("a missing or unreadable source file refuses and names the file", () => {
  for (const [rel, options] of [
    ["references/templates/dispatch-rules.md", {}],
    ["references/hosts/claude.md", {}],
    ["references/hosts/windows.md", { hostOs: "win32" as const }],
    ["references/diagnostics.md", { diagnostics: true }],
  ] as const) {
    const root = skillCopy();

    try {
      fs.rmSync(path.join(root, rel));

      assert.throws(
        () => render("host", { skillRoot: root, ...options }),
        (error: unknown) =>
          error instanceof ToolError &&
          error.message.includes("Dispatch rules source") &&
          error.message.includes(path.join(root, rel)),
        rel
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a file that is not needed for the render stays optional", () => {
  const root = skillCopy();

  try {
    const before = render("host", { skillRoot: root, hostOs: "linux" });

    fs.rmSync(path.join(root, "references/hosts/windows.md"));
    fs.rmSync(path.join(root, "references/diagnostics.md"));

    assert.equal(render("host", { skillRoot: root, hostOs: "linux" }), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
