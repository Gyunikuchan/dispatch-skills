import crypto from "node:crypto";

/** The object ID that a fake Git answers for `name`; code reads only a real ID shape. */
export const gitId = (name: string) =>
  crypto.createHash("sha1").update(name).digest("hex");
