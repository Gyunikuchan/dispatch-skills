export const integrationBranch = (sid: string) => `dispatch/${sid}/integration`;

/** Holds the submitted candidate of a writer launch. */
export const candidateRef = (sid: string, task: string, launch: number) =>
  `refs/dispatch/${sid}/candidates/${task}-${launch}`;

/** Holds the work of an abandoned launch, or the candidate of an abandoned integration. */
export const abandonedRef = (sid: string, task: string, launch: number) =>
  `refs/dispatch/${sid}/abandoned/${task}-${launch}`;

/** Holds the integration commit that the latest delivery applied. */
export const deliveredSourceRef = (sid: string) =>
  `refs/dispatch/${sid}/delivered-source`;
