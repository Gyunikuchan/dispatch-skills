import crypto from "node:crypto";

/** Hex SHA-256 of text or bytes. */
export const sha256 = (data: string | Uint8Array) =>
  crypto.createHash("sha256").update(data).digest("hex");
