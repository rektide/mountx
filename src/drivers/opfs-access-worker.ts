/**
 * A dedicated OPFS owner: logical fds carry flags/cursors and name pins;
 * canonical file paths carry reference-counted, native exclusive leases.
 * Run each request to completion: awaiting a namespace call must not let the
 * next request overtake it, and append must choose EOF and flush in one turn.
 */
import { fsError } from "../errors.ts";
import {
  browserCall,
  checkLength,
  type Entry,
  entryStat,
  type Unpin,
} from "./browser-fs-common.ts";
import type { OpenFlags } from "./handle-common.ts";
import {
  BYTE_LIMIT,
  packError,
  type Reply,
  type Request,
  type Result,
  type Op,
} from "./opfs-access-wire.ts";
import { opfsNamespace } from "./opfs-common.ts";

// The main project's DOM lib does not include dedicated-worker-only members.
interface SyncAccessHandle {
  close(): void;
  flush(): void;
  getSize(): number;
  truncate(size: number): void;
  read(bytes: Uint8Array<ArrayBuffer>, options: { at: number }): number;
  write(bytes: Uint8Array<ArrayBuffer>, options: { at: number }): number;
}
type SyncFile = FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncAccessHandle> };
type Lease = { native: SyncAccessHandle; refs: number };
type Open = {
  path: string;
  entry: Entry;
  flags: OpenFlags;
  cursor: number;
  lease?: Lease;
  unpin: Unpin;
};

let ns: Awaited<ReturnType<typeof opfsNamespace>> | undefined;
let nextFd = 1;
const opens = new Map<number, Open>();
const files = new Map<string, Lease>();

async function retain(path: string, entry: FileSystemFileHandle): Promise<Lease> {
  const current = files.get(path);
  if (current) {
    current.refs++;
    return current;
  }
  // The default native mode is exclusive. Contention is an immediate EBUSY,
  // even for logical readers; don't retry or truncate the other owner's file.
  const lease = { native: await (entry as SyncFile).createSyncAccessHandle(), refs: 1 };
  files.set(path, lease);
  return lease;
}

function release(path: string, lease?: Lease): void {
  if (lease && --lease.refs === 0) {
    files.delete(path);
    lease.native.close();
  }
}

async function close(fd: number, open: Open): Promise<void> {
  opens.delete(fd);
  try {
    release(open.path, open.lease);
  } finally {
    await open.unpin();
  }
}

function flushResize(native: SyncAccessHandle, length: number): void {
  native.truncate(length);
  native.flush();
}

function accessible(open: Open, syscall: string, allowed: boolean): SyncAccessHandle {
  if (!allowed) throw fsError("EBADF", { syscall, path: open.path });
  if (!open.lease) throw fsError("EISDIR", { syscall, path: open.path });
  return open.lease.native;
}

async function dispatch(req: Request): Promise<Result<Op>> {
  if (req.op === "init") {
    ns = await opfsNamespace(req.root, "createSyncAccessHandle");
    return;
  }
  if (!ns) throw fsError("EBADF", { syscall: req.op });
  switch (req.op) {
    case "dispose": {
      let first: unknown;
      for (const [fd, open] of opens) {
        try {
          await browserCall("close", open.path, () => close(fd, open));
        } catch (error) {
          first ??= error;
        }
      }
      ns = undefined;
      if (first !== undefined) throw first;
      return;
    }
    case "stat":
    case "lstat":
      return ns.stat(req.op, req.path);
    case "scandir":
      return ns.readdir(req.path);
    case "mkdir":
      return ns.mkdir(req.path, req);
    case "unlink":
      return ns.unlink(req.path);
    case "rmdir":
      return ns.rmdir(req.path);
    case "truncate":
      return ns.truncate(req.path, req.length, async (entry, length, path) => {
        const lease = await retain(path, entry);
        try {
          flushResize(lease.native, length);
        } catch (error) {
          try {
            release(path, lease);
          } catch {
            /* report the mutation failure */
          }
          throw error;
        }
        release(path, lease);
      });
    case "open":
      return ns.open(req.path, req.flags, async (entry, path, flags, _created, hold) => {
        const lease = entry.kind === "file" ? await retain(path, entry) : undefined;
        let unpin: Unpin | undefined;
        try {
          unpin = await hold();
          if (lease && flags.truncate) flushResize(lease.native, 0);
          const fd = nextFd++;
          opens.set(fd, { path, entry, flags, cursor: 0, lease, unpin });
          return { fd, path };
        } catch (error) {
          // No fd was published, but both resources may have been acquired.
          try {
            release(path, lease);
          } catch {
            /* report the open failure */
          }
          await unpin?.().catch(() => {});
          throw error;
        }
      });
    default: {
      const open = opens.get(req.fd);
      if (!open) throw fsError("EBADF", { syscall: req.op });
      const { path, flags } = open;
      return browserCall<Result<Op>>(req.op, path, () => {
        switch (req.op) {
          case "close":
            return close(req.fd, open);
          case "fstat":
            return entryStat(open.entry);
          case "fsync":
          case "fdatasync":
            // Flush is meaningful even on a read-only logical open.
            return accessible(open, req.op, true).flush();
          case "ftruncate": {
            const native = accessible(open, req.op, flags.write);
            checkLength(req.length, req.op, path);
            flushResize(native, req.length);
            return;
          }
          case "read": {
            const native = accessible(open, req.op, flags.read);
            const bytes = new Uint8Array(req.count);
            if (!req.count) return bytes;
            const n = native.read(bytes, { at: req.at ?? open.cursor });
            checkProgress(n, req.count, req.op, path);
            if (req.at === undefined) open.cursor += n;
            return n === req.count ? bytes : bytes.slice(0, n);
          }
          case "write": {
            const native = accessible(open, req.op, flags.write);
            if (!req.bytes.length) return 0;
            const from = flags.append ? native.getSize() : (req.at ?? open.cursor);
            if (!Number.isSafeInteger(from + req.count))
              throw fsError("EFBIG", { syscall: req.op, path });
            const n = native.write(req.bytes, { at: from });
            checkProgress(n, req.bytes.length, req.op, path);
            // A failed flush is not a rollback. Don't advance or replay.
            native.flush();
            if (flags.append || req.at === undefined) open.cursor = from + n;
            return n;
          }
        }
      });
    }
  }
}

function checkProgress(n: number, count: number, syscall: "read" | "write", path: string): void {
  if (!Number.isSafeInteger(n) || n < (syscall === "write" ? 1 : 0) || n > count)
    throw fsError("EIO", { syscall, path });
}

// Use only the dedicated-worker signatures (the package also compiles for DOM/Node).
const owner = globalThis as unknown as {
  addEventListener(type: "message" | "messageerror", fn: (e: MessageEvent<Request>) => void): void;
  postMessage(reply: Reply, transfer?: Transferable[]): void;
};

/** Build one reply. A post failure is terminal and is surfaced by the worker error event. */
async function answer(req: Request): Promise<void> {
  const { id, op } = req;
  let value: Result<Op>;
  try {
    if (
      (op === "read" && req.count > BYTE_LIMIT) ||
      (op === "write" && req.bytes.length > BYTE_LIMIT)
    )
      throw fsError("EINVAL", { syscall: op });
    value = await dispatch(req);
  } catch (error) {
    owner.postMessage({ id, op, ok: false, error: packError(error, op) });
    return;
  }
  owner.postMessage({ id, op, ok: true, value }, value instanceof Uint8Array ? [value.buffer] : []);
}

let queue = Promise.resolve();
let broken = false;
function abort(error: unknown) {
  broken = true;
  queueMicrotask(() => {
    throw error;
  });
}
owner.addEventListener("message", ({ data }) => {
  queue = queue
    .then(() => {
      if (!broken) return answer(data);
    })
    .catch(abort);
});
owner.addEventListener("messageerror", () =>
  abort(new Error("Could not decode OPFS access request")),
);
