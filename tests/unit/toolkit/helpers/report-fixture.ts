import { planOf } from "../../../helpers/artifacts.ts";
import type { PlanTask } from "../../../helpers/artifacts.ts";

/** A plan of `count` independent tasks, each with one new file, one criterion and one command, beside a shared contract command. */
export const reportPlan = (count = 4) => {
  const numbers = Array.from({ length: count }, (_, index) => index + 1);

  return planOf(
    numbers.map((n): PlanTask => ({
      id: `T${n}`,
      title: `Task ${n}`,
      criteria: [`SC${n}`],
      files: [`[NEW] src/task-${n}.ts`],
    })),
    {
      checks: [
        ...numbers.map((n) => `node verify-${n}.js`),
        "node contract-check.js",
      ],
    }
  ).replace("# Work\n", "# Report fixture\n");
};
