import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { escapeRegExp } from "../../../skills/dispatch/scripts/lib/escape-regexp.ts";
import { PLATFORMS } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import {
  DISPATCH_RULES_ROLES,
  renderDispatchRules,
} from "../../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import type {
  DispatchRulesInput,
  DispatchRulesRole,
} from "../../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import { copySkill } from "../../helpers/skill-copy.ts";

const skillRoot = path.resolve("skills/dispatch");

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

const skillCopy = () =>
  copySkill(fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-rules-")));

test("the host render ignores the utility entry and states no utility line", () => {
  const text = render("host", { utility: null });

  assert.ok(!text.includes(BLOCKER));
  assert.doesNotMatch(text, /Utility tier for this host/u);
  assert.equal(text, render("host", { utility: UTILITY }));
});

test("non-host roles state the utility launch line of the host entry, or a blocker without one", () => {
  for (const role of [
    "child-orchestrator",
    "explorer",
    "verifier-lead",
  ] as const) {
    const configured = render(role);

    assert.match(
      configured,
      /launch: model util-a, effort medium, else util-b\./u,
      role
    );
    assert.ok(!configured.includes(BLOCKER), role);

    const missing = render(role, { utility: null });

    assert.ok(missing.includes(BLOCKER), role);
    assert.doesNotMatch(missing, /Utility tier for this host/u, role);
  }
});

test("each rule renders only for the roles that it binds", () => {
  // NOTE: the child orchestrator returns `blocked` where the others do the work themselves, so its parent can run the increment with independent agents.
  for (const [rule, ...roles] of [
    ["--pins", "host"],
    ["child orchestrator inherits the parent's", "host"],
    ["## Write boundaries", "host", "child-orchestrator"],
    ["host-sandboxed", "host", "child-orchestrator"],
    ["- Child orchestrator (", "host"],
    ["research explorer", "host", "child-orchestrator", "explorer"],
    ["do the work yourself", "host", "explorer", "verifier-lead"],
    [
      "verifier lead or child orchestrator across stages",
      "host",
      "child-orchestrator",
    ],
    [
      "Continue a retained verifier only for an immediate follow-up",
      "verifier-lead",
    ],
    ["Treat replies as claims", "child-orchestrator", "explorer"],
  ] as const) {
    assert.deepEqual(
      DISPATCH_RULES_ROLES.filter((role) => render(role).includes(rule)),
      DISPATCH_RULES_ROLES.filter((role) => roles.some((id) => id === role)),
      rule
    );
  }

  assert.match(
    render("child-orchestrator"),
    /`blocked`[^.;]*\bcannot launch\b/u
  );
});

/** The roles whose render a platform file adds text to; a file that names no block for a role leaves that render equal to the null-platform render. */
const HOST_FILE_ROLES: Record<PlatformId, readonly DispatchRulesRole[]> = {
  claude: ["host", "child-orchestrator"],
  opencode: ["host", "child-orchestrator", "explorer", "verifier-lead"],
  codex: [],
  agy: ["host", "child-orchestrator", "explorer", "verifier-lead"],
  copilot: [],
};

test("a platform adds its host file after the template blocks only for the roles its file names", () => {
  for (const role of DISPATCH_RULES_ROLES) {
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

test("diagnostics render a short pointer to their rules only for the host and child orchestrator when on", () => {
  const link = `](<${path.join(skillRoot, "references", "diagnostics.md")}>)`;

  for (const role of ["host", "child-orchestrator"] as const) {
    const off = render(role);
    const on = render(role, { diagnostics: true });

    assert.ok(on.startsWith(off), role);
    assert.ok(!off.includes("retro.json"), role);

    const pointer = on.slice(off.length);

    assert.ok(
      Buffer.byteLength(pointer.replaceAll(skillRoot, "")) < 350,
      pointer
    );
    assert.equal(pointer.split(link).length, 2, pointer);

    for (const trigger of [
      /note in `<session>\/\.state\/retro\.json` whatever in Dispatch misled, slowed or failed/u,
      /before your first note/u,
      /in the turn it happens/iu,
      /each grounding round/u,
      /each verb's final handoff/u,
      /`\[\]` if none/u,
      /finish and render them/u,
    ]) {
      assert.match(pointer, trigger, role);
    }

    assert.doesNotMatch(pointer, /proposedFix/u, role);
  }

  for (const role of ["explorer", "verifier-lead"] as const) {
    assert.equal(render(role, { diagnostics: true }), render(role), role);
  }
});

test("rendered links are absolute angle-bracket targets on every OS", () => {
  const text = render("child-orchestrator");

  assert.ok(
    text.includes(
      `](<${path.join(skillRoot, "references", "quality-bar.md")}#shared>)`
    ),
    text
  );

  for (const platform of PLATFORMS) {
    for (const role of DISPATCH_RULES_ROLES) {
      assert.doesNotMatch(
        render(role, { platform, hostOs: "win32", diagnostics: true }),
        /\]\((?![a-zA-Z][a-zA-Z0-9+.-]*:)(?![#<])[^)]+\)/u,
        `${platform} ${role}`
      );
    }
  }
});

test("rendered text holds no placeholder, role marker or document title", () => {
  for (const role of DISPATCH_RULES_ROLES) {
    const text = render(role, { hostOs: "win32", diagnostics: true });

    assert.doesNotMatch(text, /\{\{\w+\}\}/u, role);
    assert.doesNotMatch(text, /<!--/u, role);
    assert.doesNotMatch(text, /^# /mu, role);
    assert.doesNotMatch(text, /\n{3,}/u, role);
  }
});

test("host files render under their own heading with nested headings demoted", () => {
  const text = render("host", { hostOs: "win32" });

  assert.match(text, /^## Claude Code$/mu);
  assert.doesNotMatch(text, /^### Launch$/mu);
  assert.match(text, /^### Child orchestrators$/mu);
  assert.match(text, /^## Windows$/mu);
});

test("a missing source file refuses by name only a render that needs it", () => {
  const root = skillCopy();
  const windows = path.join(root, "references/hosts/windows.md");

  try {
    fs.rmSync(windows);
    fs.rmSync(path.join(root, "references/diagnostics.md"));

    assert.notEqual(render("host", { skillRoot: root }), "");
    assert.throws(() => render("host", { skillRoot: root, hostOs: "win32" }), {
      name: "ToolError",
      message: new RegExp(escapeRegExp(windows), "u"),
    });
    assert.throws(
      () => render("host", { skillRoot: root, diagnostics: true }),
      {
        name: "ToolError",
        message: new RegExp(
          escapeRegExp(path.join(root, "references/diagnostics.md")),
          "u"
        ),
      }
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
