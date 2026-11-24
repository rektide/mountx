// Test-only wrapper around the built worker. All I/O still goes to actual OPFS.
const fault = new URL(location.href).searchParams.get("fault");
const proto = FileSystemSyncAccessHandle.prototype;
if (fault === "flush") {
  const flush = proto.flush;
  let first = true;
  proto.flush = function () {
    if (first) {
      first = false;
      throw new DOMException("test flush quota", "QuotaExceededError");
    }
    flush.call(this);
  };
} else if (fault === "short") {
  const { read, write } = proto;
  proto.read = function (bytes, options) {
    return read.call(this, bytes.subarray(0, 2), options);
  };
  proto.write = function (bytes, options) {
    return bytes[0] === 33 ? 0 : write.call(this, bytes.subarray(0, 2), options);
  };
} else if (fault === "close") {
  const signal = new BroadcastChannel("opfs-test-close");
  const close = proto.close;
  let first = true;
  proto.close = function () {
    close.call(this);
    signal.postMessage("closed");
    if (first) {
      first = false;
      throw new DOMException("test native close error", "InvalidStateError");
    }
  };
} else if (fault === "unsupported") {
  delete FileSystemFileHandle.prototype.createSyncAccessHandle;
} else if (fault === "no-stream") {
  delete FileSystemFileHandle.prototype.createWritable;
} else if (fault === "lost-write" || fault === "lost-dispose") {
  const signal = new BroadcastChannel("opfs-test-lost");
  const send = globalThis.postMessage.bind(globalThis);
  globalThis.postMessage = (reply, transfer) => {
    if (reply.op === (fault === "lost-write" ? "write" : "dispose")) {
      signal.postMessage(reply.ok); // the real worker finished; deliberately drop its reply
    } else {
      send(reply, transfer);
    }
  };
} else if (fault === "crash") {
  addEventListener("message", ({ data }) => {
    if (data.op !== "init" && data.op !== "open") throw new Error("test uncaught worker error");
  });
}

if (fault !== "silent") {
  // A queued init can arrive while the dynamic import is still evaluating.
  const early = [];
  const save = (event) => {
    event.stopImmediatePropagation();
    early.push(event.data);
  };
  addEventListener("message", save);
  await import("/dist/drivers/opfs-access-worker.mjs");
  removeEventListener("message", save);
  for (const data of early) dispatchEvent(new MessageEvent("message", { data }));
}
