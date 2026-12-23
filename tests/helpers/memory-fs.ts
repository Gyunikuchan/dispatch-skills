// An in-memory overlay of the synchronous `node:fs` calls the toolkit makes: paths inside one root live in a Map, all others reach the disk.
import fs from "node:fs";
import path from "node:path";

type SyncMethod = Extract<keyof typeof fs, `${string}Sync`>;

type WriteOptions = Parameters<typeof fs.writeFileSync>[2];

interface Entry {
  kind: "file" | "directory";
  bytes: Buffer;
  mode: number;
}

const fail = (code: string, file: unknown): never => {
  throw Object.assign(new Error(`${code}: ${String(file)}`), { code });
};

const isUtf8 = (encoding: string | null | undefined) =>
  encoding !== null && encoding !== undefined && /^utf-?8$/u.test(encoding);

const encode = (
  data: string | NodeJS.ArrayBufferView,
  encoding?: BufferEncoding | null
) =>
  typeof data === "string"
    ? Buffer.from(data, encoding ?? "utf-8")
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);

/** Routes every synchronous `node:fs` call on a path inside `root` to memory until the returned restore runs. Windows keys are lowercased, as on a case-insensitive FS; listings and real paths read back the created case. */
export const memoryFs = (root: string) => {
  const keys = new Map<string, string>();
  // Read once: a test that fakes `process.platform` later must still find the paths it stored.
  const foldCase = process.platform === "win32";

  const key = (file: string) => {
    let resolved = keys.get(file);

    if (resolved === undefined) {
      resolved = foldCase
        ? path.resolve(file).toLowerCase()
        : path.resolve(file);
      keys.set(file, resolved);
    }

    return resolved;
  };

  const base = key(root);

  const inside = (
    file: fs.PathOrFileDescriptor | undefined
  ): file is string => {
    if (typeof file !== "string") {
      return false;
    }

    const relative = path.relative(base, key(file));

    return (
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };

  const entries = new Map<string, Entry>([
    [base, { kind: "directory", bytes: Buffer.alloc(0), mode: 0o700 }],
  ]);

  const entry = (file: string) => entries.get(key(file));

  // The case each entry was created with, so listings read names back as a case-preserving FS does.
  const names = new Map<string, string>();

  const remember = (file: string) => {
    for (
      let current = path.resolve(file);
      inside(current) && key(current) !== base && !entries.has(key(current));
      current = path.dirname(current)
    ) {
      names.set(key(current), path.basename(current));
    }
  };

  const createdPath = (target: string): string =>
    target === base
      ? path.resolve(root)
      : path.join(
          createdPath(path.dirname(target)),
          names.get(target) ?? path.basename(target)
        );

  const children = (dir: string) =>
    [...entries.keys()].filter((child) => path.dirname(child) === dir);

  const mkdir = (dir: string, recursive: boolean) => {
    const current = entries.get(dir);

    if (current) {
      if (current.kind !== "directory" || !recursive) {
        fail("EEXIST", dir);
      }

      return;
    }

    const parent = path.dirname(dir);

    if (inside(parent) && !entries.has(parent)) {
      if (!recursive) {
        fail("ENOENT", parent);
      }

      mkdir(parent, true);
    }

    if (inside(parent) && entries.get(parent)?.kind !== "directory") {
      fail("ENOTDIR", parent);
    }

    entries.set(dir, {
      kind: "directory",
      bytes: Buffer.alloc(0),
      mode: 0o700,
    });
  };

  const read = (file: string) => {
    const found = entry(file) ?? fail("ENOENT", file);

    if (found.kind === "directory") {
      fail("EISDIR", file);
    }

    return found.bytes;
  };

  const store = (file: string, bytes: Buffer, exclusive = false) => {
    remember(file);
    const target = key(file);
    mkdir(path.dirname(target), true);
    const current = entries.get(target);

    if (current && exclusive) {
      fail("EEXIST", file);
    }

    if (current?.kind === "directory") {
      fail("EISDIR", file);
    }

    entries.set(target, {
      kind: "file",
      bytes: Buffer.from(bytes),
      mode: current?.mode ?? 0o600,
    });
  };

  const descriptors = new Map<number, string>();
  const offsets = new Map<number, number>();
  let next = -1;
  const restores: (() => void)[] = [];

  const replace = <Name extends SyncMethod, Result>(
    name: Name,
    handler: (
      original: (typeof fs)[Name],
      ...args: Parameters<(typeof fs)[Name]>
    ) => Result
  ) => {
    const original = fs[name];

    // Avoid node:test call-history capture for each logical filesystem operation.
    const replacement = (...args: Parameters<(typeof fs)[Name]>) =>
      handler(original, ...args);

    Object.defineProperty(fs, name, {
      ...Object.getOwnPropertyDescriptor(fs, name),
      value: replacement,
    });
    restores.push(() =>
      // eslint-disable-next-line typescript/strict-void-return -- mock callback intentionally returns void through a wrapper.
      Object.defineProperty(fs, name, {
        ...Object.getOwnPropertyDescriptor(fs, name),
        value: original,
      })
    );

    return replacement;
  };

  replace("readFileSync", (real, file, options) => {
    if (!inside(file)) {
      return real(file, options);
    }

    const encoding = typeof options === "string" ? options : options?.encoding;
    const bytes = read(file);

    // eslint-disable-next-line eslint/no-nested-ternary -- compact fixture expectation table.
    return isUtf8(encoding)
      ? bytes.toString("utf-8")
      : encoding
        ? bytes.toString(encoding)
        : Buffer.from(bytes);
  });
  replace("writeFileSync", (real, file, data, options?: WriteOptions) => {
    if (!inside(file)) {
      real(file, data, options);

      return;
    }

    const flags = typeof options === "object" ? options?.flag : undefined;
    const encoding = typeof options === "string" ? options : options?.encoding;

    store(
      file,
      encode(data, encoding),
      typeof flags === "string" && flags.includes("x")
    );
  });
  replace("appendFileSync", (real, file, data) => {
    if (!inside(file)) {
      real(file, data);

      return;
    }

    store(
      file,
      Buffer.concat([entry(file) ? read(file) : Buffer.alloc(0), encode(data)])
    );
  });
  replace("copyFileSync", (real, source, target) => {
    if (!inside(target)) {
      real(source, target);

      return;
    }

    store(target, inside(source) ? read(source) : fs.readFileSync(source));
  });
  replace("mkdirSync", (real, file, options) => {
    if (!inside(file)) {
      return real(file, options);
    }

    remember(file);

    // eslint-disable-next-line typescript/no-confusing-void-expression -- mkdirSync returns undefined for a created path, as mkdir does.
    const created = mkdir(
      key(file),
      typeof options === "object" && options?.recursive === true
    );

    return created;
  });
  replace("existsSync", (real, file) =>
    inside(file) ? entries.has(key(file)) : real(file)
  );
  replace("statSync", (real, file, options) => {
    if (!inside(file)) {
      return real(file, options);
    }

    const stored = entry(file);

    // NOTE: Node's `throwIfNoEntry: false` returns undefined for a missing path instead of throwing.
    if (stored === undefined && options?.throwIfNoEntry === false) {
      return stored;
    }

    const found = stored ?? fail("ENOENT", file);

    return {
      size: found.bytes.length,
      mode: found.mode,
      isFile: () => found.kind === "file",
      isDirectory: () => found.kind === "directory",
      isSymbolicLink: (): boolean => false,
    };
  });
  replace("lstatSync", (real, file, ...args) =>
    inside(file) ? fs.statSync(file, ...args) : real(file, ...args)
  );

  const resolve = (real: (file: fs.PathLike) => string, file: fs.PathLike) =>
    // eslint-disable-next-line eslint/no-nested-ternary -- compact fixture expectation table.
    inside(file)
      ? entries.has(key(file))
        ? createdPath(key(file))
        : fail("ENOENT", file)
      : real(file);

  const { native } = fs.realpathSync;
  const realpath = replace("realpathSync", resolve);
  Object.assign(realpath, {
    native: (file: fs.PathLike) => resolve(native, file),
  });
  replace("readdirSync", (real, file, options) => {
    if (!inside(file)) {
      return real(file, options);
    }

    const found = entry(file) ?? fail("ENOENT", file);

    if (found.kind !== "directory") {
      fail("ENOTDIR", file);
    }

    const encoding = typeof options === "string" ? options : options?.encoding;

    return children(key(file))
      .toSorted()
      .map((child) => {
        const name = names.get(child) ?? path.basename(child);
        const encoded = encoding === "buffer" ? Buffer.from(name) : name;

        if (typeof options !== "object" || !options?.withFileTypes) {
          return encoded;
        }

        const kind = entries.get(child)?.kind;

        return {
          name: encoded,
          parentPath: file,
          path: file,
          isFile: () => kind === "file",
          isDirectory: () => kind === "directory",
          isSymbolicLink: () => false,
          isBlockDevice: () => false,
          isCharacterDevice: () => false,
          isFIFO: () => false,
          isSocket: () => false,
        };
      });
  });
  replace("renameSync", (real, source, target) => {
    if (!inside(source) || !inside(target)) {
      real(source, target);

      return;
    }

    store(target, read(source));
    entries.delete(key(source));
  });
  replace("linkSync", (real, source, target) => {
    if (!inside(source) || !inside(target)) {
      real(source, target);

      return;
    }

    store(target, read(source), true);
  });
  replace("unlinkSync", (real, file) => {
    if (!inside(file)) {
      real(file);

      return;
    }

    const found = entry(file) ?? fail("ENOENT", file);

    if (found.kind === "directory") {
      fail("EISDIR", file);
    }

    entries.delete(key(file));
  });
  replace("rmSync", (real, file, options) => {
    if (!inside(file)) {
      real(file, options);

      return;
    }

    const found = entry(file);

    if (!found) {
      if (options?.force !== true) {
        fail("ENOENT", file);
      }

      return;
    }

    if (found.kind === "directory") {
      if (options?.recursive !== true) {
        fail("ERR_FS_EISDIR", file);
      }

      const prefix = `${key(file)}${path.sep}`;

      for (const child of entries.keys()) {
        if (child.startsWith(prefix)) {
          entries.delete(child);
        }
      }
    }

    entries.delete(key(file));
  });
  replace("openSync", (real, file, flags, mode) => {
    if (!inside(file)) {
      return real(file, flags, mode);
    }

    if (flags !== "a" && flags !== "wx" && flags !== "r") {
      throw new Error(`Unscripted virtual open flags ${String(flags)}`);
    }

    if (flags === "r") {
      read(file);
    } else if (flags === "wx" || !entries.has(key(file))) {
      store(file, Buffer.alloc(0), flags === "wx");
    }

    const fd = next;
    next -= 1;
    descriptors.set(fd, key(file));
    offsets.set(fd, 0);

    return fd;
  });
  // Serves the positional form `readSync(fd, buffer, offset, length, position)`; a null position reads on from the descriptor offset.
  replace("readSync", (real, fd, buffer, ...rest: unknown[]) => {
    const file = descriptors.get(fd);
    const [offset, length, position] = rest;

    if (file === undefined) {
      return typeof offset === "number" && typeof length === "number"
        ? real(
            fd,
            buffer,
            offset,
            length,
            typeof position === "number" ? position : null
          )
        : real(fd, buffer);
    }

    if (typeof offset !== "number" || typeof length !== "number") {
      throw new TypeError("Unscripted virtual read form");
    }

    const start =
      typeof position === "number" ? position : (offsets.get(fd) ?? 0);

    const bytes = read(file).subarray(start, start + length);
    new Uint8Array(buffer.buffer, buffer.byteOffset + offset).set(bytes);

    if (typeof position !== "number") {
      offsets.set(fd, start + bytes.length);
    }

    return bytes.length;
  });
  replace("writeSync", (real, fd, data, ...rest) => {
    const file = descriptors.get(fd);

    if (file === undefined) {
      return real(fd, data, ...rest);
    }

    const value = Buffer.from(data);
    store(file, Buffer.concat([read(file), value]));

    return value.length;
  });
  replace("fsyncSync", (real, fd) => {
    if (!descriptors.has(fd)) {
      real(fd);
    }
  });
  replace("closeSync", (real, fd) => {
    offsets.delete(fd);

    if (!descriptors.delete(fd)) {
      real(fd);
    }
  });
  replace("truncateSync", (real, file, length = 0) => {
    if (!inside(file)) {
      real(file, length);

      return;
    }

    const resized = Buffer.alloc(length);
    read(file).copy(resized);
    store(file, resized);
  });

  return () => {
    for (const restore of restores.toReversed()) {
      restore();
    }
  };
};
