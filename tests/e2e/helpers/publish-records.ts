// Publishes one breaker or quota record into a session database from its own process: `node publish-records.ts <session> <job-json>`.
// Exit 0 when the record landed; exit 1 when the last attempt still failed or the first failure was not a refused write.
import { parseJson } from "../../../skills/dispatch/scripts/lib/json.ts";
import { quotaStore } from "../../../skills/dispatch/scripts/lib/quota-store.ts";
import { ToolError } from "../../../skills/dispatch/scripts/lib/tool-error.ts";
import { quotaBucket } from "../../../skills/dispatch/scripts/policy/quota.ts";
import { narrow, numeric, text, withFields } from "../../helpers/guards.ts";

const ATTEMPTS = 3;

const job = narrow(
  parseJson(process.argv[3] ?? ""),
  withFields({
    kind: text,
    repositoryRoot: text,
    platform: text,
    name: text,
    at: numeric,
  })
);

const store = quotaStore(process.argv[2] ?? "", job.repositoryRoot);

const publish = () => {
  switch (job.kind) {
    case "dead-cli": {
      store.appendDeadCli(
        { platform: job.platform, slot: job.name },
        {
          kind: "round-failure",
          review: `review-${job.at}`,
          round: 1,
          cls: "timeout",
        },
        job.at
      );

      return true;
    }

    case "empty-output": {
      store.appendEmptyOutput(
        { platform: job.platform, model: job.name },
        "empty-output-failure",
        job.at
      );

      return true;
    }

    case "quota": {
      return store.observe(
        store.generation({
          platform: job.platform,
          model: job.name,
          mode: "cli",
        }),
        quotaBucket(job.at),
        job.at
      );
    }

    default: {
      throw new Error(`Unknown publish kind ${job.kind}`);
    }
  }
};

/** A refused write (`lock-held`) rolls back, so a retry writes nothing twice. */
const withRetries = () => {
  for (let tries = 1; ; tries += 1) {
    try {
      return publish();
    } catch (error) {
      if (
        !(error instanceof ToolError && error.reason === "lock-held") ||
        tries === ATTEMPTS
      ) {
        throw error;
      }
    }
  }
};

try {
  process.stdout.write(`${JSON.stringify({ published: withRetries() })}\n`);
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
}
