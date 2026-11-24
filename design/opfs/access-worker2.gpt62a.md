---
type: DesignNote
title: One dedicated worker owns the OPFS access handles
description: Implementation design for random-access OPFS through the existing asynchronous mountx file interface, including ownership, contention, durability and teardown.
resource: /design/opfs/access-worker2.gpt62a.md
status: implementation-brief
generated: { by: "model:openai/gpt-6.2-astra", at: 2026-11-24 }
sources:
  - resource: "opencode://ses_df30ac0f6ffe5tTNrWpThPZk05"
    title: Designed the worker boundary and tested native contention and flush visibility from a page
  - resource: /design/opfs/browser-boundary0.gpt62a.md
  - resource: /src/drivers/opfs.ts
  - resource: /src/drivers/handle-common.ts
  - resource: /src/types.ts
  - resource: /src/harness.ts
  - resource: /test/opfs/browser.mjs
  - resource: "https://fs.spec.whatwg.org/commit-snapshots/d76d3455d5afe2f85754ed24ffdbf99fe30032d4/"
verification:
  method: In Chromium 155.0.8059.79 on localhost, passed the same OPFS file handle to two dedicated workers. The first wrote ABC at offset zero and flushed. The second default open and a page createWritable both got NoModificationAllowedError; a fresh page getFile read ABC and size 3 before close. After close the second worker could open it.
  limits: This verifies the native premise in one engine, not the proposed driver or its throughput.
---

# One dedicated worker owns the OPFS access handles

Keep the page's `await fs.open/readFile/...` interface. Move file ownership into **one dedicated module worker per access-mode filesystem instance**. This is useful for repeated small edits to a large file: open it once and write at an offset, rather than opening a staging stream with `keepExistingData` for each edit. There is still a message round trip and, by design, a flush for each acknowledged write. Choose the existing [stream driver](../../docs/1.guide/3.drivers/3.opfs.md) when independently writable tabs matter more than retained access handles.

The [File System standard](https://fs.spec.whatwg.org/#api-filesystemfilehandle) exposes ordinary file/directory handles to windows and workers. Those locators are structured-cloneable. **`await file.createSyncAccessHandle()` is dedicated-worker-only** and succeeds on bucket files such as OPFS files, not user-picked host files. Its result stays in that worker; `read`, `write`, `getSize`, `truncate`, `flush` and `close` are synchronous. A SharedWorker or service worker cannot be the owner. There is no reason to block the UI or require cross-origin isolation.

## What the app gets

```ts
import { createOpfsAccess } from "mountx/drivers/opfs-access";

const fs = await createOpfsAccess(); // optional default-OPFS subtree as the first argument
try {
  const h = await fs.open("/pages", "a+");
  try {
    await h.write(new Uint8Array([1, 2, 3]));
  } finally {
    await h.close(); // releases this open
  }
} finally {
  await fs.dispose(); // releases all remaining opens and the worker
}
```

Return a `Loopback & { dispose(): Promise<void> }`; `.driver` is the actual proxy `FsDriver`. The opt-in subpath owns its worker, including on failed init. The old `createOpfs(root?)` stays the window-capable stream implementation. Do not silently switch backend on failure. Ship a same-origin module-worker entry in `dist`; resolve the default relative to the **published** client module. Allow `options.workerURL` as a second argument for deployments that host the worker bundle separately. It must run the matching worker module. The worker's imports must resolve independently of the page's import map; no stringified scripts or `blob:` worker required.

```text
window:  Loopback → async proxy / request IDs / caller-owned Uint8Arrays
                              ⇅ postMessage (metadata or one byte range)
worker:  FIFO dispatcher → OPFS namespace + logical open IDs → native access handles
                            root, Web Locks, fds, cursors       one per live file
```

## Resource and locking model

1. **Initialize in the owner.** Clone the optional directory once in `init` (not in the transfer list), or get the default root there. Check `storage.getDirectory`, Web Locks and `FileSystemFileHandle.prototype.createSyncAccessHandle` **in the worker**; `createWritable` isn't a prerequisite. Resolve the subtree against the default root and reject a foreign or wrong-kind root. Missing platform support → actionable `ENOTSUP`. No scan, filesystem format or scratch file on startup.
2. **Share namespace rules with the stream driver.** Factor the minimum common OPFS code for directory walks, entry kinds/stats, opens/flags, mkdir/remove, DOM→errno and the exact same operation gate and origin-relative open-name pin keys. Canonical paths and the NUL/lone-surrogate check precede lookup and key construction. The worker owns its pins as well as its native handles: killing it must not strand a lock in the page. Unsupported methods stay absent on the proxy, so loopback supplies `ENOSYS`. Match existing capability declarations, including `handles: false` (no open-unlink guarantee).
3. **Two tables, different lifetimes.** Each successful `open` gets a fresh worker-local ID with path, flags and cursor. For a regular file, the first open acquires `await file.createSyncAccessHandle()` in the default exclusive mode; the per-file table is keyed by canonical path within this fixed root. Later opens in this worker retain that same native handle. The last release closes and removes it immediately. A read-only logical open still holds an exclusive native lease; enforce `r`/`w` on the logical handle. Directories get a logical open and a name pin but no byte handle. Never publish an open ID until acquisition, pin and any `w` truncate have succeeded; unwind acquired resources on error. Acquire before destructive truncate.
4. **Order the requests, not just their arrival.** Independent async message handlers can interleave across awaits. Run a FIFO through completion (a failed operation must not poison the queue); append's `getSize → write → flush` and the cursor update are a single turn. Always give native reads/writes an explicit `{ at }`: the native cursor is shared, the logical ones are not. Only implicit I/O advances the logical cursor, by the actual count; append uses EOF even for positional writes and follows the stream driver's append-cursor rule. Truncate does not clamp a logical cursor. Path `truncate` borrows the local lease if present, otherwise opens a temporary one and closes it in `finally`.
5. **No waiting for someone else's open file.** Namespace decisions (`wx`, open/pin, remove, etc.) use the existing Web Lock gate. Removing a pinned name returns `EBUSY`, including across overlapping subtree roots. A different worker/session asking for the same default native handle gets `EBUSY` on contention; it can open another file or try again after last close. A stream-mode logical open may exist concurrently; acquiring its writable stream can fail with `EBUSY` while an access handle is held. Fresh `getFile()` snapshots can read flushed data. Raw OPFS code doesn't obey advisory name pins. No experimental `readwrite-unsafe`, idle handle cache, lock polling, or broker election. With the exclusive lease held, the worker FIFO suffices for byte I/O; a global lock per read/write isn't needed.

## Byte and failure contract

- Use the [portable range/position checks](../../src/drivers/handle-common.ts). Validate the caller's whole view/range before clipping. Bound each byte message to 1 MiB: larger requests may return a legal short count; [`readFile` and `writeFile`](../../src/harness.ts) already loop. On write, make a private copy of only the submitted range before posting and transfer that buffer. Never detach the caller's storage or send the rest of its backing buffer. On read, send a count, not the caller's buffer; transfer worker-owned bytes back, copy only `bytesRead` into the original view at the requested offset, and return that same view. Zero-length, EOF, offset views and real short I/O must work; unexpected zero progress on a nonempty write is `EIO`.
- Flush before resolving any write, handle/path truncate, or truncating open; `sync`/`datasync` may use the same native flush. This supports `durableWrites: true` in the [mountx sense](../../src/types.ts), and native snapshot visibility before logical close. An in-place failure is **not transactional**: bytes may already have changed if a write or its flush fails. Reject it, don't advance the logical cursor as though it succeeded, and never replay it. OPFS site-data eviction still applies.
- Use a small typed request/reply union: `init`, supported path calls, `open → id`, handle calls by ID, `dispose`; a monotonically assigned request ID correlates each reply. Send stats/dirents as plain data (numeric fields and kind, or kind/size/mtime for these synthetic stats); rebuild the `isFile()`/`isDirectory()` predicates in the caller. Send errors as data too: discriminated filesystem vs argument error with code, syscall, path and message. Rebuild using the one errno table in `src/errors.ts`; DOMException's legacy numeric `code` is not an errno. Stale fd → `EBADF`; unsupported flag form, permissions, busy and quota keep their existing distinct answers.
- Give the client `starting → ready → disposing → closed` and a terminal failure path. Idempotent `dispose()` stops admission, drains requests already posted, closes **all** remaining logical opens/pins even if one close fails, then acknowledges and terminates the owned worker. Handle `close()` is idempotent too. A bounded watchdog covers a silent worker (including startup/shutdown); worker `error`, `messageerror`, failed post, or lost reply must settle pending promises and tear down the session. A lost mutation reply has **unknown outcome**. Use `EIO` for a lost worker, `EBADF` for new calls after deliberate disposal. Clear timers, listeners and pending entries. Prefer one small bounded outstanding-request window over unbounded copies; keep disposal admissible even under load.

## Implementation handoff / acceptance

- Deliver the client subpath, packaged worker, shared namespace code, tests, and an example/limitations in the existing browser guide. Keep the wire private to this package version. Root and stream imports must remain browser/SSR safe. The separate [metadata/bridge proposal](metadata-and-bridges1.gpt62a.md) needs no implementation for this.
- Exercise the **built ESM client and default worker asset** from a real page on localhost in `pnpm test:opfs`. Keep the stream tests. Cover same-file opens with independent cursors and flags; interleaved positional I/O, append, truncate, sparse/EOF, buffer identity/subarrays and short transfers; native snapshot visibility before close; close and reload persistence. Verify two independent instances with overlapping roots: same file → `EBUSY` without truncating the holder, unrelated file works, unlink pinned → `EBUSY`, reopen works after last close **and** after dispose with a leaked fd.
- Exercise failure paths with controlled faults (in-worker fake/injected native failure or a test worker, not production test hooks): flush/quota error survives the RPC without a rollback claim; startup/worker loss settles calls, no stuck locks or automatic replay. Prove the worker really uses sync handles: a held native-exclusive conflict and released/reacquired lease are stronger evidence than a readback that the stream implementation would pass too. Run the repository's `pnpm test` as well. A performance comparison needs its own measured workload; do not infer a speedup from the word “sync.”
