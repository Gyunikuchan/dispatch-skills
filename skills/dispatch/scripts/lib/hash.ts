import crypto from "node:crypto";

export const sha256 = (data: string | Uint8Array) =>
  crypto.createHash("sha256").update(data).digest("hex");
