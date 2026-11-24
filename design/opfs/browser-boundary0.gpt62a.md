---
type: DesignNote
title: Who can open an OPFS-backed path?
description: What a mount exposes to other programs, which parts of mountx run in a tab, and a proposed first OPFS driver.
resource: /design/opfs/browser-boundary0.gpt62a.md
status: exploratory
generated: { by: "model:openai/gpt-6.2-astra", at: 2026-11-24 }
sources:
  - resource: "opencode://ses_df3df3919ffeuUH1yflE5Jjt0f"
    title: Traced the imports and ran separate Linux FUSE and Chromium OPFS probes
  - resource: /src/auto.ts
  - resource: /src/fuse/session.ts
  - resource: /src/types.ts
  - resource: /src/harness.ts
  - resource: /src/drivers/handle.ts
  - resource: /test/conformance.ts
  - resource: "https://fs.spec.whatwg.org/commit-snapshots/d76d3455d5afe2f85754ed24ffdbf99fe30032d4/"
  - resource: "https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system"
verification:
  method: Built mountx at 85361a82; exercised a memory driver through a rootless host mount and a one-file loopback fixture on localhost in Chromium 155.
  limits: The probes establish visibility, stream-close behavior and default access-handle contention, not POSIX conformance or cross-browser support.
---

# Who can open an OPFS-backed path?

This is the initial exploration at `85361a82`. For the implemented API see [Browser OPFS](../../docs/1.guide/3.drivers/3.opfs.md); the [follow-up design](metadata-and-bridges1.gpt62a.md) covers persistent links/ownership and serving the browser's data to other programs.

A **driver** decides where bytes come from. A **mount** lets another program ask for those bytes by opening an ordinary OS path. These are independent: a memory driver can be kernel-visible without storing a single file on disk, and a browser can persist a file without giving the host a path to it.

| Caller                                                         | Where the request goes                                                                                                                   |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `cat /mnt/demo/note` on a mounted host                         | Kernel → FUSE, 9P or NFS → mountx session → `driver.open("/note")` and handle reads. Kernel caching and mount permissions apply.         |
| `fs.readFile("/note")` on a loopback                           | JS → `createLoopback(driver)` → the driver. No mountpoint is registered.                                                                 |
| Another tab or worker of the same origin and storage partition | It can get the same OPFS directory and open the entry itself. It need not use mountx, and its reads do not invoke a JS driver's methods. |

On Linux, [`auto`](../../src/auto.ts) prefers FUSE (`/dev/fuse`; `fusermount3` for the unprivileged route), then 9P, then NFS where usable. On macOS it uses NFS. The [FUSE session](../../src/fuse/session.ts) actually calls the open handle's `read` and `write`. In a local run, `cat` read `from JS` from a mounted memory driver; a separate shell replaced it with `from shell`, which loopback then read. After unmount the underlying directory was empty. The mount served a live view, not a directory of copies.

## Browser boundary

- **Import the root `mountx` entry.** [`FsDriver`](../../src/types.ts) is structural; [`createLoopback`](../../src/harness.ts), POSIX path helpers, `Uint8Array` I/O and `fsError` work without Node polyfills. Get the OPFS root with `navigator.storage.getDirectory()` in a secure context (HTTPS or localhost). Its contents normally survive a reload, subject to quota, eviction and clearing site data. The [web standard](https://fs.spec.whatwg.org/#example-path) explicitly gives no guarantee that the chosen filename exists anywhere on disk.
- **Leave host subpaths out of the browser import graph.** `mountx/auto` itself imports `node:fs`; a runtime check after importing it is too late. Skip the CLI, probes, native addon, `mount`/`umount`, signals and FUSE/9P/NFS listeners or devices. The S3 and WebDAV exports are Node HTTP **servers**, useful to a browser as a client, not servers a normal page can start. The `node-fs` driver is host-only too.
- **Watch the shared driver helper.** Even `memory` and `unstorage` import [`handle.ts`](../../src/drivers/handle.ts), which statically imports `node:fs` constants; their default uid/gid expressions also refer to `process`. For an OPFS driver, separate string flags and range checks from host numeric flag decoding. Support documented string modes first and reject unsupported flags explicitly; guessing Linux `O_*` values can turn an append into a truncate on another host.

## First driver to try

For a web app that owns the data, the proposed call is `createLoopback(createOpfsDriver(root))`, where `root` is a supplied `FileSystemDirectoryHandle`. There is no `createOpfsDriver` package export today. If the goal is instead to project an **existing** driver into OPFS, the browser offers no callback to run on someone else's `open`. Copying entries into OPFS produces a snapshot; keeping two writable trees in agreement is a sync feature.

Start with regular files and directories: walk normalized segments from `root`, enumerate directory handles for `readdir`, take size and `lastModified` from `getFile()` for `stat`, and document synthetic stat fields such as uid/gid. `open` must return the [handle interface](../../src/types.ts); keep its byte counts, buffer ranges and implicit cursor distinct from explicit file positions. Convert DOM failures at the boundary with `fsError`, e.g. `NotFoundError` → `ENOENT`, `QuotaExceededError` → `EDQUOT`, and a wrong-kind lookup → `ENOTDIR` or `EISDIR` according to the operation.

The choice that changes the design is **when another reader must see a write**:

- For save-and-reopen, `(await file.getFile()).slice(...)` for reads and `file.createWritable()` for writes fit a page. In Chromium, the built root entry loaded with neither `process` nor `Buffer`; loopback wrote `first`, then staged `second`. A fresh reader still saw `first` after `write()` resolved; after `close()` and a page reload it saw `second`. Propagate close failures and leave `durableWrites` false. Two independently staged writers can overwrite one another's changes.
- For in-place random access, use a **dedicated worker** with `createSyncAccessHandle()`. In the same run it performed a positional write/read and `flush()`; opening a second default sync handle for the file failed with `NoModificationAllowedError`. Decide how competing opens share or refuse access before treating this as a POSIX file descriptor.

Omit unsupported optional methods; loopback rejects them with `ENOSYS` (verified with `chmod`). Start without hardlinks, symlinks, stored POSIX permissions/ownership, settable times, special files or `statfs`. A `FileSystemHandle` does not establish mountx's `handles` promise (survival after unlink). Leave `atomicRename` false; a browser-specific `move()` needs replacement and directory tests, and copy/delete is not atomic. The [conformance suite](../../test/conformance.ts) itself imports `node:fs`/`node:os` and has unconditional numeric-open and rename cases. Run browser-specific visibility, reopen, error and concurrency cases in a real browser; keep the host tests intact.

## If a desktop program is the caller

If ordinary files suffice, a supporting browser can **write to a user-picked directory** with permission. A desktop editor then reads those files directly, even after the tab closes. That directory is distinct from OPFS. If a desktop `open()` must instead call back into the **live browser driver**, a host process must own the mount and proxy driver calls over an explicit browser connection. It needs a defined error when the tab disconnects; the OS cannot reopen the browser's OPFS by pathname. Which consumer needs which behavior is the decision to make before building that bridge.
