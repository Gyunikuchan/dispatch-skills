// Publishes one breaker or quota failure into a session database from its own process: `node publish-records.ts <session> <job-json>`.
// Exit 0 when it landed; exit 1 when the last attempt still failed or the first failure was not a refused write.
import { parseJson } from "../../../skills/dispatch/scripts/lib/json.ts";
import { quotaStore } from "../../../skills/dispatch/scripts/lib/quota-store.ts";
import { ToolError } from "../../../skills/dispatch/scripts/lib/tool-error.ts";
import { narrow, numeric, text, withFields } from "../../helpers/guards.ts";

const ATTEMPTS = 3;

const job = narrow(
  parseJson(process.argv[3] ?? ""),
  withFields({
    kind: text,
    platform: text,
    name: text,
    at: numeric,
  })
);

const store = quotaStore(process.argv[2] ?? "");

const publish = () => {
  switch (job.kind) {
    case "dead-cli": {
      store.settleDeadCli(
        { platform: job.platform, slot: job.name },
        { review: `review-${job.at}`, round: 1, cls: "timeout" }
      );
      break;
    }

    case "empty-output": {
      store.settleEmptyOutput(
        { platform: job.platform, model: job.name },
        true
      );
      break;
    }

    case "quota": {
      const key = { platform: job.platform, model: job.name, mode: "cli" };

      store.quotaFailed(key, store.quota(key).generation, job.at);
      break;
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
      publish();

      return;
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
  withRetries();
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
}
