/** Private structured-clone protocol between the matching OPFS client and worker. */
import { ERRNO_CODES, type ErrnoCode, fsError, isFsError } from "../errors.ts";
import type { EntryName, EntryStat } from "./browser-fs-common.ts";

export const BYTE_LIMIT = 1024 * 1024;

type OpenId = { fd: number; path: string };
type Path = { path: string };
type Fd = { fd: number };
type Operations = {
  init: [{ root?: FileSystemDirectoryHandle }, void];
  stat: [Path, EntryStat];
  lstat: [Path, EntryStat];
  scandir: [Path, EntryName[]];
  mkdir: [Path & { recursive?: boolean }, string | undefined];
  rmdir: [Path, void];
  unlink: [Path, void];
  truncate: [Path & { length: number }, void];
  open: [Path & { flags?: string | number }, OpenId];
  read: [Fd & { count: number; at?: number }, Uint8Array<ArrayBuffer>];
  write: [Fd & { bytes: Uint8Array<ArrayBuffer>; count: number; at?: number }, number];
  fstat: [Fd, EntryStat];
  ftruncate: [Fd & { length: number }, void];
  fsync: [Fd, void];
  fdatasync: [Fd, void];
  close: [Fd, void];
  dispose: [Record<never, never>, void];
};

export type Op = keyof Operations;
export type Args<K extends Op> = Operations[K][0];
export type Result<K extends Op> = Operations[K][1];
export type Request = { [K in Op]: { id: number; op: K } & Args<K> }[Op];

type ErrorData =
  | { kind: "fs"; code: ErrnoCode; message: string; syscall?: string; path?: string }
  | { kind: "range"; message: string; code?: string };

export type Reply = { id: number; op: Op } & (
  | { ok: true; value: Result<Op> }
  | { ok: false; error: ErrorData }
);

export function packError(error: unknown, syscall: string): ErrorData {
  if (isFsError(error) && Object.hasOwn(ERRNO_CODES, error.code)) {
    const { code, message, path } = error;
    return { kind: "fs", code: code as ErrnoCode, message, syscall: error.syscall, path };
  }
  if (error instanceof RangeError) {
    const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
    return { kind: "range", code, message: error.message };
  }
  const fallback = fsError("EIO", { syscall });
  return { kind: "fs", code: "EIO", syscall, message: fallback.message };
}

export function unpackError(error: ErrorData): Error {
  if (typeof error?.message !== "string") throw new TypeError("Invalid OPFS error");
  if (error.kind === "range") {
    const range = new RangeError(error.message);
    return error.code === undefined ? range : Object.assign(range, { code: error.code });
  }
  if (error.kind !== "fs" || !Object.hasOwn(ERRNO_CODES, error.code))
    throw new TypeError("Invalid OPFS errno");
  return fsError(error.code, error);
}
