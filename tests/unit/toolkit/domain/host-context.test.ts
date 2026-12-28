import assert from "node:assert/strict";
import { test } from "node:test";

import type { JsonObject } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { readSessionTree } from "../../../../skills/dispatch/scripts/lib/usage/adapters.ts";
import { readDelegateSession } from "../../../../skills/dispatch/scripts/lib/usage/delegate.ts";
import { contextSources } from "../../../../skills/dispatch/scripts/toolkit/domain/host-context.ts";
import { defined } from "../../../helpers/guards.ts";
import { readRaw } from "../../../helpers/host-usage.ts";
import { lines, usageFs, query } from "../../../helpers/usage-fs.ts";

interface ScriptedCall {
  name: string;
  input: JsonObject;
  returned?: string;
  failed?: boolean;
  /** Replaces the field that keeps the result of a successful call. */
  kept?: unknown;
}

/** Builds a host transcript in which each message's prompt grows by 100 tokens per step. */
const transcript = () => {
  const records: unknown[] = [];
  let cached = 0;
  let serial = 0;
  let repeat: ((content: unknown[]) => void) | undefined;

  const reply = (
    content: unknown[] = [],
    { write = 100, read = cached, output = 0, model = "opus" } = {}
  ) => {
    serial += 1;
    cached = read + write;

    const record = {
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
    };

    records.push(record);
    repeat = (more) => {
      records.push({
        ...record,
        message: { ...record.message, content: more },
      });
    };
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

  /** Another transcript entry of the last message, which repeats its usage. */
  const again = (content: unknown[]) => {
    repeat?.(content);
  };

  const compact = () => {
    records.push({ type: "system", subtype: "compact_boundary" });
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

  /** Appends a record of a call that a script made, and of its result. */
  const recorded = ({ name, input, returned, failed, kept }: ScriptedCall) => {
    const id = `repl_${records.length}`;
    const block = { type: "tool_result", tool_use_id: id };

    records.push(
      {
        type: "assistant",
        isVirtual: true,
        timestamp: new Date(serial * 100).toISOString(),
        message: {
          id: `v${records.length}`,
          model: "<synthetic>",
          content: [{ type: "tool_use", id, name, input }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: "user",
        isVirtual: true,
        turnCompanion: true,
        toolUseResult: {},
        message: {
          content: [
            failed === true
              ? { ...block, is_error: true, content: returned }
              : { ...block, content: "" },
          ],
        },
        ...(failed !== true && {
          hostContent: kept ?? [{ ...block, content: returned }],
        }),
      }
    );
  };

  /** One message that runs a script, the delivery of its output, and the records of its calls. */
  const script = (
    delivery: "poll" | "attachment",
    output: string,
    ...calls: ScriptedCall[]
  ) => {
    const repl = use("REPL", { code: "private text" });
    const poll = use("Poll", {});
    reply(delivery === "poll" ? [repl, poll] : [repl]);
    result(repl, "");

    if (delivery === "poll") {
      attachment({
        type: "poll_events",
        deliveredVia: "poll_tool",
        pollCall: poll.id,
        envelopes: [],
        kinds: [],
      });
      result(poll, output);
    } else {
      attachment({
        type: "poll_events",
        envelopes: [output],
        kinds: ["repl-eval"],
      });
    }

    for (const call of calls) {
      recorded(call);
    }
  };

  const store = () =>
    usageFs({ "/home/.claude/projects/p/host.jsonl": lines(...records) });

  const sources = (
    startMs = 0,
    isOwned?: (message: { atMs: number }) => boolean
  ) => {
    const read = readSessionTree(
      "claude",
      { ...query, endMs: 1_000_000 },
      store()
    );

    return contextSources(
      defined(read.contextMessages),
      { startMs, endMs: 1_000_000 },
      isOwned
    );
  };

  return {
    reply,
    use,
    result,
    user,
    again,
    compact,
    attachment,
    run,
    recorded,
    script,
    store,
    sources,
  };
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
      "other tools",
      (t) => {
        t.run(t.use("mcp__private_server__query", { command: "private text" }));
      },
    ],
    [
      "other-tool-results",
      "file reads",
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
      "shell",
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
    const first = {
      group: "mixed-or-unknown",
      tokens: 100,
      calls: 1,
      rereadTokens: 100,
    };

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
              rereadTokens: 0,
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
  t.script("attachment", "private text", {
    name: "Bash",
    input: { command: "cat /home/ann/private-notes.md" },
    returned: "private text",
  });
  t.reply();

  const host = readRaw("claude", { ...query, sessionId: "host" }, t.store());

  const delegate = readDelegateSession({
    ...query,
    platform: "claude",
    resumed: false,
    cwd: "p",
    fs: t.store(),
  });

  assert.equal(host.contextSources?.rows.length, 5);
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
      {
        group: "mixed-or-unknown",
        tokens: 1000,
        calls: 1,
        rereadTokens: 0,
      },
      { group: "own-output", tokens: 30, calls: 1, rereadTokens: 0 },
      {
        group: "other-tool-results",
        name: "shell",
        tokens: 70,
        calls: 1,
        rereadTokens: 0,
      },
    ],
    rewritten: 1000,
    turns: 2,
    averageContext: 1050,
    largestContext: 1100,
    compactions: 0,
    toolTurns: 1,
    singleCallTurns: 1,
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

/** Re-read tokens of each row by its name, or by its group when it has none. */
const rereadOf = ({ rows }: ReturnType<typeof contextSources>) =>
  Object.fromEntries(
    rows.map((row) => [row.name ?? row.group, row.rereadTokens])
  );

/** One message with two tools and one MCP tool, an expired cache, a full read and a compaction. */
const longSession = () => {
  const t = transcript();
  const shell = t.use("Bash", { command: "ls" });
  const file = t.use("Read", { file_path: "/home/ann/a.ts" });
  const server = t.use("mcp__private_server__query", {});
  t.reply([shell], { write: 1000 });
  t.again([file]);
  t.result(shell);
  t.result(file);
  t.reply([server], { write: 200 });
  t.result(server);
  t.reply([], { write: 1300, read: 0 });
  t.reply([], { write: 100, read: 1300 });
  t.compact();
  t.reply([], { write: 500, read: 300 });
  t.reply([], { write: 100, read: 800 });

  return t;
};

test("context sources: each later message reads a source again until a compaction", () => {
  const sources = longSession().sources();

  assert.deepEqual(rereadOf(sources), {
    "mixed-or-unknown": 2000,
    shell: 100,
    "file reads": 100,
    "other tools": 100,
  });
  assert.doesNotMatch(JSON.stringify(sources), /private|server|ann/u);
});

test("context sources: turns, prompts, compactions and single-call turns come from the transcript", () => {
  const { rows, rewritten, ...counts } = longSession().sources();

  // Prompts of 1000, 1200, 1300, 1400, 800 and 900; the first message made two calls.
  assert.deepEqual(counts, {
    turns: 6,
    averageContext: 1100,
    largestContext: 1400,
    compactions: 1,
    toolTurns: 2,
    singleCallTurns: 1,
  });
});

test("context sources: context from before the window belongs to no row, and the reads scale to what the rows hold", () => {
  const t = transcript();
  const shell = t.use("Bash", { command: "ls" });
  t.reply([shell], { write: 1000 });
  t.result(shell);
  t.reply([], { write: 200 });
  t.reply([], { write: 100, read: 150 });
  t.reply([], { write: 100, read: 5000 });

  // The 1,200 cached tokens of the window's first message are all from before it.
  assert.deepEqual(rereadOf(t.sources(150)), {
    shell: 200 + 150,
    "mixed-or-unknown": 0,
  });
});

test("context sources: a message of another run sizes the next growth and is no turn", () => {
  const t = transcript();
  t.reply([], { write: 1000 });
  t.reply([], { write: 200 });
  t.reply([], { write: 100 });

  const sources = t.sources(0, ({ atMs }) => atMs === 200);

  assert.deepEqual(
    [sources.turns, sources.rows, sources.rewritten],
    [
      2,
      [
        {
          group: "mixed-or-unknown",
          tokens: 1100,
          calls: 2,
          rereadTokens: 1000,
        },
      ],
      0,
    ]
  );
});

/** Name, or group without one, and new tokens of each row. */
const tokensOf = (t: ReturnType<typeof transcript>) =>
  t.sources().rows.map((row) => [row.name ?? row.group, row.tokens]);

// The session's first message is all mixed.
const FIRST = ["mixed-or-unknown", 100];

const shellCall = (length: number) => ({
  name: "Bash",
  input: { command: "ls" },
  returned: "x".repeat(length),
});

test("context sources: the output of a script is shared over its calls by the length of their results", () => {
  for (const delivery of ["poll", "attachment"] as const) {
    const t = transcript();
    t.script(
      delivery,
      "x".repeat(500),
      shellCall(100),
      {
        name: "Read",
        input: { file_path: "/home/ann/a.ts" },
        returned: "x".repeat(200),
        failed: true,
      },
      {
        name: "Bash",
        input: {
          command: 'node "/opt/dispatch/scripts/dispatch.ts" review run',
        },
        returned: "x".repeat(300),
      },
      {
        name: "Read",
        input: { file_path: "/s/dispatch/references/toolkit.md" },
        returned: "x".repeat(400),
      }
    );
    t.reply();

    assert.deepEqual(
      tokensOf(t),
      [
        FIRST,
        ["shell", 10],
        ["file reads", 20],
        ["review run", 30],
        ["references/toolkit.md", 40],
      ],
      delivery
    );
  }

  // In some permission modes the result of the script itself holds the output.
  const t = transcript();
  t.run(t.use("REPL", {}));
  t.recorded(shellCall(100));
  t.reply();

  assert.deepEqual(tokensOf(t), [FIRST, ["shell", 100]]);
});

test("context sources: script output without a recorded result stays with other tools", () => {
  for (const calls of [
    [],
    [shellCall(0)],
    [{ ...shellCall(100), kept: "malformed" }],
    [{ ...shellCall(100), kept: [null] }],
  ]) {
    const t = transcript();
    t.script("poll", "x".repeat(500), ...calls);
    t.reply();

    assert.deepEqual(tokensOf(t), [FIRST, ["other tools", 100]]);
  }
});

test("context sources: a marker without output and a call without a delivery add nothing", () => {
  const t = transcript();
  t.reply();
  t.attachment({ type: "poll_events", envelopes: [], kinds: [] });
  t.recorded(shellCall(100));
  t.user("x".repeat(100));
  // Its first message takes what entered above; the next one takes the delivery.
  t.script("attachment", "x".repeat(100));
  t.reply();

  assert.deepEqual(tokensOf(t), [
    FIRST,
    ["user-messages", 100],
    ["other tools", 100],
  ]);
});

test("context sources: an attachment that can hold more than script output keeps its cause", () => {
  for (const fields of [
    {},
    { envelopes: "private text", kinds: ["repl-eval"] },
    { envelopes: [{}], kinds: ["repl-eval"] },
    { envelopes: ["private text"] },
    { envelopes: ["private text"], kinds: [null] },
    { envelopes: ["private text"], kinds: ["repl-eval", "other"] },
  ]) {
    const t = transcript();
    t.reply();
    t.attachment({ type: "poll_events", ...fields });
    t.recorded(shellCall(100));
    t.reply();

    assert.deepEqual(
      tokensOf(t),
      [["mixed-or-unknown", 200]],
      JSON.stringify(fields)
    );
  }
});

test("context sources: beside other causes, script output weighs as much as it delivered", () => {
  const t = transcript();
  t.script("attachment", "x".repeat(100), shellCall(9900));
  t.user("x".repeat(900));
  t.reply();

  // Causes that enter otherwise come before the shares of the script.
  assert.deepEqual(tokensOf(t), [FIRST, ["user-messages", 90], ["shell", 10]]);
});
