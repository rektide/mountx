---
type: DesignNote
title: OPFS metadata and a bridge out of the browser
description: Two independent next steps after local OPFS files — persistent links and ownership, and serving a chosen subtree to external clients.
resource: /design/opfs/metadata-and-bridges1.gpt62a.md
status: proposed
generated: { by: "model:openai/gpt-6.2-astra", at: 2026-11-24 }
sources:
  - resource: "opencode://ses_df3df3919ffeuUH1yflE5Jjt0f"
    title: Local OPFS implementation and discussion of shadow metadata and outward bridges
  - resource: /src/drivers/opfs.ts
  - resource: /src/drivers/unstorage.ts
  - resource: /src/s3/session.ts
  - resource: /src/webdav/session.ts
  - resource: /src/9p/server.ts
  - resource: /src/9p/session.ts
  - resource: /docs/1.guide/5.vms.md
  - resource: "https://gitlab.com/virtio-fs/virtiofsd/-/blob/main/README.md"
---

# OPFS metadata and a bridge out of the browser

The [original boundary probe](browser-boundary0.gpt62a.md) asked whether plain browser code needs mount machinery. The [local driver](../../docs/1.guide/3.drivers/3.opfs.md) now works without it: `await createOpfs(root)` serves ordinary OPFS entries to JS in that browser. If all an app wants is to save one file, native OPFS already does that. What mountx adds is the common driver interface, path and handle semantics, and a place to attach other clients later. The following are design options, not additional modes implemented by the factory.

## Links and ownership: a private sibling to the data tree

A second origin or storage bucket isn't necessary. An **opt-in managed volume** could keep `volume/data/` and `volume/meta/` as siblings and expose only `data/` as `/`. That avoids hiding a name somebody already uses, and makes it impossible to reach metadata with a driver path. A separate bucket introduces API availability and independent eviction/lifetime questions. Today's raw driver reserves no names and shouldn't silently adopt an existing directory as a formatted volume.

- **Ownership first.** Persist `(uid, gid, mode)` in a versioned shadow index. A path key works for one name per file, but a directory rename then moves an entire key prefix; deleting and recreating a name must not resurrect its old owner. With hard links on the horizon, prefer directory entries `(parent ID, name) → node ID` and put metadata on the node. `chmod` or `chown` through either alias then updates one record. This is filesystem metadata for cooperating clients, not a way to enforce a uid against other JS of the same origin.
- **Symlinks need a resolver.** Store the target string verbatim on a link node; `lstat`/`readlink` see the node, `stat`/`open` follow it. Resolve relative targets at the containing directory, root absolute targets inside the exposed volume and bound the walk (`ELOOP`). Native OPFS callers won't see or follow these virtual links. Test dangling links and link-to-directory traversal as well as the happy path.
- **Hard links force a choice about bytes.** Two native OPFS filenames backed by independent copies can't be hard links. A managed layout can keep one data object per node ID, multiple directory entries and a link count. Removing the last name can defer data deletion until the last open handle closes. The trade is that raw OPFS readers no longer see a fully materialized name tree. Keep the raw mode for apps that need that interoperability.
- **Publish metadata deliberately.** Native file creation/removal and an index update are not a transaction. Hold a cooperating writer lock, stage new objects first, and publish a versioned index or journal commit last. On reopen, distinguish committed from incomplete changes; never overwrite an unrecognized layout. Before claiming these capabilities, test reload and interruption between data creation and metadata publication, rename over an existing node, and two tabs touching the same object.

The first useful milestone is ownership surviving reload plus a dangling symlink that `lstat` can still describe. Neither depends on a remote transport.

## Today: a gateway serves a driver; it doesn't ingest the remote

- `rclone`/SDK → [S3 gateway](../../src/s3/session.ts) → supplied `FsDriver`. `GET` reads from a handle in chunks; `PUT` writes the incoming body. Listing may walk names/metadata; multipart parts and the upload manifest are staged **through the driver**. If the driver is memory, those bytes are in RAM because that's the chosen store.
- DAV client → [WebDAV server](../../src/webdav/session.ts) → supplied `FsDriver`. `GET`/`PUT` stream the requested file; `PROPFIND` lists properties, and tree operations such as `COPY` can walk descendants on demand. Neither server proactively loads an existing S3 bucket or DAV share into memory.
- **Opposite direction:** [`createUnstorageDriver`](../../src/drivers/unstorage.ts) with an S3-backed `Storage` can consume a real remote. It typically loads the **opened object** into a shared per-path buffer and flushes dirty bytes on sync/close. A prefix listing can fetch many keys, and a `stat` without size metadata may fetch the value. That's not an eager download of every object's contents. A browser-side remote client plus OPFS cache would be separate work: start with on-demand `GET`/ranges and validators; decide conflict/write-back policy before offering offline edits.

## Eventually: let another program request bytes from the tab

The browser can **initiate** a connection on which either side sends requests. The intermediary owns the address other programs can connect to. It need not store the tree.

```text
DAV/S3 client or 9P guest → relay's existing mountx server → proxy FsDriver
                                                               ⇅ reliable stream
                                            browser connection → local OPFS driver
```

1. **Smallest useful bridge: read-only WebDAV at a relay.** Publish just one selected subtree. Have the page dial the relay via WebSocket or a reliable bidirectional [WebTransport](https://www.w3.org/TR/webtransport/) stream. The relay calls `stat`, `readdir`, `open`, positional `read`, `close` on a proxy; return plain metadata, byte chunks and errno, not JS methods or DOM handles. Now a normal `curl` can read a tab-backed file. The same proxy could back the existing S3 gateway. No FUSE in the page or the relay. Localhost HTTP suffices for OPFS tests; a WebTransport **server** still needs a compatible secure endpoint.
2. **9P for a real filesystem client.** A Node relay can serve 9P2000.L to a guest using the same proxy. Alternatively, carry framed 9P on a reliable stream and end the session in the browser. [`P9Session.handleCall(bytes)`](../../src/9p/session.ts) is the useful seam; the shipped session still uses host flags, and [`P9Server.attach`](../../src/9p/server.ts) expects a Node `Duplex`. Port or adapt those boundaries explicitly. A stock guest does not speak WebTransport; something must terminate its 9P connection on that side.
3. **Virtio is the VM-facing end.** A browser emulator could offer a virtio-9p device, taking requests off guest virtqueues and dispatching to that 9P session locally. For an external VM the hypervisor/device backend owns the virtqueues. Virtio-fs speaks a **FUSE-derived guest protocol**, not 9P; it requires a device implementation, but does not mean running `/dev/fuse` inside the tab. A virtio-vsock gives a guest a byte channel, not filesystem semantics. The [existing VM guide](../../docs/1.guide/5.vms.md) is a useful first test: its 9P-over-TCP guest path needs no new virtual device.

The first end-to-end check should be a range read that fetches **only that range** from OPFS, followed by closing the tab mid-read: the client should get a bounded failure, not a hung file. Pair the browser and relay, authorize one subtree, bound chunks and in-flight requests, close session-owned handles on disconnect, and don't replay a possibly committed mutation after reconnect. A live bridge and a synced copy make different promises about whether the tab must be awake.
