// An in-memory overlay of the synchronous `node:fs` calls the toolkit makes: paths inside one root live in a Map, all others reach the disk. `tests/tooling/memory-fs.test.ts` runs one table on it and on a real folder.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

type SyncMethod = Extract<keyof typeof fs, `${string}Sync`>;

type WriteOptions = Parameters<typeof fs.writeFileSync>[2];

interface Entry {
  kind: "file" | "directory";
  /** The base name as it was created. */
  name: string;
  bytes: Buffer;
  mode: number;
  mtimeMs: number;
  ctimeMs: number;
}

const fail = (code: string, file: unknown): never => {
  throw Object.assign(new Error(`${code}: ${String(file)}`), { code });
};

const unmodelled = (call: string): never => {
  throw new Error(`Unmodelled memory fs call: ${call}`);
};

const isSync = (name: string): name is SyncMethod =>
  name.endsWith("Sync") && name in fs;

const isCall = (value: unknown): value is (...args: unknown[]) => unknown =>
  typeof value === "function";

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

  const inside = (file: fs.PathOrFileDescriptor): file is string => {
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

  // Not the host clock: each change is 1 ms after the last, so no result depends on speed.
  let time = Date.UTC(2026, 0);

  const now = () => {
    time += 1;

    return time;
  };

  const entries = new Map<string, Entry>();
  const entry = (file: string) => entries.get(key(file));

  const touchFolder = (target: string) => {
    const folder = entries.get(path.dirname(target));

    if (folder !== undefined) {
      folder.mtimeMs = now();
      folder.ctimeMs = folder.mtimeMs;
    }
  };

  const add = (file: string, kind: Entry["kind"], bytes = Buffer.alloc(0)) => {
    const created = now();

    entries.set(key(file), {
      kind,
      name: path.basename(path.resolve(file)),
      bytes,
      mode: kind === "directory" ? 0o700 : 0o600,
      mtimeMs: created,
      ctimeMs: created,
    });
    touchFolder(key(file));
  };

  /** Every entry under `target`, at any depth. */
  const below = (target: string) =>
    entries.get(target)?.kind === "directory"
      ? [...entries].filter(([one]) => one.startsWith(`${target}${path.sep}`))
      : [];

  const drop = (target: string) => {
    for (const [one] of below(target)) {
      entries.delete(one);
    }

    entries.delete(target);
    touchFolder(target);
  };

  add(root, "directory");

  const createdPath = (target: string): string =>
    target === base
      ? path.resolve(root)
      : path.join(
          createdPath(path.dirname(target)),
          entries.get(target)?.name ?? path.basename(target)
        );

  const children = (dir: string) =>
    [...entries.keys()].filter((child) => path.dirname(child) === dir);

  const requireFolder = (file: string) => {
    const parent = path.dirname(path.resolve(file));

    if (!inside(parent)) {
      return;
    }

    const found = entry(parent) ?? fail("ENOENT", file);

    if (found.kind !== "directory") {
      fail("ENOTDIR", file);
    }
  };

  /** The first folder that a recursive call made. */
  const mkdir = (dir: string, recursive: boolean): string | undefined => {
    const current = entry(dir);

    if (current) {
      if (current.kind !== "directory" || !recursive) {
        fail("EEXIST", dir);
      }

      return undefined;
    }

    const parent = path.dirname(dir);
    const above = recursive && inside(parent) ? mkdir(parent, true) : undefined;

    requireFolder(dir);
    add(dir, "directory");

    return recursive ? (above ?? dir) : undefined;
  };

  const read = (file: string) => {
    const found = entry(file) ?? fail("ENOENT", file);

    if (found.kind === "directory") {
      fail("EISDIR", file);
    }

    return found.bytes;
  };

  const store = (file: string, bytes: Buffer, exclusive = false) => {
    requireFolder(file);

    const current = entry(file);

    if (current && exclusive) {
      fail("EEXIST", file);
    }

    if (current?.kind === "directory") {
      fail("EISDIR", file);
    }

    if (current === undefined) {
      add(file, "file", Buffer.from(bytes));
    } else {
      current.bytes = Buffer.from(bytes);
      current.mtimeMs = now();
      current.ctimeMs = current.mtimeMs;
    }
  };

  const append = (file: string, bytes: Buffer) => {
    store(file, entry(file) ? Buffer.concat([read(file), bytes]) : bytes);
  };

  const descriptors = new Map<number, { file: string; offset: number }>();
  let next = -1;
  const restores: (() => void)[] = [];
  const modelled = new Set<string>();

  const install = (name: SyncMethod, replacement: unknown) => {
    const original = Object.getOwnPropertyDescriptor(fs, name);

    Object.defineProperty(fs, name, { ...original, value: replacement });
    restores.push(() => {
      Object.defineProperty(fs, name, { ...original });
    });
  };

  const replace = <Name extends SyncMethod, Result>(
    name: Name,
    handler: (
      original: (typeof fs)[Name],
      ...args: Parameters<(typeof fs)[Name]>
    ) => Result
  ) => {
    const original = fs[name];

    // Avoid node:test call-history capture for each logical filesystem operation.
    const replacement = (...args: Parameters<(typeof fs)[Name]>) => {
      const [file]: unknown[] = args;

      if (
        (file instanceof URL && inside(fileURLToPath(file))) ||
        (Buffer.isBuffer(file) && inside(file.toString()))
      ) {
        unmodelled(`${name} on a path that is not a string`);
      }

      return handler(original, ...args);
    };

    modelled.add(name);
    install(name, replacement);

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

    const encoding = typeof options === "string" ? options : options?.encoding;
    const bytes = encode(data, encoding);

    const flag =
      (typeof options === "object" ? options?.flag : undefined) ?? "w";

    if (flag === "a") {
      append(file, bytes);
    } else if (flag === "w" || flag === "wx") {
      store(file, bytes, flag === "wx");
    } else {
      unmodelled(`writeFileSync with flag ${flag}`);
    }
  });
  replace("appendFileSync", (real, file, data, options) => {
    if (!inside(file)) {
      real(file, data, options);

      return;
    }

    append(
      file,
      encode(data, typeof options === "string" ? options : options?.encoding)
    );
  });
  replace("copyFileSync", (real, source, target, mode = 0) => {
    if (!inside(source) && !inside(target)) {
      real(source, target, mode);

      return;
    }

    if (!inside(target) || mode !== 0) {
      unmodelled("copyFileSync out of the root or with a mode");
    }

    store(
      String(target),
      inside(source) ? read(source) : fs.readFileSync(source)
    );
  });
  replace("mkdirSync", (real, file, options) =>
    inside(file)
      ? mkdir(
          path.resolve(file),
          typeof options === "object" && options?.recursive === true
        )
      : real(file, options)
  );
  replace("existsSync", (real, file) =>
    inside(file) ? entries.has(key(file)) : real(file)
  );

  const stat = (file: string, options?: fs.StatSyncOptions) => {
    if (options?.bigint === true) {
      unmodelled("statSync with bigint");
    }

    const stored = entry(file);

    // NOTE: Node's `throwIfNoEntry: false` returns undefined for a missing path instead of throwing.
    if (stored === undefined && options?.throwIfNoEntry === false) {
      return stored;
    }

    const { kind, bytes, mode, mtimeMs, ctimeMs } =
      stored ?? fail("ENOENT", file);

    return {
      size: bytes.length,
      mode,
      mtimeMs,
      ctimeMs,
      isFile: () => kind === "file",
      isDirectory: () => kind === "directory",
      isSymbolicLink: (): boolean => false,
    };
  };

  replace("statSync", (real, file, options) =>
    inside(file) ? stat(file, options) : real(file, options)
  );
  replace("lstatSync", (real, file, options) =>
    inside(file) ? stat(file, options) : real(file, options)
  );
  replace("utimesSync", (real, file, atime, mtime) => {
    if (!inside(file)) {
      real(file, atime, mtime);

      return;
    }

    const found = entry(file) ?? fail("ENOENT", file);

    found.mtimeMs =
      mtime instanceof Date ? mtime.getTime() : Number(mtime) * 1000;
    found.ctimeMs = now();
  });
  // The root holds no links, because `symlinkSync` is not modelled.
  replace("readlinkSync", (real, file, options) =>
    inside(file)
      ? fail(entry(file) ? "EINVAL" : "ENOENT", file)
      : real(file, options)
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

    const settings = typeof options === "string" ? null : options;
    const encoding = typeof options === "string" ? options : options?.encoding;

    const list = (dir: string, prefix: string): unknown[] =>
      children(dir)
        .toSorted()
        .flatMap((child) => {
          const { kind, name } = entries.get(child) ?? fail("ENOENT", child);
          const relative = path.join(prefix, name);
          const shown = settings?.withFileTypes === true ? name : relative;
          const encoded = encoding === "buffer" ? Buffer.from(shown) : shown;

          const own =
            settings?.withFileTypes === true
              ? {
                  name: encoded,
                  parentPath: prefix === "" ? file : path.join(file, prefix),
                  isFile: () => kind === "file",
                  isDirectory: () => kind === "directory",
                  isSymbolicLink: () => false,
                  isBlockDevice: () => false,
                  isCharacterDevice: () => false,
                  isFIFO: () => false,
                  isSocket: () => false,
                }
              : encoded;

          return settings?.recursive === true && kind === "directory"
            ? [own, ...list(child, relative)]
            : [own];
        });

    return list(key(file), "");
  });
  replace("renameSync", (real, source, target) => {
    if (!inside(source) && !inside(target)) {
      real(source, target);

      return;
    }

    if (!inside(source) || !inside(target)) {
      unmodelled("renameSync across the root");

      return;
    }

    const moved = entry(source) ?? fail("ENOENT", source);
    const from = key(source);
    const to = key(target);
    const held = from === to ? undefined : entry(target);

    requireFolder(target);

    // Windows refuses each folder that is in the way; POSIX replaces an empty one.
    if (held && (held.kind === "directory" || moved.kind === "directory")) {
      fail("EPERM", target);
    }

    const inner = below(from);

    drop(from);
    entries.set(to, { ...moved, name: path.basename(path.resolve(target)) });
    touchFolder(to);

    for (const [one, content] of inner) {
      entries.set(`${to}${one.slice(from.length)}`, content);
    }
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

    drop(key(file));
  });
  replace("rmdirSync", (real, file) => {
    if (!inside(file)) {
      real(file);

      return;
    }

    const found = entry(file) ?? fail("ENOENT", file);

    if (found.kind !== "directory") {
      fail("ENOTDIR", file);
    }

    if (children(key(file)).length > 0) {
      fail("ENOTEMPTY", file);
    }

    drop(key(file));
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

    if (found.kind === "directory" && options?.recursive !== true) {
      fail("ERR_FS_EISDIR", file);
    }

    drop(key(file));
  });
  replace("openSync", (real, file, flags, mode) => {
    if (!inside(file)) {
      return real(file, flags, mode);
    }

    if (flags !== "a" && flags !== "wx" && flags !== "r") {
      unmodelled(`openSync with flags ${String(flags)}`);
    }

    if (flags === "r") {
      read(file);
    } else if (flags === "wx" || !entries.has(key(file))) {
      store(file, Buffer.alloc(0), flags === "wx");
    }

    const fd = next;
    next -= 1;
    descriptors.set(fd, { file, offset: 0 });

    return fd;
  });
  // Serves the positional form `readSync(fd, buffer, offset, length, position)`; a null position reads on from the descriptor offset.
  replace("readSync", (real, fd, buffer, ...rest: unknown[]) => {
    const opened = descriptors.get(fd);
    const [offset, length, position] = rest;

    if (opened === undefined) {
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
      return unmodelled("readSync without offset and length");
    }

    const start = typeof position === "number" ? position : opened.offset;
    const bytes = read(opened.file).subarray(start, start + length);

    new Uint8Array(buffer.buffer, buffer.byteOffset + offset).set(bytes);

    if (typeof position !== "number") {
      opened.offset = start + bytes.length;
    }

    return bytes.length;
  });
  replace("writeSync", (real, fd, data, ...rest) => {
    const opened = descriptors.get(fd);

    if (opened === undefined) {
      return real(fd, data, ...rest);
    }

    if (rest.length > 0) {
      unmodelled("writeSync with a position");
    }

    const value = Buffer.from(data);
    append(opened.file, value);

    return value.length;
  });
  replace("fsyncSync", (real, fd) => {
    if (!descriptors.has(fd)) {
      real(fd);
    }
  });
  replace("closeSync", (real, fd) => {
    if (!descriptors.delete(fd)) {
      real(fd);
    }
  });

  for (const name of Object.keys(fs).filter(isSync)) {
    const real: unknown = fs[name];

    if (!modelled.has(name) && isCall(real)) {
      install(name, (...args: unknown[]) =>
        args.some(
          (arg) =>
            (typeof arg === "string" && inside(arg)) ||
            (typeof arg === "number" && descriptors.has(arg))
        )
          ? unmodelled(name)
          : real(...args)
      );
    }
  }

  return () => {
    for (const restore of restores.toReversed()) {
      restore();
    }
  };
};
