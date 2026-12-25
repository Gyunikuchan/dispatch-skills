import { after } from "node:test";

interface Entry {
  release: () => void;
  due: boolean;
}

const entries: Entry[] = [];

/** Runs `release` after the current test ends, or after the file when no test runs. `after` hooks run in the order of registration, but a fixture restores the globals that it found, so a release waits for every later one. Call it before an `await` of a promise that tests share, because Node gives a later hook to the test that made that promise. */
export const onRelease = (release: () => void) => {
  const entry: Entry = { release, due: false };

  entries.push(entry);
  after(() => {
    entry.due = true;

    while (entries.at(-1)?.due === true) {
      entries.pop()?.release();
    }
  });
};
