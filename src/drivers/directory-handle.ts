/**
 * A user's chosen directory, not OPFS and not a mount. The caller obtains the
 * grant; we only query it and translate browser permission denials to EACCES.
 * No absolute host paths or portable identities are exposed by these handles.
 * In particular, isSameEntry() need not identify all aliases of a host file.
 */
import { fsError } from "../errors.ts";
import { createLoopback, type Loopback } from "../harness.ts";
import type { FsDriver } from "../types.ts";
import { browserCapabilities, browserNamespace } from "./browser-fs-common.ts";
import { browserStreamDriver } from "./browser-fs-stream.ts";

// One gate for this module, including disjoint roots. Without a reliable
// identity for aliases/overlaps, err on the safe side: an open file fences all
// unlinks, an open directory all rmdirs. Nothing outside this module cooperates.
let queue = Promise.resolve();
const openCount = { file: 0, directory: 0 };

function gate<T>(fn: () => T | Promise<T>): Promise<T> {
  const result = queue.then(fn);
  queue = result.then(
    () => {},
    () => {},
  );
  return result;
}

// The permission API is in the File System Access extension, not core lib.dom.
type GrantMode = "read" | "readwrite";
interface GrantedDirectory extends FileSystemDirectoryHandle {
  queryPermission(options: { mode: GrantMode }): Promise<PermissionState>;
}

function hasDirectoryMethods(dir: unknown): dir is GrantedDirectory {
  const handle = dir as Partial<GrantedDirectory> | undefined;
  return (
    typeof handle?.getDirectoryHandle === "function" &&
    typeof handle.getFileHandle === "function" &&
    typeof handle.removeEntry === "function" &&
    typeof handle.values === "function" &&
    typeof handle.queryPermission === "function"
  );
}

/** Use an explicitly supplied directory. Does not read the tree or request a permission grant. */
export async function createDirectoryHandleDriver(
  root: FileSystemDirectoryHandle,
): Promise<FsDriver> {
  const syscall = "createDirectoryHandleDriver";
  const file = globalThis.FileSystemFileHandle?.prototype;
  if (
    globalThis.isSecureContext !== true ||
    !hasDirectoryMethods(globalThis.FileSystemDirectoryHandle?.prototype) ||
    typeof file?.getFile !== "function" ||
    typeof file.createWritable !== "function"
  ) {
    throw fsError("ENOTSUP", {
      syscall,
      message:
        "Directory handles require File System Access permissions and writable streams in a secure context (HTTPS or localhost)",
    });
  }
  if (root?.kind !== "directory" || !hasDirectoryMethods(root)) {
    throw fsError("EINVAL", { syscall, message: "root must be a FileSystemDirectoryHandle" });
  }

  const ns = browserNamespace(root, {
    gate,
    rejectBackslash: true, // never pass a possible host separator in a segment
    async requireGrant(mode, syscall, path) {
      if ((await root.queryPermission({ mode })) !== "granted") {
        throw fsError("EACCES", { syscall, path });
      }
    },
    async pin(_path, kind) {
      openCount[kind]++;
      return async () => {
        openCount[kind]--;
      };
    },
    async remove(path, syscall, fn) {
      if (openCount[syscall === "unlink" ? "file" : "directory"]) {
        throw fsError("EBUSY", { syscall, path });
      }
      await fn();
    },
  });
  // The browser delegates case comparison to the selected filesystem. It is
  // not safe to promise distinct names, and we never create probe files.
  return browserStreamDriver(ns, { ...browserCapabilities, caseSensitive: false });
}

/** A local loopback (`readFile`, `writeFile`, etc.) over the caller's directory. */
export async function createDirectoryHandle(root: FileSystemDirectoryHandle): Promise<Loopback> {
  return createLoopback(await createDirectoryHandleDriver(root));
}
