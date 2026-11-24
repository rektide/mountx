/**
 * Local regular files and directories in the browser's origin-private file system.
 * Entries are ordinary OPFS entries: native readers can open them without mountx.
 * There is no mirror, directory scan at startup, metadata store or mountpoint.
 *
 * `createWritable` publishes its staged file on stream close. Keep that stream
 * for ONE mutation, not for the life of a FileHandleLike: a second open (or the
 * same `r+` handle) must see an acknowledged write. This favors interoperability
 * over throughput: `keepExistingData` can cost a browser-side copy of the file.
 * Reads only materialize the requested slice in JS. The shared namespace gate
 * also covers stream byte I/O: a snapshot/edit/publish must not race another
 * cooperating context. Raw OPFS callers do not take these advisory locks.
 */
import { fsError } from "../errors.ts";
import { createLoopback, type Loopback } from "../harness.ts";
import type { FileHandleLike, FsDriver } from "../types.ts";
import { type OpenFlags, validatePosition, validateRange } from "./handle-common.ts";
import {
  checkLength,
  direntFrom,
  type Entry,
  entryStat,
  opfsCapabilities,
  opfsNamespace,
  type Run,
  statsFrom,
  type Unpin,
} from "./opfs-common.ts";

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

function resize(file: FileSystemFileHandle, length: number) {
  // A new stream starts empty; don't copy the file just to throw it away.
  return commit(file, length !== 0, length === 0 ? undefined : (stream) => stream.truncate(length));
}

function openHandle(
  entry: Entry,
  path: string,
  flags: OpenFlags,
  run: Run,
  unpin: Unpin,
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
      run("ftruncate", path, () => {
        const file = accessible("ftruncate", flags.write);
        checkLength(length, "ftruncate", path);
        return resize(file, length);
      }),
    stat: () =>
      run("fstat", path, async () => {
        check("fstat");
        return statsFrom(await entryStat(entry));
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
  const ns = await opfsNamespace(subtree, "createWritable");
  return {
    capabilities: { ...opfsCapabilities },
    stat: async (path) => statsFrom(await ns.stat("stat", path)),
    lstat: async (path) => statsFrom(await ns.stat("lstat", path)),
    readdir: async (path) => (await ns.readdir(path)).map(direntFrom),
    open: (path, flags) =>
      ns.open(path, flags, async (entry, p, parsed, created, hold) => {
        if (entry.kind === "file" && parsed.truncate && !created) await commit(entry, false);
        return openHandle(entry, p, parsed, ns.run, await hold());
      }),
    mkdir: ns.mkdir,
    truncate: (path, length = 0) => ns.truncate(path, length, resize),
    unlink: ns.unlink,
    rmdir: ns.rmdir,
  };
}

/** A ready-to-use, local `fs` with `readFile`/`writeFile`; `.driver` exposes the underlying driver. */
export async function createOpfs(root?: FileSystemDirectoryHandle): Promise<Loopback> {
  return createLoopback(await createOpfsDriver(root));
}
