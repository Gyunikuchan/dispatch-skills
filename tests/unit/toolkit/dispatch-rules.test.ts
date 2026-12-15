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

test("the host render ignores the utility entry and states no utility line", () => {
  const text = render("host", { utility: null });

  assert.ok(!text.includes(BLOCKER));
  assert.doesNotMatch(text, /Utility tier for this host/u);
  assert.equal(text, render("host", { utility: UTILITY }));
});

test("only the host role is told to pass pins", () => {
  // NOTE: anchor: the role-block marker selects the `--pins` block, and `--pins` is the flag `delegate run` and `review run` parse.
  assert.match(render("host"), /--pins/u);

  for (const role of ["child-orchestrator", "explorer"] as const) {
    assert.doesNotMatch(render(role), /--pins/u, role);
  }
});

test("non-host roles state the utility launch line from the host entry", () => {
  for (const role of ["child-orchestrator", "explorer"] as const) {
    assert.match(
      render(role),
      /Utility tier for this host — launch: model util-a, effort medium, else util-b\./u,
      role
    );
  }
});

test("a missing utility entry renders the blocker sentence for each non-host role", () => {
  for (const role of ["child-orchestrator", "explorer"] as const) {
    const text = render(role, { utility: null });

    assert.ok(text.includes(BLOCKER), role);
    assert.doesNotMatch(text, /Utility tier for this host/u, role);
  }
});

const renderBare = (role: DispatchRulesRole) =>
  render(role, { platform: null });

test("each role keeps only the rule blocks tagged for it", () => {
  const host = renderBare("host");
  const child = renderBare("child-orchestrator");
  const explorer = renderBare("explorer");

  // NOTE: anchor: role-block markers in the dispatch-rules template select the continuation block for roles that launch agents; explorers get none.
  for (const text of [host, child]) {
    assert.match(text, /retained agent/u);
  }

  assert.doesNotMatch(explorer, /retained agent/u);

  // NOTE: anchor: role-block markers select the boundary bullets; only the host launches child orchestrators and only host and child orchestrator launch reviewers.
  assert.match(host, /Reviewer or voice \(/u);
  assert.match(child, /Reviewer or voice \(/u);
  assert.match(host, /Child orchestrator \(/u);
  assert.doesNotMatch(child, /Child orchestrator \(/u);
});

test("the explorer render states nested explorer launches and no writer, verifier or reviewer launch text on every platform", () => {
  const platforms: PlatformId[] = [
    "claude",
    "opencode",
    "codex",
    "agy",
    "copilot",
  ];

  // NOTE: anchor: role-block markers split the launch rule; the host and child orchestrator keep the full sentence and the explorer gets one rule per nested explorer kind.
  const nestedMap = /nested map explorer as write-capable/u;
  const nestedResearch = /nested research explorer read-only/u;
  const orchestratorLaunch = /Launch map explorers, writers/u;

  for (const platform of [null, ...platforms]) {
    const explorer = render("explorer", { platform });

    assert.match(explorer, nestedMap, String(platform));
    assert.match(explorer, nestedResearch, String(platform));
    assert.doesNotMatch(
      explorer,
      /writers|verifiers|reviewers/u,
      String(platform)
    );
    assert.doesNotMatch(explorer, orchestratorLaunch, String(platform));

    for (const role of ["host", "child-orchestrator"] as const) {
      assert.match(render(role, { platform }), orchestratorLaunch, role);
      assert.doesNotMatch(render(role, { platform }), nestedMap, role);
    }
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

test("the child orchestrator gets no generic no-launch-tool fallback", () => {
  // NOTE: anchor: role-block markers give the child orchestrator its own blocked sentence in place of the fallback the other roles share.
  const fallback = /no tool to launch a subagent/u;

  for (const role of ["host", "explorer"] as const) {
    assert.match(render(role), fallback, role);
  }

  assert.doesNotMatch(render("child-orchestrator"), fallback);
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
  opencode: ["host", "child-orchestrator", "explorer"],
  codex: ["host"],
  agy: ["host", "child-orchestrator", "explorer"],
  copilot: ["host"],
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
  // NOTE: anchor: the `(pins)` role-block marker in the template selects the host-only sentence that names the `--pins` flag.
  const pins = /When invoked with `\(pins\)`, pass `--pins "<pins>"` on/u;

  for (const platform of [null, ...PLATFORMS]) {
    for (const hostOs of ["linux", "win32"] as const) {
      for (const diagnostics of [false, true]) {
        const where = `${String(platform)} ${hostOs} ${String(diagnostics)}`;
        const options = { platform, hostOs, diagnostics };

        assert.match(render("host", options), pins, where);

        for (const role of [
          "child-orchestrator",
          "explorer",
          "verifier",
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

  assert.doesNotMatch(
    render("verifier", { hostOs: "win32" }),
    /no effort set/u
  );

  for (const role of ROLES) {
    const text = render(role, { platform: "agy" });

    // NOTE: anchor: the Antigravity file states the model-only mapping and the template launch rule names effort control, so the render holds both.
    assert.match(text, /map only `Model`/u, role);
    assert.match(text, /no effort control/u, role);
    assert.match(text, /any effort control/u, role);
  }
});

test("host files add child orchestrator rules for the host role only", () => {
  // NOTE: anchor: role-block markers in the host file keep the child-orchestrator block for the host role only.
  const rule = /child orchestrator has no documented model inheritance/iu;

  assert.match(render("host", { platform: "codex" }), rule);

  for (const role of ["child-orchestrator", "explorer"] as const) {
    assert.doesNotMatch(render(role, { platform: "codex" }), rule, role);
  }
});

test("Windows rules render for win32 and the roles that pipe toolkit stdin or run its commands", () => {
  const stdin = /\$OutputEncoding = \[Text\.Encoding\]::UTF8/u;

  for (const role of ["host", "child-orchestrator", "verifier"] as const) {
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

test("the verifier role renders nothing outside the Windows block", () => {
  // NOTE: anchor: no dispatch-rules template block and no host-file block names the verifier role; only the `hosts/windows.md` encoding block does.
  assert.equal(render("verifier", { hostOs: "linux" }), "");
  assert.equal(render("verifier", { hostOs: "darwin", platform: null }), "");

  const windows = render("verifier", { hostOs: "win32" });

  assert.match(windows, /^## Windows\n\nIn Windows PowerShell 5\.1/u);
  assert.doesNotMatch(windows, /## Launch|## Claude Code/u);
});

test("diagnostics rules render only for the host and child orchestrator when on", () => {
  for (const role of ["host", "child-orchestrator"] as const) {
    assert.match(render(role, { diagnostics: true }), /retro\.json/u, role);
    assert.doesNotMatch(render(role, { diagnostics: false }), /retro\.json/u);
  }

  for (const role of ["explorer", "verifier"] as const) {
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

  assert.ok(
    text.includes(
      `](<${path.join(skillRoot, "references", "toolkit.md")}#diagnostics-render>)`
    ),
    text
  );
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
    "Lead explorers",
    "Two writers",
    "Write boundaries",
  ];

  for (const role of ["host", "child-orchestrator"] as const) {
    assert.deepEqual(headings(role), launchers, role);
  }

  assert.deepEqual(headings("explorer"), launchers.slice(0, 4));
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
