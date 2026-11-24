/**
 * Local regular files and directories in the browser's origin-private file system.
 * Entries are ordinary OPFS entries: native readers can open them without mountx.
 * There is no mirror, directory scan at startup, metadata store or mountpoint.
 *
 * `createWritable` publishes its staged file on stream close. Keep that stream
 * for ONE mutation, not for the life of a FileHandleLike: a second open (or the
 * same `r+` handle) must see an acknowledged write. This favors interoperability
 * over throughput: `keepExistingData` can cost a browser-side copy of the file.
 * Reads only materialize the requested slice in JS.
 *
 * One Web Lock serializes operations among cooperating mountx callers in this
 * storage partition. In particular a create-if-absent, append-at-EOF, or
 * snapshot/edit/publish cannot race another tab's corresponding operation.
 * A separate shared lock pins an open *name*: OPFS locators aren't POSIX open
 * file descriptions, so removing it answers EBUSY rather than letting an old
 * writer overwrite a new file of the same name. Raw OPFS callers don't take
 * these advisory locks. Don't mix independent writers to the same tree.
 */
import { type ErrnoCode, fsError, isFsError } from "../errors.ts";
import { createLoopback, type Loopback } from "../harness.ts";
import { basename, dirname, normalizePath, splitPath } from "../path.ts";
import {
  type DirentLike,
  type FileHandleLike,
  type FsDriver,
  S_IFDIR,
  S_IFREG,
  type StatsLike,
} from "../types.ts";
import {
  type OpenFlags,
  parseStringFlags,
  validatePosition,
  validateRange,
} from "./handle-common.ts";

type Entry = FileSystemDirectoryHandle | FileSystemFileHandle;
const GATE = "mountx:opfs:operation";

/** DOMException.code is a legacy DOM number, not an errno. Match names across realms. */
function nameOf(error: unknown): unknown {
  return typeof error === "object" && error !== null && "name" in error ? error.name : undefined;
}

async function browserCall<T>(syscall: string, path: string, fn: () => Promise<T>): Promise<T> {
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

function predicates(kind: Entry["kind"]) {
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

/** ino 0 is mountx's “no inode identity supplied”; synthetic modes aren't permissions. */
async function stats(entry: Entry): Promise<StatsLike> {
  const file = entry.kind === "file" ? await entry.getFile() : undefined;
  const size = file?.size ?? 0;
  return {
    ...predicates(entry.kind),
    mode: file ? S_IFREG | 0o600 : S_IFDIR | 0o700,
    dev: 0,
    ino: 0,
    rdev: 0,
    nlink: 1,
    uid: 0,
    gid: 0,
    size,
    blksize: 4096,
    blocks: Math.ceil(size / 512),
    mtimeMs: file?.lastModified ?? 0,
    ctimeMs: 0,
    atimeMs: 0,
    birthtimeMs: 0,
  };
}

/** Release the pin only at handle.close(). The browser releases it if the context dies. */
function pin(locks: LockManager, key: string): Promise<() => Promise<void>> {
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

/** A failed write must never publish its temporary file. Report the original failure. */
async function commit(
  file: FileSystemFileHandle,
  keepExistingData: boolean,
  edit?: (stream: FileSystemWritableFileStream) => Promise<void>,
): Promise<void> {
  const stream = await file.createWritable({ keepExistingData });
  try {
    await edit?.(stream);
    await stream.close();
  } catch (error) {
    await stream.abort().catch(() => {}); // a failed close may already have aborted it
    throw error;
  }
}

async function resize(file: FileSystemFileHandle, length: number, syscall: string, path: string) {
  if (!Number.isSafeInteger(length) || length < 0) throw fsError("EINVAL", { syscall, path });
  // A new stream starts empty; don't copy the file just to throw it away.
  await commit(file, length !== 0, length === 0 ? undefined : (stream) => stream.truncate(length));
}

type Run = <T>(syscall: string, path: string, fn: (path: string) => Promise<T>) => Promise<T>;

function openHandle(
  entry: Entry,
  path: string,
  flags: OpenFlags,
  run: Run,
  unpin: () => Promise<void>,
): FileHandleLike {
  let position = 0;
  let closed = false;
  function check(syscall: string): void {
    if (closed) throw fsError("EBADF", { syscall, path });
  }
  function accessible(syscall: string, permitted: boolean): FileSystemFileHandle {
    check(syscall);
    if (!permitted) throw fsError("EBADF", { syscall, path });
    if (entry.kind !== "file") throw fsError("EISDIR", { syscall, path });
    return entry;
  }
  return {
    read: (buffer, offset, length, at) =>
      run("read", path, async () => {
        const file = accessible("read", flags.read);
        const { start, count } = validateRange(buffer, offset, length, false);
        const explicit = validatePosition(at);
        const from = explicit ?? position;
        const slice = (await file.getFile()).slice(from, from + count);
        const data = new Uint8Array(await slice.arrayBuffer());
        if (data.length) buffer.set(data, start);
        if (explicit === undefined) position += data.length;
        return { buffer, bytesRead: data.length };
      }),
    write: (buffer, offset, length, at) =>
      run("write", path, async () => {
        const file = accessible("write", flags.write);
        const { start, count } = validateRange(buffer, offset, length, true);
        const explicit = validatePosition(at);
        if (count > 0) {
          const from = flags.append ? (await file.getFile()).size : (explicit ?? position);
          if (!Number.isSafeInteger(from + count))
            throw fsError("EFBIG", { syscall: "write", path });
          const part = buffer.subarray(start, start + count);
          // Web IDL BufferSource excludes shared backing buffers.
          const data =
            part.buffer instanceof ArrayBuffer
              ? new Uint8Array(part.buffer, part.byteOffset, count)
              : new Uint8Array(part);
          await commit(file, true, (stream) =>
            stream.write({ type: "write", position: from, data }),
          );
          if (flags.append || explicit === undefined) position = from + count;
        }
        return { buffer, bytesWritten: count };
      }),
    truncate: (length = 0) =>
      run("ftruncate", path, () =>
        resize(accessible("ftruncate", flags.write), length, "ftruncate", path),
      ),
    stat: () =>
      run("fstat", path, () => {
        check("fstat");
        return stats(entry);
      }),
    close: () =>
      run("close", path, async () => {
        if (!closed) {
          closed = true;
          await unpin();
        }
      }),
  };
}

/** Open the default OPFS, or a directory within it, as an `FsDriver`. Browser globals are used only on call. */
export async function createOpfsDriver(subtree?: FileSystemDirectoryHandle): Promise<FsDriver> {
  const { root, prefix, locks } = await browserCall("createOpfs", "/", async () => {
    const nav = globalThis.navigator;
    if (
      !nav?.storage?.getDirectory ||
      !nav.locks?.request ||
      !globalThis.FileSystemFileHandle?.prototype.createWritable
    ) {
      throw fsError("ENOTSUP", {
        syscall: "createOpfs",
        message:
          "OPFS requires getDirectory(), createWritable() and Web Locks in a secure context (HTTPS or localhost)",
      });
    }
    const origin = await nav.storage.getDirectory();
    const parts = subtree ? await origin.resolve(subtree) : [];
    if (!parts || (subtree && subtree.kind !== "directory"))
      throw fsError("EINVAL", {
        syscall: "createOpfs",
        message: "root must be a directory in the default OPFS",
      });
    return {
      root: subtree ?? origin,
      prefix: parts.length ? `/${parts.join("/")}` : "",
      locks: nav.locks,
    };
  });

  // Origin-relative names make two drivers over overlapping subtrees agree about pins.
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
  const stat = (op: "stat" | "lstat", path: string) =>
    run(op, path, async (p) => stats(await lookup(p)));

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
    capabilities: {
      durableWrites: true,
      handles: false,
      atomicRename: false,
      permissions: false,
      times: false,
      hardlinks: false,
      symlinks: false,
      statfs: false,
      truncate: true,
    },
    stat: (path) => stat("stat", path),
    lstat: (path) => stat("lstat", path),
    readdir: (path) =>
      run("scandir", path, async (p) => {
        const entries: DirentLike[] = [];
        for await (const handle of (await directory(p)).values()) {
          entries.push({ name: handle.name, parentPath: p, ...predicates(handle.kind) });
        }
        return entries;
      }),
    open: (path, flags = "r") =>
      run("open", path, async (p) => {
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
        if (entry.kind === "directory") {
          if (parsed.write) throw fsError("EISDIR", { syscall: "open", path: p });
        } else if (parsed.truncate && !created) {
          await commit(entry, false);
        }
        return openHandle(entry, p, parsed, run, await pin(locks, key(p)));
      }),
    mkdir: (path, options) =>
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
    truncate: (path, length = 0) =>
      run("truncate", path, async (p) => {
        const entry = await lookup(p);
        if (entry.kind !== "file") throw fsError("EISDIR", { syscall: "truncate", path: p });
        await resize(entry, length, "truncate", p);
      }),
    unlink: (path) => remove(path, false),
    rmdir: (path) => remove(path, true),
  };
}

/** A ready-to-use, local `fs` with `readFile`/`writeFile`; `.driver` exposes the underlying driver. */
export async function createOpfs(root?: FileSystemDirectoryHandle): Promise<Loopback> {
  return createLoopback(await createOpfsDriver(root));
}
