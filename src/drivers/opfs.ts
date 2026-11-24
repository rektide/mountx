/** Browser-local OPFS entries, stream-close on each mutation and no mountpoint. */
import { createLoopback, type Loopback } from "../harness.ts";
import type { FsDriver } from "../types.ts";
import { browserCapabilities } from "./browser-fs-common.ts";
import { browserStreamDriver } from "./browser-fs-stream.ts";
import { opfsNamespace } from "./opfs-common.ts";

/** Open the default OPFS, or a directory within it, as an `FsDriver`. Browser globals are used only on call. */
export async function createOpfsDriver(subtree?: FileSystemDirectoryHandle): Promise<FsDriver> {
  const ns = await opfsNamespace(subtree, "createWritable");
  return browserStreamDriver(ns, { ...browserCapabilities });
}

/** A ready-to-use, local `fs` with `readFile`/`writeFile`; `.driver` exposes the underlying driver. */
export async function createOpfs(root?: FileSystemDirectoryHandle): Promise<Loopback> {
  return createLoopback(await createOpfsDriver(root));
}
