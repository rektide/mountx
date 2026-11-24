/**
 * The OPFS namespace shared by the staged-stream driver and the access worker.
 * The operation gate orders namespace decisions across cooperating contexts.
 * Pins use origin-relative names so overlapping subtrees agree on what is open.
 * A pin lives in the context that owns the open and the browser drops it when
 * that context dies. Byte I/O and native file ownership are backend decisions.
 */
import { type ErrnoCode, fsError, isFsError } from "../errors.ts";
import { basename, dirname, normalizePath, splitPath } from "../path.ts";
import {
  type DirentLike,
  type FsCapabilities,
  S_IFDIR,
  S_IFREG,
  type StatsLike,
} from "../types.ts";
import { parseStringFlags, type OpenFlags } from "./handle-common.ts";

export type Entry = FileSystemDirectoryHandle | FileSystemFileHandle;
type Kind = Entry["kind"];
export type EntryStat = { kind: Kind; size: number; mtimeMs: number };
export type EntryName = { kind: Kind; name: string; parentPath: string };
export type Unpin = () => Promise<void>;
export type Run = <T>(
  syscall: string,
  path: string,
  fn: (path: string) => T | Promise<T>,
) => Promise<T>;

const GATE = "mountx:opfs:operation";
export const opfsCapabilities = {
  durableWrites: true,
  handles: false,
  atomicRename: false,
  permissions: false,
  times: false,
  hardlinks: false,
  symlinks: false,
  statfs: false,
  truncate: true,
} satisfies Partial<FsCapabilities>;

/** DOMException.code is a legacy DOM number, not an errno. Match names across realms. */
function nameOf(error: unknown): unknown {
  return typeof error === "object" && error !== null && "name" in error ? error.name : undefined;
}

export async function browserCall<T>(
  syscall: string,
  path: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (cause) {
    if (isFsError(cause) || cause instanceof RangeError) throw cause;
    let code: ErrnoCode;
    switch (nameOf(cause)) {
      case "NotFoundError":
        code = "ENOENT";
        break;
      case "TypeMismatchError":
        code = "ENOTDIR";
        break; // directory traversal; leaf checks below
      case "NotAllowedError":
      case "SecurityError":
        code = "EACCES";
        break;
      case "QuotaExceededError":
        code = "EDQUOT";
        break;
      case "NoModificationAllowedError":
        code = "EBUSY";
        break;
      case "InvalidModificationError":
        code = syscall === "rmdir" ? "ENOTEMPTY" : "EINVAL";
        break;
      case "TypeError":
        code = "EINVAL";
        break; // e.g. an invalid entry name
      case "NotSupportedError":
        code = "ENOTSUP";
        break;
      default:
        code = "EIO";
    }
    throw fsError(code, { syscall, path, cause });
  }
}

function predicates(kind: Kind) {
  return {
    isDirectory: () => kind === "directory",
    isFile: () => kind === "file",
    isSymbolicLink: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  };
}

export async function entryStat(entry: Entry): Promise<EntryStat> {
  const file = entry.kind === "file" ? await entry.getFile() : undefined;
  return { kind: entry.kind, size: file?.size ?? 0, mtimeMs: file?.lastModified ?? 0 };
}

/** ino 0 is mountx's “no inode identity supplied”; synthetic modes aren't permissions. */
export function statsFrom({ kind, size, mtimeMs }: EntryStat): StatsLike {
  return {
    ...predicates(kind),
    mode: kind === "file" ? S_IFREG | 0o600 : S_IFDIR | 0o700,
    dev: 0,
    ino: 0,
    rdev: 0,
    nlink: 1,
    uid: 0,
    gid: 0,
    size,
    blksize: 4096,
    blocks: Math.ceil(size / 512),
    mtimeMs,
    ctimeMs: 0,
    atimeMs: 0,
    birthtimeMs: 0,
  };
}

export function direntFrom({ kind, name, parentPath }: EntryName): DirentLike {
  return { name, parentPath, ...predicates(kind) };
}

export function checkLength(length: number, syscall: string, path: string): void {
  if (!Number.isSafeInteger(length) || length < 0) throw fsError("EINVAL", { syscall, path });
}

/** Wait until the shared pin is held, then return an awaitable release. */
function pin(locks: LockManager, key: string): Promise<Unpin> {
  return new Promise((resolve, reject) => {
    let release!: () => void;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const finished = locks.request(key, { mode: "shared" }, () => {
      resolve(async () => {
        release();
        await finished;
      });
      return held;
    });
    finished.catch(reject);
  });
}

/** Acquire and check the root in the context that will own it. No startup file I/O. */
export async function opfsNamespace(
  subtree: FileSystemDirectoryHandle | undefined,
  method: "createWritable" | "createSyncAccessHandle",
) {
  const access = method === "createSyncAccessHandle";
  const syscall = access ? "createOpfsAccess" : "createOpfs";
  const { root, prefix, locks } = await browserCall(syscall, "/", async () => {
    const nav = globalThis.navigator;
    const methods: Partial<Record<typeof method, unknown>> | undefined =
      globalThis.FileSystemFileHandle?.prototype;
    if (
      !nav?.storage?.getDirectory ||
      !nav.locks?.request ||
      typeof methods?.[method] !== "function"
    ) {
      throw fsError("ENOTSUP", {
        syscall,
        message: `OPFS requires getDirectory(), ${method}()${access ? " in a dedicated worker" : ""} and Web Locks in a secure context (HTTPS or localhost)`,
      });
    }
    const origin = await nav.storage.getDirectory();
    const parts =
      subtree === undefined
        ? []
        : subtree?.kind === "directory"
          ? await origin.resolve(subtree)
          : null;
    if (!parts)
      throw fsError("EINVAL", { syscall, message: "root must be a directory in the default OPFS" });
    return {
      root: subtree ?? origin,
      prefix: parts.length ? `/${parts.join("/")}` : "",
      locks: nav.locks,
    };
  });

  const key = (p: string) => `mountx:opfs:open:${prefix}${p === "/" ? "" : p}`;
  const run: Run = (syscall, path, fn) => {
    const p = normalizePath(path);
    return browserCall(syscall, p, async () => {
      // Web IDL would silently turn a lone surrogate into U+FFFD, aliasing two lock keys.
      if (/[\0\uD800-\uDFFF]/u.test(p)) throw fsError("EINVAL", { syscall, path: p });
      return locks.request(GATE, () => fn(p));
    });
  };

  async function directory(path: string): Promise<FileSystemDirectoryHandle> {
    let dir = root;
    for (const name of splitPath(path)) dir = await dir.getDirectoryHandle(name);
    return dir;
  }

  async function child(dir: FileSystemDirectoryHandle, name: string): Promise<Entry> {
    try {
      return await dir.getFileHandle(name);
    } catch (error) {
      if (nameOf(error) !== "TypeMismatchError") throw error;
      return dir.getDirectoryHandle(name);
    }
  }

  async function lookup(path: string): Promise<Entry> {
    return path === "/" ? root : child(await directory(dirname(path)), basename(path));
  }

  function remove(path: string, dir: boolean) {
    const syscall = dir ? "rmdir" : "unlink";
    return run(syscall, path, async (p) => {
      if (p === "/") throw fsError(dir ? "EBUSY" : "EISDIR", { syscall, path: p });
      const parent = await directory(dirname(p));
      const name = basename(p);
      const entry = await child(parent, name);
      if ((entry.kind === "directory") !== dir)
        throw fsError(dir ? "ENOTDIR" : "EISDIR", { syscall, path: p });
      await locks.request(key(p), { ifAvailable: true }, async (lock) => {
        if (!lock) throw fsError("EBUSY", { syscall, path: p });
        await parent.removeEntry(name); // never recursive
      });
    });
  }

  return {
    run,
    stat: (op: "stat" | "lstat", path: string) =>
      run(op, path, async (p) => entryStat(await lookup(p))),
    readdir: (path: string) =>
      run("scandir", path, async (p) => {
        const entries: EntryName[] = [];
        for await (const { name, kind } of (await directory(p)).values())
          entries.push({ name, kind, parentPath: p });
        return entries;
      }),
    open<T>(
      path: string,
      flags: string | number = "r",
      finish: (
        entry: Entry,
        path: string,
        flags: OpenFlags,
        created: boolean,
        hold: () => Promise<Unpin>,
      ) => Promise<T>,
    ) {
      return run("open", path, async (p) => {
        if (typeof flags === "number") throw fsError("ENOTSUP", { syscall: "open", path: p });
        const parsed = parseStringFlags(flags, p);
        let entry: Entry = root;
        let created = false;
        if (p !== "/") {
          const parent = await directory(dirname(p));
          const name = basename(p);
          try {
            entry = await child(parent, name);
          } catch (error) {
            if (!parsed.create || nameOf(error) !== "NotFoundError") throw error;
            entry = await parent.getFileHandle(name, { create: true });
            created = true;
          }
        }
        if (parsed.exclusive && !created) throw fsError("EEXIST", { syscall: "open", path: p });
        if (entry.kind === "directory" && parsed.write)
          throw fsError("EISDIR", { syscall: "open", path: p });
        return finish(entry, p, parsed, created, () => pin(locks, key(p)));
      });
    },
    mkdir: (path: string, options?: { recursive?: boolean }) =>
      run("mkdir", path, async (p) => {
        const recursive = options?.recursive === true;
        if (p === "/" && !recursive) throw fsError("EEXIST", { syscall: "mkdir", path: p });
        let dir = root;
        let first: string | undefined;
        const parts = splitPath(p);
        for (const [i, name] of parts.entries()) {
          const last = i === parts.length - 1;
          try {
            dir = await dir.getDirectoryHandle(name);
          } catch (error) {
            if (last && nameOf(error) === "TypeMismatchError")
              throw fsError("EEXIST", { syscall: "mkdir", path: p, cause: error });
            if ((!recursive && !last) || nameOf(error) !== "NotFoundError") throw error;
            dir = await dir.getDirectoryHandle(name, { create: true });
            first ??= `/${parts.slice(0, i + 1).join("/")}`;
            continue;
          }
          if (last && !recursive) throw fsError("EEXIST", { syscall: "mkdir", path: p });
        }
        return recursive ? first : undefined;
      }),
    truncate(
      path: string,
      length: number,
      resize: (file: FileSystemFileHandle, length: number, path: string) => Promise<void>,
    ) {
      return run("truncate", path, async (p) => {
        const entry = await lookup(p);
        if (entry.kind !== "file") throw fsError("EISDIR", { syscall: "truncate", path: p });
        checkLength(length, "truncate", p);
        await resize(entry, length, p);
      });
    },
    unlink: (path: string) => remove(path, false),
    rmdir: (path: string) => remove(path, true),
  };
}
