import { describe, it } from "node:test";

import { landInEitherOrder } from "./helpers/sync-parallel.ts";

describe("parallel sessions delivering into one caller branch", () => {
  it("sessions changing the same lines land in either order after a resolved conflict, and equal changes add no second commit", async () => {
    await landInEitherOrder(["the same lines", "equal changes"]);
  });
});
