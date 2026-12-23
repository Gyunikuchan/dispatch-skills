import { appendRecords } from "../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { present } from "../../skills/dispatch/scripts/toolkit/narrow.ts";

/** Appends one record; returns its own result, with the warnings when it raised any. */
export const appendOne = async (...args: Parameters<typeof appendRecords>) => {
  const { results, warnings } = await appendRecords(...args);

  return {
    ...present(results[0], "an append result"),
    ...(warnings.length > 0 && { warnings }),
  };
};
