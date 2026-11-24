/**
 * The shared coordination policy for OPFS: operations take the gate, and
 * open files hold a Web Lock in the owning context until close or context death.
 * Origin-relative names let different OPFS subtrees agree on what is open.
 */
import { fsError } from "../errors.ts";
import { browserCall, browserNamespace, type Unpin } from "./browser-fs-common.ts";

const GATE = "mountx:opfs:operation";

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
  return browserNamespace(root, {
    gate: (fn) => locks.request(GATE, fn),
    pin: (p) => pin(locks, key(p)),
    remove: (p, syscall, fn) =>
      locks.request(key(p), { ifAvailable: true }, (lock) => {
        if (!lock) throw fsError("EBUSY", { syscall, path: p });
        return fn();
      }),
  });
}
