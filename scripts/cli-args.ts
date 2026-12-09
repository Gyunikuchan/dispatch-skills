// Argument parsing shared by the maintainer checks that accept `--root <dir>`.

/** The `--root` directory, or `.` when absent; throws when the flag has no value. */
export const toolingRoot = (args: readonly string[]) => {
  const index = args.indexOf("--root");

  if (index === -1) {
    return ".";
  }

  const value = args[index + 1];

  if (value === undefined || value === "" || value.startsWith("--")) {
    throw new Error("--root requires a directory value");
  }

  return value;
};
