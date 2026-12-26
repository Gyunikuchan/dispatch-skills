import { appendRecords } from "../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { present } from "../../skills/dispatch/scripts/toolkit/narrow.ts";

export const appendOne = async (...args: Parameters<typeof appendRecords>) => {
  const { results, warnings } = await appendRecords(...args);

  return {
    ...present(results[0], "an append result"),
    ...(warnings.length > 0 && { warnings }),
  };
};
