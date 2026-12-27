import assert from "node:assert/strict";
import { test } from "node:test";

import type { JsonObject } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { readSessionTree } from "../../../../skills/dispatch/scripts/lib/usage/adapters.ts";
import { readDelegateSession } from "../../../../skills/dispatch/scripts/lib/usage/delegate.ts";
import { contextSources } from "../../../../skills/dispatch/scripts/toolkit/domain/host-context.ts";
import { defined } from "../../../helpers/guards.ts";
import { readRaw } from "../../../helpers/host-usage.ts";
import { lines, usageFs, query } from "../../../helpers/usage-fs.ts";

/** Builds a host transcript in which each message's prompt grows by 100 tokens per step. */
const transcript = () => {
  const records: unknown[] = [];
  let cached = 0;
  let serial = 0;

  const reply = (
    content: unknown[] = [],
    { write = 100, read = cached, output = 0, model = "opus" } = {}
  ) => {
    serial += 1;
    cached = read + write;
    records.push({
      type: "assistant",
      timestamp: new Date(serial * 100).toISOString(),
      message: {
        id: `m${serial}`,
        model,
        content,
        usage: {
          input_tokens: 0,
          output_tokens: output,
          cache_read_input_tokens: read,
          cache_creation_input_tokens: write,
        },
      },
    });
  };

  const use = (name: string, input: JsonObject) => {
    const id = `t${serial}-${name}-${records.length}`;

    return { type: "tool_use", id, name, input };
  };

  const result = (
    { id }: { id: string },
    content: string | JsonObject[] = "private text"
  ) => {
    records.push({
      type: "user",
      toolUseResult: {},
      message: {
        content: [{ type: "tool_result", tool_use_id: id, content }],
      },
    });
  };

  const user = (content: string, fields: JsonObject = {}) => {
    records.push({ type: "user", ...fields, message: { content } });
  };

  const attachment = (fields: JsonObject) => {
    records.push({ type: "attachment", attachment: fields });
  };

  /** One message that calls the tools, and their results for the next one. */
  const run = (...calls: ReturnType<typeof use>[]) => {
    reply(calls);

    for (const call of calls) {
      result(call);
    }
  };

  const store = () =>
    usageFs({ "/home/.claude/projects/p/host.jsonl": lines(...records) });

  const sources = () => {
    const read = readSessionTree(
      "claude",
      { ...query, endMs: 1_000_000 },
      store()
    );

    return contextSources(defined(read.contextMessages), {
      startMs: 0,
      endMs: 1_000_000,
    });
  };

  return { reply, use, result, user, attachment, run, store, sources };
};

const notification = { origin: { kind: "task-notification" } };

test("context sources: each cause of new context lands in its group", () => {
  const cases: [
    string,
    string | undefined,
    (t: ReturnType<typeof transcript>) => void,
  ][] = [
    [
      "dispatch-rules",
      "references/toolkit.md",
      (t) => {
        t.run(
          t.use("Read", {
            file_path:
              "C:\\Users\\ann\\skills\\dispatch\\references\\toolkit.md",
          })
        );
      },
    ],
    [
      "dispatch-rules",
      "references/verbs/plan.md",
      (t) => {
        t.run(
          t.use("Bash", {
            command: `cat "/s/controller/${"a".repeat(40)}/references/verbs/plan.md"`,
          })
        );
      },
    ],
    [
      "dispatch-rules",
      "SKILL.md",
      (t) => {
        const call = t.use("Skill", { skill: "dispatch-plan" });
        t.run(call);
        t.user(
          "Base directory for this skill: /home/ann/skills/dispatch-plan\n\nprivate text",
          { isMeta: true }
        );
      },
    ],
    [
      "toolkit-results",
      "review run",
      (t) => {
        t.run(
          t.use("Bash", {
            command:
              'node "/opt/dispatch/scripts/dispatch.ts" review run --secret',
          })
        );
      },
    ],
    [
      "agent-replies",
      undefined,
      (t) => {
        t.run(t.use("Agent", { prompt: "private text" }));
      },
    ],
    [
      "agent-replies",
      undefined,
      (t) => {
        t.reply();
        t.user(
          "<task-notification>private text</task-notification>",
          notification
        );
      },
    ],
    [
      "agent-replies",
      undefined,
      (t) => {
        t.reply();
        t.attachment({
          type: "queued_command",
          prompt: "private text",
          ...notification,
        });
        t.attachment({ type: "prompt_snapshot" });
      },
    ],
    [
      "user-messages",
      undefined,
      (t) => {
        t.reply();
        t.user("private text", { origin: { kind: "human" } });
      },
    ],
    [
      "other-tool-results",
      undefined,
      (t) => {
        t.run(t.use("mcp__private_server__query", { command: "private text" }));
      },
    ],
    [
      "other-tool-results",
      undefined,
      (t) => {
        t.run(
          t.use("Read", {
            file_path: "/home/ann/dispatch/references/private-notes.md",
          })
        );
      },
    ],
    [
      "other-tool-results",
      undefined,
      (t) => {
        t.run(t.use("Bash", { command: "node dispatch.ts private text" }));
      },
    ],
    [
      "mixed-or-unknown",
      undefined,
      (t) => {
        t.reply();
        t.user("private text", { isCompactSummary: true });
      },
    ],
    [
      "mixed-or-unknown",
      undefined,
      (t) => {
        t.reply();
        t.attachment({
          type: "critical_system_reminder",
          content: "private text",
        });
      },
    ],
  ];

  for (const [group, name, arrive] of cases) {
    const t = transcript();
    arrive(t);
    t.reply();

    const { rows } = t.sources();

    // The session's first message is mixed, so a mixed cause joins its row.
    const first = { group: "mixed-or-unknown", tokens: 100, calls: 1 };

    assert.deepEqual(
      rows,
      group === "mixed-or-unknown"
        ? [{ ...first, tokens: 200, calls: 2 }]
        : [
            first,
            {
              group,
              ...(name !== undefined && { name }),
              tokens: 100,
              calls: 1,
            },
          ]
    );
    assert.doesNotMatch(JSON.stringify(rows), /ann|private|secret/u);
  }
});

test("context sources: no command, path, skill or message of a transcript leaves a host or a delegate read", () => {
  const t = transcript();
  t.run(
    t.use("Bash", { command: "cat /home/ann/private-notes.md" }),
    t.use("Bash", { command: "node dispatch.ts secret plan" }),
    t.use("Read", {
      file_path: "/home/ann/dispatch/references/private-notes.md",
    }),
    t.use("Skill", { skill: "private-skill" })
  );
  t.user(
    "Base directory for this skill: /home/ann/skills/private-skill\n\nprivate text",
    { isMeta: true }
  );
  t.user("private text");
  t.reply();

  const host = readRaw("claude", { ...query, sessionId: "host" }, t.store());

  const delegate = readDelegateSession({
    ...query,
    platform: "claude",
    resumed: false,
    cwd: "p",
    fs: t.store(),
  });

  assert.equal(host.contextSources?.rows.length, 3);
  assert.equal(delegate.complete, true);
  assert.doesNotMatch(JSON.stringify([host, delegate]), /ann|private|secret/u);
});

test("context sources: own output comes first, a rebuilt cache is rewritten and the parts sum to the cache write", () => {
  const t = transcript();
  const shell = t.use("Bash", { command: "ls" });
  t.reply([shell], { write: 1000, output: 30 });
  t.result(shell);
  t.reply([], { write: 1100, read: 0 });
  t.reply([], { write: 0, model: "<synthetic>" });

  assert.deepEqual(t.sources(), {
    rows: [
      { group: "mixed-or-unknown", tokens: 1000, calls: 1 },
      { group: "own-output", tokens: 30, calls: 1 },
      { group: "other-tool-results", tokens: 70, calls: 1 },
    ],
    rewritten: 1000,
  });
});

/** The rows of one more message, without the session's first one, which is all mixed. */
const sharesAfter = (arrive: (t: ReturnType<typeof transcript>) => void) => {
  const t = transcript();
  arrive(t);
  t.reply();

  return t
    .sources()
    .rows.map(({ group, tokens, calls }) =>
      group === "mixed-or-unknown"
        ? [group, tokens - 100, calls - 1]
        : [group, tokens, calls]
    );
};

test("context sources: causes that enter together share the tokens by the length of their text", () => {
  assert.deepEqual(
    sharesAfter((t) => {
      const call = t.use("Grep", {});
      t.reply([call]);
      t.result(call, "x".repeat(9900));
      t.attachment({ type: "output_style", turnReminder: "y".repeat(100) });
    }),
    // The reminder's share joins the row of the session's first message.
    [
      ["mixed-or-unknown", 1, 1],
      ["other-tool-results", 99, 1],
    ]
  );

  assert.deepEqual(
    sharesAfter((t) => {
      const calls = [t.use("Agent", {}), t.use("Grep", {}), t.use("Grep", {})];
      const [agent, first, second] = calls;
      t.reply(calls);
      t.result(defined(agent), "x".repeat(4000));
      t.result(defined(first), "x".repeat(1000));
      t.result(defined(second), [{ type: "text", text: "x".repeat(1000) }]);
    }),
    [
      ["mixed-or-unknown", 0, 0],
      ["agent-replies", 67, 1],
      ["other-tool-results", 33, 1],
    ]
  );

  assert.deepEqual(
    sharesAfter((t) => {
      const agent = t.use("Agent", {});
      const image = t.use("Read", { file_path: "/home/ann/shot.png" });
      t.reply([agent, image]);
      t.result(agent, "x".repeat(6000));
      t.result(image, [
        { type: "image", source: { data: "x".repeat(100_000) } },
      ]);
    }),
    [
      ["mixed-or-unknown", 0, 0],
      ["agent-replies", 50, 1],
      ["other-tool-results", 50, 1],
    ]
  );
});
