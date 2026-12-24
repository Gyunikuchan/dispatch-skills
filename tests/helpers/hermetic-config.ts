// Preloaded by every test run (`--import`): test workers read the repository skill as a fresh clone does.
// A maintainer's git-ignored config would otherwise change routing and enable diagnostics, which hashes the whole skill on every CLI call.
import { inTestWorker } from "../../scripts/test-tiers.ts";

if (inTestWorker()) {
  await import("./hidden-config.ts");
}
