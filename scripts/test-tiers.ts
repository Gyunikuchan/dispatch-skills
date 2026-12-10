/** Test tiers by directory; every test file sits under one of them. */
export const TIERS = [
  "tests/unit/policy/",
  "tests/unit/platforms/",
  "tests/unit/lib/",
  "tests/unit/toolkit/",
  "tests/integration/",
  "tests/tooling/",
  "tests/e2e/",
] as const;

/** The tier whose tests may spawn processes and use real Git; `npm run test:e2e` runs it alone. */
export const E2E_TIER = "tests/e2e/";

/** True for a path (absolute or repository-relative, any separator) inside the e2e tier. */
export const isE2eFile = (file: string) => {
  const posix = file.replaceAll("\\", "/");

  return posix.startsWith(E2E_TIER) || posix.includes(`/${E2E_TIER}`);
};
