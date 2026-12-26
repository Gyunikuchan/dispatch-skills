import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { OVERLAY_ROOT, scanOverlay } from "./scan.ts";

// The type check passes syntax and `.js` specifiers that type stripping on the Node 22 floor rejects; CI runs this load on Node 22.
test("every shipped module loads by type stripping on the engines floor", async () => {
  const shipped = scanOverlay(undefined, false)
    .map(({ path: file }) => file)
    .filter((file) => file.startsWith("skills/") && /\.m?[jt]s$/u.test(file));

  assert.ok(shipped.includes("skills/dispatch/scripts/dispatch.ts"));

  const loads = await Promise.allSettled(
    shipped.map(async (file) => {
      await import(pathToFileURL(path.join(OVERLAY_ROOT, file)).href);
    })
  );

  assert.deepEqual(
    loads.flatMap((load, index) =>
      load.status === "rejected"
        ? [`${shipped[index]} on Node ${process.version}: ${load.reason}`]
        : []
    ),
    []
  );
});
