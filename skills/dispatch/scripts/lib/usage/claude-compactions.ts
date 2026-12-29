import { row } from "../json.ts";
import type { JsonObject, JsonValue } from "../json.ts";
import { recordTime, transcriptRows } from "./read.ts";
import type { RecordTime } from "./read.ts";

export interface CompactionCall {
  request: RecordTime;
  /** Absent without a reply record. */
  reply?: RecordTime;
  model?: string;
  effort: string | null;
  /** The first and last uuid of each run of messages that the call covers. */
  covered: string[];
  /** The raw Claude API usage record. */
  usage?: JsonValue | undefined;
}

const requestOf = (
  entry: JsonObject,
  sent: JsonObject
): CompactionCall | undefined => {
  const request = recordTime(entry["timestamp"]);

  if (!request) {
    return undefined;
  }

  const runs = row(sent["from"])?.["runs"];
  const effort = row(sent["output_config"])?.["effort"];
  const { model } = sent;

  return {
    request,
    ...(typeof model === "string" && model && { model }),
    effort: typeof effort === "string" ? effort : null,
    covered: (Array.isArray(runs) ? runs : [])
      .flatMap((run: unknown) => [row(run)?.["first"], row(run)?.["last"]])
      .filter((uuid): uuid is string => typeof uuid === "string"),
  };
};

/** The compaction calls in the text of one call record file; a record of another shape is left out. */
export const compactionCalls = (text: Buffer): CompactionCall[] => {
  const requests = new Map<string, CompactionCall>();
  const parents = new Map<string, string>();
  const replies: { parent: string; entry: JsonObject; came: JsonObject }[] = [];

  for (const entry of transcriptRows(text)) {
    if (!entry) {
      continue;
    }

    const { uuid, parentUuid } = entry;

    if (typeof uuid === "string" && typeof parentUuid === "string") {
      parents.set(uuid, parentUuid);
    }

    const attachment = row(entry["attachment"]);

    if (
      attachment?.["type"] !== "model_call" ||
      attachment["source"] !== "compact"
    ) {
      continue;
    }

    const sent = row(attachment["sent"]);
    const came = row(attachment["came"]);

    if (sent && typeof uuid === "string") {
      const call = requestOf(entry, sent);

      if (call) {
        requests.set(uuid, call);
      }
    } else if (came && typeof parentUuid === "string") {
      replies.push({ parent: parentUuid, entry, came });
    }
  }

  // Calls can interleave, so the parent links join them: a reply follows its request directly or through the summary prompt.
  for (const { parent, entry, came } of replies) {
    const call =
      requests.get(parent) ?? requests.get(parents.get(parent) ?? "");

    const reply = recordTime(entry["timestamp"]);

    if (call && reply) {
      call.reply = reply;
      call.usage = came["usage"];
    }
  }

  return [...requests.values()];
};
