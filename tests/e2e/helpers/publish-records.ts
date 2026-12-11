// Publishes one breaker or quota record into a session database from its own process: `node publish-records.ts <session> <job-json>`.
// Exit 0 when the record landed; exit 1 when the last attempt still failed or the first failure was not a refused write.
import { parseJson } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  publishDeadCli,
  publishQuotaFailure,
  readQuotaState,
  recordEmptyOutputFailure,
} from "../../../skills/dispatch/scripts/lib/quota-store.ts";
import { ToolError } from "../../../skills/dispatch/scripts/lib/tool-error.ts";
import { narrow, numeric, text, withFields } from "../../helpers/guards.ts";

const ATTEMPTS = 3;
const BUCKET_WIDTH = 3_600_000;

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

const options = {
  sessionDir: process.argv[2] ?? "",
  repositoryRoot: job.repositoryRoot,
  bucketWidth: BUCKET_WIDTH,
};

/** A fail-open call reports a lost write as `warning`; a throwing call reports a refused write as `lock-held`. Both retry, because a refused write rolls back and a retry writes nothing twice. */
const withRetries = <T extends object>(attempt: () => T) => {
  for (let tries = 1; ; tries += 1) {
    try {
      const result = attempt();

      if (!("warning" in result) || tries === ATTEMPTS) {
        return result;
      }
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

const publish = () => {
  switch (job.kind) {
    case "dead-cli": {
      return withRetries(() =>
        publishDeadCli(
          options,
          { platform: job.platform, slot: job.name },
          {
            kind: "round-failure",
            review: `review-${job.at}`,
            round: 1,
            cls: "timeout",
          },
          job.at
        )
      );
    }

    case "empty-output": {
      return withRetries(() =>
        recordEmptyOutputFailure(
          options,
          { platform: job.platform, model: job.name },
          job.at
        )
      );
    }

    case "quota": {
      const key = { platform: job.platform, model: job.name, mode: "cli" };

      return withRetries(() => {
        const [generation] = readQuotaState(options, [key], job.at).generations;

        return generation === undefined
          ? { warning: "no quota generation" }
          : publishQuotaFailure(options, key, generation.generation, job.at);
      });
    }

    default: {
      throw new Error(`Unknown publish kind ${job.kind}`);
    }
  }
};

try {
  const result = publish();

  if ("warning" in result) {
    throw new Error(
      `Record lost after ${ATTEMPTS} attempts: ${result.warning}`
    );
  }

  process.stdout.write(
    `${JSON.stringify("published" in result ? result : { published: true })}\n`
  );
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
}
