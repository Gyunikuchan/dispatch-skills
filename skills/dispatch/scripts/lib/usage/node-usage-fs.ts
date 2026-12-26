import fs from "node:fs";
import zlib from "node:zlib";

import { nodeErrorCode } from "../fs-ext.ts";
import { getSqlite } from "../sqlite.ts";
import type { HostUsageFs } from "./store.ts";

export const nodeHostUsageFs: HostUsageFs = {
  list(dir) {
    try {
      return fs.readdirSync(dir);
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(nodeErrorCode(error) ?? "")) {
        return [];
      }

      throw error;
    }
  },
  stat(file) {
    try {
      const s = fs.statSync(file);

      return { size: s.size, mtimeMs: s.mtimeMs };
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(nodeErrorCode(error) ?? "")) {
        return null;
      }

      throw error;
    }
  },
  read(file, maxBytes) {
    const fd = fs.openSync(file, "r");

    try {
      const chunks: Buffer[] = [];
      let total = 0;

      while (total < maxBytes) {
        const data = Buffer.allocUnsafe(
          Math.min(1024 * 1024, maxBytes - total)
        );

        const count = fs.readSync(fd, data, 0, data.length, null);

        if (!count) {
          break;
        }

        chunks.push(data.subarray(0, count));
        total += count;
      }

      return Buffer.concat(chunks, total);
    } finally {
      fs.closeSync(fd);
    }
  },
  decompress:
    typeof zlib.zstdDecompressSync === "function"
      ? (data, maxBytes) =>
          zlib.zstdDecompressSync(data, { maxOutputLength: maxBytes })
      : null,
  readDb(file, use) {
    // NOTE: SQLite reports a missing file without its native code.
    fs.statSync(file);
    const { DatabaseSync } = getSqlite();
    const db = new DatabaseSync(file, { readOnly: true });

    try {
      return use(db);
    } finally {
      db.close();
    }
  },
};
