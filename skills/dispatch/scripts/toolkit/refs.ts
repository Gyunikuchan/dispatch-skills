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

/** Holds the integration commit of a dropped follow-up. */
export const droppedRef = (sid: string, followUp: number) =>
  `refs/dispatch/${sid}/dropped/${followUp}`;

/** Holds the newest commit that a squash replaced; `n` counts the squashes of the session. */
export const squashedRef = (sid: string, n: number) =>
  `refs/dispatch/${sid}/squashed/${n}`;
