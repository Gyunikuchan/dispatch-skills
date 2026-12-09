/** Runs every item with at most `limit` in flight; results keep input order, and a rejection rethrows only after every run settled. */
export const settleBounded = async <T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>
) => {
  const settled: PromiseSettledResult<R>[] = [];
  const queue = items.entries();

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (const [index, item] of queue) {
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- each worker holds one slot of the bounded pool.
          settled[index] = { status: "fulfilled", value: await run(item) };
        } catch (error) {
          settled[index] = { status: "rejected", reason: error };
        }
      }
    })
  );

  const rejected = settled.find((result) => result.status === "rejected");

  if (rejected?.status === "rejected") {
    throw rejected.reason;
  }

  return settled.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : []
  );
};
