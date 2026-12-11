const warningType = (warning: unknown, args: readonly unknown[]) => {
  const [typeOrOptions] = args;

  if (typeof typeOrOptions === "string") {
    return typeOrOptions;
  }

  if (
    typeof typeOrOptions === "object" &&
    typeOrOptions !== null &&
    "type" in typeOrOptions &&
    typeof typeOrOptions.type === "string"
  ) {
    return typeOrOptions.type;
  }

  return warning instanceof Error ? warning.name : undefined;
};

const warningMessage = (warning: unknown) =>
  warning instanceof Error ? warning.message : String(warning);

const isSqliteExperimentalWarning = (
  warning: unknown,
  args: readonly unknown[]
) =>
  warningType(warning, args) === "ExperimentalWarning" &&
  /sqlite/iu.test(warningMessage(warning));

let warningFilterInstalled = false;

// NOTE: Node prints one ExperimentalWarning when `node:sqlite` loads (Node 22 to 24); other
// warnings must keep their original path, so only that one warning is dropped.
const installWarningFilter = () => {
  if (warningFilterInstalled) {
    return;
  }

  warningFilterInstalled = true;

  // SAFETY: the overloads of `emitWarning` all take a warning first and pass the rest through unread; the wrapper forwards the arguments it received.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the overload set has no single signature that accepts forwarded rest arguments.
  const original = process.emitWarning.bind(process) as (
    warning: string | Error,
    ...args: unknown[]
  ) => void;

  process.emitWarning = (warning: string | Error, ...args: unknown[]) => {
    if (!isSqliteExperimentalWarning(warning, args)) {
      original(warning, ...args);
    }
  };
};

/** Loads `node:sqlite` on first use only, so runs that never open a database do not pay for it. */
export const getSqlite = () => {
  installWarningFilter();

  return process.getBuiltinModule("node:sqlite");
};
