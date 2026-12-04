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

const LEAD_RULE =
  // NOTE: every role must receive the lead rule exactly as the template states it.
  "An explorer launched by the orchestrator, a child orchestrator or a writer is a lead and may nest one level; a nested explorer launches nothing.";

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

test("every role states the lead explorer rule once", () => {
  for (const role of ROLES) {
    const text = render(role);

    assert.equal(text.split(LEAD_RULE).length - 1, 1, role);
  }
});

test("host render states the generic launch rule and no utility line", () => {
  const text = render("host", { utility: null });

  assert.match(text, /exactly as the result's `launchAs` line states/u);
  assert.match(text, /--pins/u);
  assert.doesNotMatch(text, /Utility tier/u);
  assert.doesNotMatch(text, /not configured/u);
  assert.equal(text, render("host", { utility: UTILITY }));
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

test("writer render states the token and reply limits", () => {
  const text = render("writer");

  assert.match(text, /token limit 150,000 tokens/u);
  assert.match(text, /reply size limit 8,192 UTF-8 bytes/u);
  assert.match(text, /utility workers on explicit disjoint paths/u);

  for (const role of ["host", "child-orchestrator", "explorer"] as const) {
    assert.doesNotMatch(render(role), /token limit 150,000/u, role);
  }
});

test("a missing utility entry renders the blocker sentence for each non-host role", () => {
  for (const role of ["child-orchestrator", "writer", "explorer"] as const) {
    const text = render(role, { utility: null });

    assert.ok(text.includes(BLOCKER), role);
    assert.doesNotMatch(text, /Utility tier for this host/u, role);
  }
});

test("each role keeps only the rules tagged for it", () => {
  const host = render("host");
  const child = render("child-orchestrator");
  const writer = render("writer");
  const explorer = render("explorer");

  // The two-writer rule reaches the roles that launch or become a writer.
  for (const text of [host, child, writer]) {
    // NOTE: the two-writer rule must render for the roles that launch or become a writer.
    assert.match(text, /Two writers never share a worktree\./u);
    assert.match(
      text,
      // NOTE: the clarifier must render with the two-writer rule for the roles that launch or become a writer.
      /A utility worker under a writer is not a second writer\./u
    );
  }

  assert.doesNotMatch(explorer, /Two writers/u);

  // Fresh-context, continuation and launch-blocker rules stay out of explorer briefs.
  for (const text of [host, child, writer]) {
    assert.match(text, /fresh context/u);
    assert.match(text, /Continue any retained agent/u);
    assert.match(text, /report a blocker with retained evidence/u);
  }

  assert.doesNotMatch(explorer, /fresh context|retained agent|blocker/u);

  // Every role awaits without polling and treats replies as claims.
  for (const text of [host, child, writer, explorer]) {
    assert.match(text, /never poll status/u);
    assert.match(text, /Treat replies as claims/u);
  }

  // Role permissions go to the roles that launch others; explorers read none.
  for (const text of [host, child, writer]) {
    assert.match(text, /Utility worker \(/u);
  }

  assert.match(host, /Reviewer or voice \(/u);
  assert.match(host, /Child orchestrator \(/u);
  assert.doesNotMatch(writer, /Reviewer or voice/u);
  assert.doesNotMatch(explorer, /Utility worker \(/u);
});

test("no-launch-tool fallback differs for the child orchestrator", () => {
  const fallback =
    // NOTE: the generic no-launch-tool fallback must render for host, writer and explorer only.
    "When you have no tool to launch a subagent, do the work yourself and say so in your reply.";

  for (const role of ["host", "writer", "explorer"] as const) {
    assert.ok(render(role).includes(fallback), role);
  }

  const child = render("child-orchestrator");
  assert.ok(!child.includes(fallback));
  assert.match(
    child,
    // NOTE: the child orchestrator renders its own blocked sentence in place of the generic fallback.
    /Return `blocked` when you cannot launch native subagents/u
  );
});

test("platform selects the launch line and null renders template blocks only", () => {
  const cases: [ProviderKey, RegExp][] = [
    ["claude", /Set the Agent tool's `model` and `effort`/u],
    [
      "opencode",
      /Launch `subagent` with `model: "<provider\/model>#<effort>"`/u,
    ],
    ["codex", /Set the launch tool's model and effort/u],
    ["agy", /Launch each subagent as `TypeName: self`/u],
    ["copilot", /Set the launch tool's model and effort/u],
  ];

  for (const [platform, pattern] of cases) {
    for (const role of ROLES) {
      assert.match(render(role, { platform }), pattern, `${platform} ${role}`);
    }
  }

  assert.doesNotMatch(
    render("writer", { platform: "opencode" }),
    /Agent tool/u
  );

  for (const role of ROLES) {
    const bare = render(role, { platform: null });

    assert.doesNotMatch(bare, /Agent tool|subagent` with|TypeName/u, role);
    assert.ok(bare.includes(LEAD_RULE), role);
  }
});

test("host files add child orchestrator rules for the host role only", () => {
  assert.match(render("host"), /inherits the parent's model and effort/u);

  for (const role of ["child-orchestrator", "writer", "explorer"] as const) {
    assert.doesNotMatch(render(role), /inherits the parent's model/u, role);
  }

  assert.match(
    render("host", { platform: "codex" }),
    // NOTE: the child-orchestrator inheritance sentence belongs to the host file and must render for the host role only.
    /A child orchestrator has no documented model inheritance/u
  );
  assert.doesNotMatch(
    render("writer", { platform: "codex" }),
    // NOTE: the child-orchestrator inheritance sentence belongs to the host file and must render for the host role only.
    /A child orchestrator has no documented model inheritance/u
  );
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

test("a section that keeps no block for the role drops its heading", () => {
  const explorer = render("explorer");
  const host = render("host");

  assert.doesNotMatch(explorer, /^## Write boundaries$/mu);
  assert.doesNotMatch(explorer, /^## Two writers$/mu);
  assert.match(host, /^## Write boundaries$/mu);
  assert.match(host, /^## Two writers$/mu);
  assert.match(explorer, /^## Lead explorers$/mu);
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
    fs.rmSync(path.join(root, "references/hosts/windows.md"));
    fs.rmSync(path.join(root, "references/diagnostics.md"));

    assert.ok(
      render("host", { skillRoot: root, osPlatform: "linux" }).includes(
        LEAD_RULE
      )
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
