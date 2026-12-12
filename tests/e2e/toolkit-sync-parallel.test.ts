import { describe, it } from "node:test";

import { landInEitherOrder } from "./helpers/sync-parallel.ts";

describe("parallel sessions delivering into one caller branch", () => {
  it("sessions changing different paths or hunks land in either order, with one caller commit each", async () => {
    await landInEitherOrder(["different paths", "different hunks of one file"]);
  });
});
