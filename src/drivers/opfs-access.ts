/**
 * Browser client for a dedicated OPFS owner. The page never holds a name pin
 * or a native access handle. It owns the worker, reply deadlines and caller
 * buffers; a lost worker ends the session, without replaying any mutation.
 */
import { fsError } from "../errors.ts";
import { createLoopback, type Loopback } from "../harness.ts";
import type { FileHandleLike, FsDriver } from "../types.ts";
import { validatePosition, validateRange } from "./handle-common.ts";
import {
  type Args,
  BYTE_LIMIT,
  type Op,
  type Reply,
  type Result,
  unpackError,
} from "./opfs-access-wire.ts";
import { browserCapabilities, direntFrom, statsFrom } from "./browser-fs-common.ts";

const WINDOW = 16;
const REPLY_TIMEOUT_MS = 30_000;

export interface OpfsAccessOptions {
  /** Same-origin URL of this version's module worker, for separately hosted assets. */
  workerURL?: string | URL;
}

export type OpfsAccess = Loopback & { dispose(): Promise<void> };

type Pending = {
  op: Op;
  path?: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: Result<Op>) => void;
  reject: (error: unknown) => void;
};

/** Use OPFS sync access handles through one owned dedicated worker. No stream fallback. */
export async function createOpfsAccess(
  root?: FileSystemDirectoryHandle,
  options?: OpfsAccessOptions,
): Promise<OpfsAccess> {
  if (typeof Worker !== "function") {
    throw fsError("ENOTSUP", {
      syscall: "createOpfsAccess",
      message: "OPFS access mode requires dedicated module workers in a secure browser context",
    });
  }
  let worker: Worker;
  try {
    worker =
      options?.workerURL === undefined
        ? new Worker(new URL("./opfs-access-worker.mjs", import.meta.url), { type: "module" })
        : new Worker(options.workerURL, { type: "module" });
  } catch (cause) {
    throw fsError("EIO", {
      syscall: "createOpfsAccess",
      message: "Could not start the OPFS access module worker; check its URL and worker policy",
      cause,
    });
  }

  let state: "starting" | "ready" | "disposing" | "closed" | "failed" = "starting";
  let stopped = false;
  let loss = "";
  let nextId = 1;
  const pending = new Map<number, Pending>();
  let disposal: Promise<void> | undefined;
  let nextSlot: Promise<void> | undefined;
  let wakeClose: (() => void) | undefined;

  function wakeClosers(): void {
    nextSlot = undefined;
    wakeClose?.();
    wakeClose = undefined;
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    worker.removeEventListener("message", onReply);
    worker.removeEventListener("error", onError);
    worker.removeEventListener("messageerror", onMessageError);
    worker.terminate();
  }

  function lost(op: Op, path?: string) {
    return fsError("EIO", {
      syscall: op === "init" ? "createOpfsAccess" : op,
      path,
      message: `OPFS access worker unavailable: ${loss}; posted mutations without replies may have taken effect`,
    });
  }

  function fail(reason: string): void {
    if (stopped) return;
    loss = reason;
    state = "failed";
    stop();
    for (const { op, path, timer, reject } of pending.values()) {
      clearTimeout(timer);
      reject(lost(op, path));
    }
    pending.clear();
    wakeClosers();
  }

  function onError(event: ErrorEvent): void {
    fail(event.message || "worker failed to load or run; check the worker URL and worker policy");
  }

  function onMessageError(): void {
    fail("could not decode a worker reply");
  }

  function onReply({ data }: MessageEvent<Reply>): void {
    const slot = pending.get(data?.id);
    if (!slot || data.op !== slot.op || typeof data.ok !== "boolean") {
      fail("unexpected worker reply (use the matching worker module)");
      return;
    }
    if (data.op === "dispose" && pending.size !== 1) {
      // The worker replies in FIFO order. Never terminate successfully with
      // unresolved mutations just because a later dispose was acknowledged.
      fail("dispose acknowledged with earlier replies missing");
      return;
    }
    let error: Error | undefined;
    try {
      if (!data.ok) error = unpackError(data.error);
    } catch {
      fail("invalid worker reply (use the matching worker module)");
      return;
    }
    clearTimeout(slot.timer);
    pending.delete(data.id);
    wakeClosers();
    if (data.ok) slot.resolve(data.value);
    else slot.reject(error);
  }

  worker.addEventListener("message", onReply);
  worker.addEventListener("error", onError);
  worker.addEventListener("messageerror", onMessageError);

  /** Init and dispose bypass admission; dispose occupies one reserved slot. */
  function post<K extends Op>(
    op: K,
    args: Args<K>,
    path?: string,
    transfer: Transferable[] = [],
  ): Promise<Result<K>> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => fail(`no ${op} reply after ${REPLY_TIMEOUT_MS} ms`),
        REPLY_TIMEOUT_MS,
      );
      // The receive side checks both the request ID and operation before resolving.
      pending.set(id, { op, path, timer, resolve: (value) => resolve(value as Result<K>), reject });
      try {
        worker.postMessage({ id, op, ...args }, transfer);
      } catch (error) {
        fail(`could not post ${op}: ${String(error)}`);
      }
    });
  }

  function admit(op: Op, path: string): void {
    if (state === "failed" && !disposal) throw lost(op, path);
    if (state !== "ready") throw fsError("EBADF", { syscall: op, path });
    if (pending.size >= WINDOW) throw fsError("EAGAIN", { syscall: op, path });
  }

  function dispose(): Promise<void> {
    if (disposal) return disposal;
    if (state === "failed") {
      state = "closed"; // the failed session's worker is already terminated
      return (disposal = Promise.resolve());
    }
    state = "disposing";
    disposal = post("dispose", {}).finally(() => {
      stop();
      state = "closed";
    });
    wakeClosers();
    return disposal;
  }

  try {
    await post("init", { root });
  } catch (error) {
    stop();
    throw error;
  }
  state = "ready";

  async function pathCall<K extends Op>(
    op: K,
    args: Args<K> & { path: string },
  ): Promise<Result<K>> {
    admit(op, args.path);
    return post(op, args, args.path);
  }

  async function closeFd(fd: number, path: string): Promise<void> {
    // Don't drop cleanup if a Loopback helper hits EAGAIN and runs its finally.
    // Only closes wait here, with no transfer buffer and at most once per fd.
    while (state === "ready" && pending.size >= WINDOW) {
      await (nextSlot ??= new Promise<void>((resolve) => {
        wakeClose = resolve;
      }));
    }
    if (disposal) return disposal; // dispose owns the releases not yet posted
    admit("close", path);
    return post("close", { fd }, path);
  }

  function handle(fd: number, path: string): FileHandleLike {
    let closing: Promise<void> | undefined;
    function check(op: Op) {
      if (closing) throw fsError("EBADF", { syscall: op, path });
      admit(op, path);
    }
    return {
      async read(buffer, offset, length, position) {
        check("read");
        const { start, count } = validateRange(buffer, offset, length, false);
        const at = validatePosition(position);
        const bytes = await post("read", { fd, count: Math.min(count, BYTE_LIMIT), at }, path);
        if (bytes.length) buffer.set(bytes, start);
        return { buffer, bytesRead: bytes.length };
      },
      async write(buffer, offset, length, position) {
        check("write"); // before allocating a private transfer buffer
        const { start, count } = validateRange(buffer, offset, length, true);
        const at = validatePosition(position);
        const bytes = new Uint8Array(buffer.subarray(start, start + Math.min(count, BYTE_LIMIT)));
        const bytesWritten = await post("write", { fd, bytes, count, at }, path, [bytes.buffer]);
        return { buffer, bytesWritten };
      },
      async stat() {
        check("fstat");
        return statsFrom(await post("fstat", { fd }, path));
      },
      async truncate(length = 0) {
        check("ftruncate");
        await post("ftruncate", { fd, length }, path);
      },
      async sync() {
        check("fsync");
        await post("fsync", { fd }, path);
      },
      async datasync() {
        check("fdatasync");
        await post("fdatasync", { fd }, path);
      },
      close: () => (closing ??= closeFd(fd, path)),
    };
  }

  const driver: FsDriver = {
    capabilities: { ...browserCapabilities },
    stat: async (path) => statsFrom(await pathCall("stat", { path })),
    lstat: async (path) => statsFrom(await pathCall("lstat", { path })),
    readdir: async (path) => (await pathCall("scandir", { path })).map(direntFrom),
    mkdir: (path, options) => pathCall("mkdir", { path, recursive: options?.recursive }),
    rmdir: (path) => pathCall("rmdir", { path }),
    unlink: (path) => pathCall("unlink", { path }),
    truncate: (path, length = 0) => pathCall("truncate", { path, length }),
    open: async (path, flags) => {
      const opened = await pathCall("open", { path, flags });
      return handle(opened.fd, opened.path);
    },
  };
  return Object.assign(createLoopback(driver), { dispose });
}
