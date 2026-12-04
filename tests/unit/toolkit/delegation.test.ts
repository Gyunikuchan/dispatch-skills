import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { ProviderKey } from "../../../skills/dispatch/scripts/lib/platform.ts";
import { renderDelegation } from "../../../skills/dispatch/scripts/toolkit/delegation.ts";
import type { DelegationRole } from "../../../skills/dispatch/scripts/toolkit/delegation.ts";
import { ToolError } from "../../../skills/dispatch/scripts/toolkit/output.ts";

const skillRoot = path.resolve("skills/dispatch");

const ROLES: readonly DelegationRole[] = [
  "host",
  "child-orchestrator",
  "writer",
  "explorer",
];

const UTILITY = {
  launchAs: "launch: model util-a, effort medium, else util-b",
  contextLimit: 150_000,
} as const;

const BLOCKER =
  "Utility tier entry for this host is not configured; the orchestrator reports a blocker.";

const render = (
  role: DelegationRole,
  overrides: Partial<Parameters<typeof renderDelegation>[0]> = {}
) =>
  renderDelegation({
    skillRoot,
    role,
    platform: "claude",
    osPlatform: "linux",
    diagnostics: false,
    utility: UTILITY,
    ...overrides,
  });

/** Copy of the skill's delegation sources, so a test can remove or change one file. */
const skillCopy = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "delegation-"));

  for (const rel of [
    "references/templates/delegation.md",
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

  for (const role of ["child-orchestrator", "writer", "explorer"] as const) {
    assert.doesNotMatch(render(role), /--pins/u, role);
  }
});

test("non-host roles state the utility launch line from the host entry", () => {
  for (const role of ["child-orchestrator", "writer", "explorer"] as const) {
    assert.match(
      render(role),
      /Utility tier for this host — launch: model util-a, effort medium, else util-b\./u,
      role
    );
  }
});

test("writer render states the token and reply limits from the utility entry and code", () => {
  const text = render("writer");

  assert.match(text, /150,000 tokens/u);
  assert.match(text, /8,192 UTF-8 bytes/u);

  for (const role of ["host", "child-orchestrator", "explorer"] as const) {
    assert.doesNotMatch(render(role), /150,000/u, role);
  }
});

test("a missing utility entry renders the blocker sentence for each non-host role", () => {
  for (const role of ["child-orchestrator", "writer", "explorer"] as const) {
    const text = render(role, { utility: null });

    assert.ok(text.includes(BLOCKER), role);
    assert.doesNotMatch(text, /Utility tier for this host/u, role);
  }
});

const renderBare = (role: DelegationRole) => render(role, { platform: null });

test("each role keeps only the rule blocks tagged for it", () => {
  const host = renderBare("host");
  const child = renderBare("child-orchestrator");
  const writer = renderBare("writer");
  const explorer = renderBare("explorer");

  // NOTE: anchor: role-block markers in the delegation template select the continuation block for roles that launch agents; explorers get none.
  for (const text of [host, child, writer]) {
    assert.match(text, /retained agent/u);
  }

  assert.doesNotMatch(explorer, /retained agent/u);

  // NOTE: anchor: role-block markers select the boundary bullets; only the host launches child orchestrators and only host and child orchestrator launch reviewers.
  assert.match(host, /Reviewer or voice \(/u);
  assert.match(child, /Reviewer or voice \(/u);
  assert.doesNotMatch(writer, /Reviewer or voice/u);
  assert.match(host, /Child orchestrator \(/u);
  assert.doesNotMatch(child, /Child orchestrator \(/u);
});

test("the child orchestrator gets no generic no-launch-tool fallback", () => {
  // NOTE: anchor: role-block markers give the child orchestrator its own blocked sentence in place of the fallback the other roles share.
  const fallback = /no tool to launch a subagent/u;

  for (const role of ["host", "writer", "explorer"] as const) {
    assert.match(render(role), fallback, role);
  }

  assert.doesNotMatch(render("child-orchestrator"), fallback);
});

test("a platform adds its host file after the template blocks and null adds none", () => {
  const platforms: ProviderKey[] = [
    "claude",
    "opencode",
    "codex",
    "agy",
    "copilot",
  ];

  for (const role of ROLES) {
    const bare = render(role, { platform: null });

    assert.notEqual(bare, "", role);

    for (const platform of platforms) {
      const text = render(role, { platform });

      assert.ok(text.startsWith(bare), `${platform} ${role}`);
      assert.ok(text.length > bare.length, `${platform} ${role}`);
    }
  }

  assert.notEqual(
    render("host", { platform: "claude" }),
    render("host", { platform: "opencode" })
  );
});

test("host files add child orchestrator rules for the host role only", () => {
  // NOTE: anchor: role-block markers in the host file keep the child-orchestrator block for the host role only.
  const rule = /child orchestrator has no documented model inheritance/iu;

  assert.match(render("host", { platform: "codex" }), rule);

  for (const role of ["child-orchestrator", "writer", "explorer"] as const) {
    assert.doesNotMatch(render(role, { platform: "codex" }), rule, role);
  }
});

test("Windows rules render for win32 and the roles that pipe toolkit stdin", () => {
  const stdin = /\$OutputEncoding = \[Text\.Encoding\]::UTF8/u;

  for (const role of ["host", "child-orchestrator"] as const) {
    assert.match(render(role, { osPlatform: "win32" }), stdin, role);
    assert.doesNotMatch(render(role, { osPlatform: "linux" }), stdin, role);
    assert.doesNotMatch(render(role, { osPlatform: "darwin" }), stdin, role);
  }

  for (const role of ["writer", "explorer"] as const) {
    assert.doesNotMatch(render(role, { osPlatform: "win32" }), stdin, role);
  }
});

test("sandbox recovery renders for the host and child orchestrator only", () => {
  const recovery = /host-sandboxed/u;

  assert.match(render("host"), recovery);
  assert.match(render("child-orchestrator"), recovery);
  assert.doesNotMatch(render("writer"), recovery);
  assert.doesNotMatch(render("explorer"), recovery);
  assert.doesNotMatch(render("host", { platform: "codex" }), recovery);
});

test("diagnostics rules render only for the host and child orchestrator when on", () => {
  for (const role of ["host", "child-orchestrator"] as const) {
    assert.match(render(role, { diagnostics: true }), /retro\.json/u, role);
    assert.doesNotMatch(render(role, { diagnostics: false }), /retro\.json/u);
  }

  for (const role of ["writer", "explorer"] as const) {
    assert.doesNotMatch(render(role, { diagnostics: true }), /retro\.json/u);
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
      render(role, { diagnostics: true }),
      /\]\((?![a-zA-Z][a-zA-Z0-9+.-]*:)(?![#<])[^)]+\)/u,
      role
    );
  }
});

test("rendered text holds no placeholder, role marker or document title", () => {
  for (const role of ROLES) {
    const text = render(role, { osPlatform: "win32", diagnostics: true });

    assert.doesNotMatch(text, /\{\{\w+\}\}/u, role);
    assert.doesNotMatch(text, /<!--/u, role);
    assert.doesNotMatch(text, /^# /mu, role);
    assert.doesNotMatch(text, /\n{3,}/u, role);
  }
});

const headings = (role: DelegationRole) =>
  [...render(role, { platform: null }).matchAll(/^## (?<title>.+)$/gmu)].map(
    (match) => match.groups?.["title"]
  );

test("a section that keeps no block for the role drops its heading", () => {
  // NOTE: anchor: renderDelegation splits the template on `##` headings and drops a heading whose blocks all fall away for the role.
  const launchers = [
    "Launch",
    "Await and continue",
    "Replies and fallback",
    "Lead explorers",
    "Two writers",
    "Write boundaries",
  ];

  for (const role of ["host", "child-orchestrator", "writer"] as const) {
    assert.deepEqual(headings(role), launchers, role);
  }

  assert.deepEqual(headings("explorer"), launchers.slice(0, 4));
});

test("host files render under their own heading with nested headings demoted", () => {
  const text = render("host", { osPlatform: "win32" });

  assert.match(text, /^## Claude Code$/mu);
  assert.match(text, /^### Launch$/mu);
  assert.match(text, /^### Child orchestrators$/mu);
  assert.match(text, /^## Windows$/mu);
});

test("an unknown role refuses", () => {
  let refusal: unknown;

  try {
    // SAFETY: the role is outside the type on purpose; the renderer's runtime check is the behaviour under test.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the unknown role must reach the runtime check.
    render("auditor" as DelegationRole);
  } catch (error) {
    refusal = error;
  }

  assert.ok(refusal instanceof ToolError);
  assert.match(refusal.message, /auditor/u);
});

test("a missing or unreadable source file refuses and names the file", () => {
  for (const [rel, options] of [
    ["references/templates/delegation.md", {}],
    ["references/hosts/claude.md", {}],
    ["references/hosts/windows.md", { osPlatform: "win32" as const }],
    ["references/diagnostics.md", { diagnostics: true }],
  ] as const) {
    const root = skillCopy();

    try {
      fs.rmSync(path.join(root, rel));

      assert.throws(
        () => render("host", { skillRoot: root, ...options }),
        (error: unknown) =>
          error instanceof ToolError &&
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
    const before = render("host", { skillRoot: root, osPlatform: "linux" });

    fs.rmSync(path.join(root, "references/hosts/windows.md"));
    fs.rmSync(path.join(root, "references/diagnostics.md"));

    assert.equal(
      render("host", { skillRoot: root, osPlatform: "linux" }),
      before
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
