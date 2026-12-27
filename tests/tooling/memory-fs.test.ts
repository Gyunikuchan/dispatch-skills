import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { pretendOs } from "../helpers/host-os.ts";
import { memoryFs } from "../helpers/memory-fs.ts";
import { memorySessionDbFactory } from "../helpers/session-db.ts";

/** A path under the scenario's own empty folder. */
type At = (...names: string[]) => string;

const put = (file: string, content = "") => {
  fs.writeFileSync(file, content);
};

const text = (file: string) => fs.readFileSync(file, "utf-8");

const names = (dir: string) => fs.readdirSync(dir).toSorted();

// SECTION: the table
/** Behaviour that is the same on Windows, macOS and Linux; a refusal whose code differs between them is only a refusal. */
const scenarios = {
  "nothing is written into a missing folder": (at) => {
    put(at("a.txt"));

    const writes = {
      append: () => {
        fs.appendFileSync(at("no", "a.txt"), "");
      },
      copy: () => {
        fs.copyFileSync(at("a.txt"), at("no", "a.txt"));
      },
      mkdir: () => {
        fs.mkdirSync(at("no", "deep"));
      },
      open: () => {
        fs.closeSync(fs.openSync(at("no", "a.txt"), "wx"));
      },
      rename: () => {
        fs.renameSync(at("a.txt"), at("no", "a.txt"));
      },
      write: () => {
        put(at("no", "a.txt"));
      },
    };

    for (const [name, write] of Object.entries(writes)) {
      assert.throws(write, { code: "ENOENT" }, name);
    }

    assert.deepEqual(names(at()), ["a.txt"]);
  },
  "a missing path is ENOENT, and statSync can return undefined for it": (
    at
  ) => {
    const missing = at("absent");

    const reads = {
      copy: () => {
        fs.copyFileSync(missing, at("copy"));
      },
      lstat: () => fs.lstatSync(missing),
      open: () => fs.openSync(missing, "r"),
      read: () => fs.readFileSync(missing),
      readdir: () => fs.readdirSync(missing),
      readlink: () => fs.readlinkSync(missing),
      realpath: () => fs.realpathSync(missing),
      rename: () => {
        fs.renameSync(missing, at("moved"));
      },
      rm: () => {
        fs.rmSync(missing);
      },
      rmdir: () => {
        fs.rmdirSync(missing);
      },
      stat: () => fs.statSync(missing),
      unlink: () => {
        fs.unlinkSync(missing);
      },
      utimes: () => {
        fs.utimesSync(missing, 1, 1);
      },
    };

    for (const [name, read] of Object.entries(reads)) {
      assert.throws(read, { code: "ENOENT" }, name);
    }

    assert.equal(fs.statSync(missing, { throwIfNoEntry: false }), undefined);
    assert.equal(fs.existsSync(missing), false);
    fs.rmSync(missing, { force: true });
  },
  "mkdirSync returns the first folder that a recursive call made": (at) => {
    // Windows gives the path in its namespaced form.
    const make = (...parts: string[]) =>
      path.toNamespacedPath(
        fs.mkdirSync(at(...parts), { recursive: true }) ?? "none"
      );

    assert.equal(make("one", "two"), path.toNamespacedPath(at("one")));
    assert.equal(make("one", "two"), path.toNamespacedPath("none"));
    assert.equal(make("one", "b", "c"), path.toNamespacedPath(at("one", "b")));
    fs.mkdirSync(at("plain"));
    assert.throws(
      () => {
        fs.mkdirSync(at("plain"));
      },
      { code: "EEXIST" }
    );
    put(at("file"));
    assert.throws(() => fs.mkdirSync(at("file"), { recursive: true }), {
      code: "EEXIST",
    });
  },
  "a write replaces, appends or refuses as its flag says": (at) => {
    const file = at("a.txt");

    put(file, "one");
    put(file, "two");
    assert.equal(text(file), "two");
    fs.writeFileSync(file, " a", { flag: "a" });
    fs.appendFileSync(file, "!");
    assert.equal(text(file), "two a!");
    assert.throws(
      () => {
        fs.writeFileSync(file, "x", { flag: "wx" });
      },
      { code: "EEXIST" }
    );
    fs.writeFileSync(at("new.txt"), "6869", { encoding: "hex", flag: "a" });
    assert.equal(text(at("new.txt")), "hi");
    fs.mkdirSync(at("dir"));
    assert.throws(() => {
      put(at("dir"));
    });
    assert.throws(() => {
      put(at("a.txt", "below"));
    });
  },
  "copyFileSync makes an independent file": (at) => {
    put(at("a"), "one");
    put(at("b"), "old");
    fs.copyFileSync(at("a"), at("b"));
    put(at("a"), "two");
    assert.equal(text(at("b")), "one");
  },
  "statSync has the size, kind and times of an entry": (at) => {
    const file = at("a.txt");

    put(file, "é");
    fs.utimesSync(file, 1, 5);
    assert.equal(fs.statSync(file).mtimeMs, 5000);
    fs.utimesSync(at(), 1, 5);

    const before = fs.statSync(file);

    assert.equal(before.size, 2);
    assert.ok(before.isFile() && !before.isDirectory());
    assert.ok(!fs.lstatSync(file).isSymbolicLink());
    assert.ok(before.ctimeMs > 5000);

    put(file, "new");
    assert.ok(fs.statSync(file).mtimeMs > 5000);
    assert.ok(fs.statSync(file).ctimeMs >= before.ctimeMs);
    assert.equal(fs.statSync(at()).mtimeMs, 5000);

    put(at("b.txt"));
    assert.ok(fs.statSync(at()).mtimeMs > 5000);
    assert.ok(fs.statSync(at()).isDirectory());
  },
  "renameSync moves a file over another and a folder with its content": (
    at
  ) => {
    put(at("new"), "new");
    put(at("old"), "old");
    fs.renameSync(at("new"), at("old"));
    assert.equal(text(at("old")), "new");

    fs.mkdirSync(at("Dir", "Sub"), { recursive: true });
    put(at("Dir", "Sub", "f"), "deep");
    fs.renameSync(at("Dir"), at("Moved"));
    assert.deepEqual(names(at()), ["Moved", "old"]);
    assert.equal(text(at("Moved", "Sub", "f")), "deep");
    assert.equal(fs.realpathSync(at("Moved", "Sub")), at("Moved", "Sub"));

    fs.mkdirSync(at("Dir"));
    assert.deepEqual(names(at("Dir")), []);
    assert.throws(() => {
      fs.renameSync(at("Dir"), at("Moved"));
    });
    assert.throws(() => {
      fs.renameSync(at("old"), at("Moved"));
    });
    assert.equal(text(at("Moved", "Sub", "f")), "deep");

    fs.renameSync(at("old"), at("OLD"));
    assert.deepEqual(names(at()), ["Dir", "Moved", "OLD"]);
  },
  "a removal takes only what its call covers": (at) => {
    fs.mkdirSync(at("dir", "sub"), { recursive: true });
    put(at("dir", "f"));
    put(at("dir-2"));
    assert.throws(
      () => {
        fs.rmdirSync(at("dir"));
      },
      { code: "ENOTEMPTY" }
    );
    assert.throws(
      () => {
        fs.rmSync(at("dir"), { force: true });
      },
      { code: "ERR_FS_EISDIR" }
    );
    assert.throws(() => {
      fs.unlinkSync(at("dir"));
    });
    assert.throws(() => {
      fs.rmdirSync(at("dir-2"));
    });
    fs.rmdirSync(at("dir", "sub"));
    assert.deepEqual(names(at("dir")), ["f"]);
    fs.rmSync(at("dir"), { recursive: true });
    fs.unlinkSync(at("dir-2"));
    assert.deepEqual(names(at()), []);
  },
  "readdirSync lists names, entries and, when recursive, the paths below": (
    at
  ) => {
    fs.mkdirSync(at("Dir", "Sub"), { recursive: true });
    put(at("Dir", "Sub", "F"));
    put(at("a"));
    assert.deepEqual(names(at()), ["Dir", "a"]);
    assert.throws(() => fs.readdirSync(at("a")), { code: "ENOTDIR" });
    assert.deepEqual(
      fs.readdirSync(at(), { recursive: true }).map(String).toSorted(),
      ["Dir", path.join("Dir", "Sub"), path.join("Dir", "Sub", "F"), "a"]
    );

    const entries = (recursive: boolean) =>
      fs
        .readdirSync(at(), { recursive, withFileTypes: true })
        .map(
          (entry) =>
            `${path.relative(at(), path.join(entry.parentPath, entry.name)).replaceAll("\\", "/")} ${entry.isDirectory() ? "folder" : "file"}`
        )
        .toSorted();

    assert.deepEqual(entries(false), ["Dir folder", "a file"]);
    assert.deepEqual(entries(true), [
      "Dir folder",
      "Dir/Sub folder",
      "Dir/Sub/F file",
      "a file",
    ]);
  },
  "a descriptor reads on from its offset and writes at the end": (at) => {
    const file = at("log");
    const created = fs.openSync(file, "wx");

    fs.writeSync(created, "one ");
    fs.writeSync(created, "two");
    fs.fsyncSync(created);
    fs.closeSync(created);
    assert.throws(() => fs.openSync(file, "wx"), { code: "EEXIST" });

    const added = fs.openSync(file, "a");

    fs.writeSync(added, "!");
    fs.closeSync(added);
    assert.equal(text(file), "one two!");

    const opened = fs.openSync(file, "r");
    const buffer = Buffer.alloc(4);

    const readAt = (position: number | null) =>
      buffer.toString(
        "utf-8",
        0,
        fs.readSync(opened, buffer, 0, buffer.length, position)
      );

    assert.deepEqual(
      [readAt(null), readAt(1), readAt(null), readAt(null)],
      ["one ", "ne t", "two!", ""]
    );
    fs.closeSync(opened);
  },
} satisfies Record<string, (at: At) => void>;

// SECTION: the two file systems
const temp = fs.realpathSync.native(os.tmpdir());
const root = path.join(temp, "memory-fs-table");
const restore = memoryFs(root);

after(restore);

for (const [system, base] of [
  ["a real folder", fs.mkdtempSync(path.join(temp, "memory-fs-"))],
  ["memory", root],
] as const) {
  describe(`file system calls in ${system}`, () => {
    for (const [index, [name, check]] of Object.entries(scenarios).entries()) {
      it(name, () => {
        const dir = path.join(base, String(index));

        fs.mkdirSync(dir);
        check((...parts) => path.join(dir, ...parts));
      });
    }
  });
}

it("a call that memory-fs does not model throws instead of reaching the disk", () => {
  const file = path.join(root, "a");
  const outside = path.join(temp, "memory-fs-outside");

  put(file);

  const calls = {
    chmod: () => {
      fs.chmodSync(file, 0o600);
    },
    "copy out": () => {
      fs.copyFileSync(file, outside);
    },
    "link target": () => {
      fs.symlinkSync(file, outside);
    },
    "rename out": () => {
      fs.renameSync(file, outside);
    },
    truncate: () => {
      fs.truncateSync(file);
    },
    url: () => fs.readFileSync(pathToFileURL(file)),
    "write flag": () => {
      fs.writeFileSync(file, "", { flag: "r+" });
    },
  };

  for (const [name, call] of Object.entries(calls)) {
    assert.throws(call, /Unmodelled memory fs call/u, name);
  }

  assert.equal(fs.existsSync(outside), false);
});

it("memory-fs and session databases keep the host path case rule while a test fakes the platform", () => {
  const session = path.join(root, "Session");
  const databases = memorySessionDbFactory();

  fs.mkdirSync(session);
  databases.factory.open(session, "create");

  const restoreOs = pretendOs(process.platform === "win32" ? "linux" : "win32");

  try {
    put(path.join(session, "State.json"), "{}");
    assert.deepEqual(names(session), ["State.json"]);
    assert.equal(databases.factory.exists(session), true);
  } finally {
    restoreOs();
    databases.dispose();
  }
});
