/** Exercise the public ESM proxy and the shipped worker from an actual browser. */
async function helpers(page) {
  await page.evaluate(async () => {
    const { ERRNO_CODES } = await import("mountx");
    const { createOpfsAccess } = await import("mountx/drivers/opfs-access");
    const { createOpfs } = await import("mountx/drivers/opfs");
    const bytes = (text) => new TextEncoder().encode(text);
    const text = (array) => new TextDecoder().decode(array);
    const eq = (actual, expected, label) => {
      if (actual !== expected) throw new Error(`${label}: expected ${expected}, got ${actual}`);
    };
    const errno = async (code, action) => {
      try {
        await action();
      } catch (error) {
        eq(error.code, code, `errno (${error.message})`);
        eq(error.errno, -ERRNO_CODES[code], "numeric errno");
        return error;
      }
      throw new Error(`expected ${code}, operation succeeded`);
    };
    globalThis.accessTest = { createOpfsAccess, createOpfs, bytes, text, eq, errno };
  });
}

export async function testAccess(page) {
  await helpers(page);
  await page.evaluate(async () => {
    const { createOpfsAccess, createOpfs, bytes, text, eq, errno } = accessTest;
    const origin = await navigator.storage.getDirectory();
    const root = await origin.getDirectoryHandle("access", { create: true });
    eq(crossOriginIsolated, false, "no cross-origin isolation");
    const fs = await createOpfsAccess(root);
    const stream = await createOpfs(root);
    eq(JSON.stringify(fs.capabilities), JSON.stringify(stream.capabilities), "same capabilities");
    eq(fs.driver.rename, undefined, "unsupported operation absent on driver");
    await errno("ENOSYS", () => fs.rename("/from", "/to"));
    eq(await fs.mkdir("/nested/deep", { recursive: true }), "/nested", "first created dir");
    await fs.writeFile("/nested/file", "abcdef");
    const nested = await root.getDirectoryHandle("nested");
    const native = await nested.getFileHandle("file");
    const snap = async () => (await native.getFile()).text();
    await errno("EINVAL", () => createOpfsAccess(native));
    const peer = await createOpfsAccess(nested, {
      workerURL: new URL("/assets/access-worker.mjs", location.href),
    });

    const entries = await fs.readdir("/nested", { withFileTypes: true });
    eq(entries.find((d) => d.name === "file").isFile(), true, "file dirent");
    eq(entries.find((d) => d.name === "deep").isDirectory(), true, "directory dirent");
    const dir = await fs.open("/nested/deep");
    eq((await dir.stat()).isDirectory(), true, "logical directory open");
    await errno("EISDIR", () => dir.read(new Uint8Array(1)));
    await errno("EBUSY", () => peer.rmdir("/deep"));
    await dir.close();
    await peer.rmdir("/deep");
    await errno("ENOTEMPTY", () => fs.rmdir("/nested"));
    await errno("ENOTDIR", () => fs.stat("/nested/file/child"));
    await errno("EISDIR", () => fs.unlink("/nested"));
    await errno("EINVAL", () => fs.open("/\ud800", "w"));
    await errno("EINVAL", () => fs.open("/nul\0", "w"));
    await errno("ENOTSUP", () => fs.open("/nested/file", 0));
    await errno("EEXIST", () => fs.open("/nested/file", "wx"));
    await errno("ENOENT", () => fs.open("/missing"));

    const [rw, ro] = await Promise.all([
      fs.open("/nested/file", "r+"),
      fs.driver.open("/nested/../nested//file", "r"),
    ]);
    await errno("EBADF", () => ro.write(bytes("!")));
    await errno("EBADF", () => ro.truncate());
    await errno("EBUSY", () => peer.open("/file", "w"));
    await errno("EBUSY", () => peer.truncate("/file", 0));
    await errno("EBUSY", () => peer.unlink("/file"));
    await errno("EBUSY", () => stream.unlink("/nested/file"));
    const streamOpen = await stream.open("/nested/file", "r+");
    await errno("EBUSY", () => streamOpen.write(bytes("!")));
    await streamOpen.close();
    eq(await snap(), "abcdef", "busy open did not truncate holder");
    await peer.writeFile("/other", "unrelated lease works");

    const backing = bytes("._..._.");
    const out = backing.subarray(1, 6);
    const read = await rw.read(out, 1, 2);
    eq(read.buffer, out, "read returns caller view");
    eq(text(backing), "._ab._.", "read touches only the requested segment");
    const inputBacking = bytes("^_XY_$");
    const input = inputBacking.subarray(1, 5);
    const write = await rw.write(input, 1, 2, 4);
    eq(write.buffer, input, "write returns caller view");
    eq(text(inputBacking), "^_XY_$", "write neither detaches nor modifies backing");
    eq(await snap(), "abcdXY", "flushed positional write visible before close");
    await rw.write(bytes("!"));
    eq(await snap(), "ab!dXY", "positional write did not move cursor");
    const seen = new Uint8Array(1);
    await ro.read(seen, 0, 1, 4);
    eq(text(seen), "X", "positional read");
    await ro.read(seen);
    eq(text(seen), "a", "independent read cursor");
    await fs.truncate("/nested/file", 1);
    eq(await snap(), "a", "path truncate borrows and flushes the live lease");
    await rw.write(bytes("q"));
    eq(await snap(), "a\0\0q", "truncate didn't clamp cursor; sparse gap is zero");
    await rw.truncate(2);
    eq((await rw.stat()).size, 2, "handle truncate flushed");
    eq((await fs.lstat("/nested/file")).isFile(), true, "path stat predicate");
    eq((await rw.read(seen)).bytesRead, 0, "EOF");
    eq((await rw.read(seen, 9, 0, 0)).bytesRead, 0, "zero read touches no byte");
    eq((await rw.write(new Uint8Array(0))).bytesWritten, 0, "zero write");
    await rw.sync();
    await rw.datasync();

    const app = await fs.open("/nested/file", "a+");
    const wo = await fs.open("/nested/file", "a");
    await errno("EBADF", () => wo.read(seen));
    await Promise.all([app.write(bytes("A"), 0, 1, 0), wo.write(bytes("B"))]);
    eq(await snap(), "a\0AB", "append chooses EOF in FIFO order even with explicit position");
    await app.read(seen);
    eq(text(seen), "B", "append updated its own cursor to end of its write");
    await Promise.all([app.close(), wo.close(), rw.close(), rw.close()]);
    await errno("EBADF", () => rw.stat());
    await errno("EBUSY", () => peer.open("/file")); // one read-only reference remains
    await ro.close();
    await (await peer.open("/file")).close();
    await peer.truncate("/file", 3);
    await (await fs.open("/nested/file")).close(); // temporary path lease was released

    const closing = await fs.open("/nested/other");
    const backlog = Array.from({ length: 16 }, () => fs.stat("/nested/file"));
    await Promise.all([closing.close(), ...backlog]);
    await (await peer.open("/other")).close(); // close is not dropped on overload

    const big = new Uint8Array(1024 * 1024 + 19).fill(9);
    big[big.length - 1] = 7;
    const chunked = await fs.open("/chunks", "w+");
    try {
      await chunked.write(big, 0, big.length + 1);
      throw new Error("invalid large request was clipped before validation");
    } catch (error) {
      eq(error instanceof RangeError, true, "invalid whole range");
      eq(error.code, "ERR_OUT_OF_RANGE", "range error code");
    }
    eq((await chunked.write(big)).bytesWritten, 1024 * 1024, "bounded write");
    eq((await chunked.write(big, 1024 * 1024)).bytesWritten, 19, "remaining implicit write");
    const dest = new Uint8Array(big.length).fill(3);
    eq((await chunked.read(dest, 0, dest.length, 0)).bytesRead, 1024 * 1024, "bounded read");
    eq(dest[dest.length - 1], 3, "short read leaves tail unchanged");
    eq((await chunked.read(dest, 1024 * 1024, 19, 1024 * 1024)).bytesRead, 19, "read tail");
    eq(dest[dest.length - 1], 7, "tail byte");
    await chunked.close();
    await fs.writeFile("/persist", big);
    eq((await fs.readFile("/persist"))[big.length - 1], 7, "loopback pumps short writes");

    // One operation beyond the window is rejected without a mutation. Dispose has
    // reserved admission, waits for posted writes, and includes unopened-to-client fds.
    const leak = await fs.open("/nested/file", "a");
    const unreturned = fs.open("/nested/other");
    const writes = Array.from({ length: 15 }, () => leak.write(bytes("d")));
    const excess = errno("EAGAIN", () => leak.write(bytes("!")));
    const dispose = fs.dispose();
    eq(fs.dispose(), dispose, "dispose promise is idempotent");
    await Promise.all([dispose, excess, ...writes]);
    await errno("EBADF", () => fs.open("/nested/file"));
    await errno("EBADF", () => leak.write(bytes("!")));
    await errno("EBADF", async () => (await unreturned).stat());
    await (await peer.open("/file")).close();
    eq(await snap(), "a\0A" + "d".repeat(15), "dispose drained posted bytes before release");
    await peer.unlink("/file");
    await peer.unlink("/other");
    await peer.dispose();
  });

  await page.reload();
  await helpers(page);
  await page.evaluate(async () => {
    const { createOpfsAccess, eq } = accessTest;
    const fs = await createOpfsAccess();
    const stored = await fs.readFile("/access/persist");
    eq(stored.length, 1024 * 1024 + 19, "reload persisted full size");
    eq(stored[stored.length - 1], 7, "reload persisted tail");
    await fs.dispose();
  });
  console.log("OPFS access browser integration passed");
  await faults(page);
}

async function faults(page) {
  await page.evaluate(async () => {
    const { createOpfsAccess, createOpfs, bytes, text, eq, errno } = accessTest;
    const root = await navigator.storage.getDirectory();
    const scoped = await root.getDirectoryHandle("faults", { create: true });
    const worker = (fault) =>
      createOpfsAccess(scoped, { workerURL: `/fault-worker.mjs?fault=${fault}` });
    const seed = await createOpfs(scoped);
    const peer = await createOpfsAccess(scoped);
    globalThis.accessFault = { worker, seed, peer, scoped };

    const unsupported = await errno("ENOTSUP", () => worker("unsupported"));
    eq(unsupported.message.includes("dedicated worker"), true, "actionable support error");
    await errno("EIO", () => createOpfsAccess(scoped, { workerURL: "/missing-worker.mjs" }));
    await errno("EIO", () => createOpfsAccess(() => {})); // postMessage DataCloneError
    const noStream = await worker("no-stream");
    await noStream.writeFile("/native-only", "sync handles do not need createWritable");
    await noStream.dispose();

    await seed.writeFile("/file", "abc");
    const fs = await worker("flush");
    const h = await fs.open("/file", "r+");
    const failure = await errno("EDQUOT", () => h.write(bytes("X")));
    eq(failure.syscall, "write", "syscall survives RPC");
    eq(failure.path, "/file", "path survives RPC");
    await h.sync();
    const out = new Uint8Array(1);
    await h.read(out);
    eq(text(out), "X", "in-place bytes changed; failed flush left cursor alone");
    await fs.dispose();

    for (const syscall of ["open", "truncate"]) {
      const faulty = await worker("flush");
      await errno("EDQUOT", () =>
        syscall === "open" ? faulty.open("/file", "w") : faulty.truncate("/file", 0),
      );
      await (await peer.open("/file")).close(); // lease released before dispose
      await peer.unlink("/file"); // failed open left no pin
      await seed.writeFile("/file", "abc");
      await faulty.dispose();
    }

    const short = await worker("short");
    const handle = await short.open("/file", "r+");
    await errno("EIO", () => handle.write(bytes("!")));
    eq((await handle.write(bytes("1234"))).bytesWritten, 2, "actual short native write");
    await handle.write(bytes("3"));
    const dest = bytes(".....");
    eq((await handle.read(dest, 1, 3, 0)).bytesRead, 2, "actual short native read");
    eq(text(dest), ".12..", "only the actual native count was copied");
    await short.dispose();
    eq(text(await peer.readFile("/file")), "123", "cursor advanced by actual written count");

    const brokenClose = await worker("close");
    await brokenClose.open("/file");
    await brokenClose.open("/native-only");
    const events = new BroadcastChannel("opfs-test-close");
    let closes = 0;
    const bothClosed = new Promise((resolve) => {
      events.onmessage = () => {
        if (++closes === 2) resolve();
      };
    });
    await errno("EIO", () => brokenClose.dispose());
    await bothClosed;
    events.close();

    const crashed = await worker("crash");
    const crashHandle = await crashed.open("/file");
    await Promise.all([
      errno("EIO", () => crashHandle.read(out)),
      errno("EIO", () => crashed.stat("/file")),
    ]);
    await errno("EIO", () => crashed.open("/file"));
    await crashed.dispose();
  });

  // Exercise the actual default watchdog with a controllable page clock. Workers
  // stay on the real clock; use a side channel to confirm the dropped mutation ran.
  await page.clock.install();
  await page.evaluate(() => {
    const { errno } = accessTest;
    globalThis.pendingFault = errno("EIO", () => accessFault.worker("silent"));
  });
  await page.clock.fastForward(31_000);
  await page.evaluate(async () => {
    const { eq, errno, bytes } = accessTest;
    const { worker, seed } = accessFault;
    eq((await pendingFault).message.includes("no init reply"), true, "startup watchdog fired");
    await seed.writeFile("/lost", "base");
    const fs = await worker("lost-write");
    const fd = await fs.open("/lost", "a");
    const signal = new BroadcastChannel("opfs-test-lost");
    const ran = new Promise((resolve) => {
      signal.onmessage = ({ data }) => resolve(data);
    });
    globalThis.pendingFault = errno("EIO", () => fd.write(bytes("!")));
    eq(await ran, true, "acknowledgment of an applied mutation was dropped");
    signal.close();
  });
  await page.clock.fastForward(31_000);
  await page.evaluate(async () => {
    const { eq, errno, text } = accessTest;
    const { worker, seed, peer } = accessFault;
    eq((await pendingFault).message.includes("may have taken effect"), true, "unknown outcome");
    eq(text(await seed.readFile("/lost")), "base!", "lost append was never replayed");
    const reopen = async (path) => {
      // After forced termination the UA, not the driver, releases native locks.
      for (let i = 0; ; ++i) {
        try {
          return await peer.open(path);
        } catch (error) {
          if (error.code !== "EBUSY" || i === 49) throw error;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    };
    await (await reopen("/file")).close();
    await (await reopen("/lost")).close();
    await peer.unlink("/lost"); // no stranded Web Lock pin
    const missing = await worker("lost-write");
    const h = await missing.open("/file", "a");
    const outcomes = await Promise.all([
      errno("EIO", () => h.write(new Uint8Array([3]))),
      errno("EIO", () => missing.dispose()),
    ]);
    eq(
      outcomes[1].message.includes("earlier replies missing"),
      true,
      "dispose cannot orphan a missing reply",
    );
    const fs = await worker("lost-dispose");
    await fs.open("/file");
    const signal = new BroadcastChannel("opfs-test-lost");
    const ran = new Promise((resolve) => {
      signal.onmessage = ({ data }) => resolve(data);
    });
    globalThis.pendingFault = errno("EIO", () => fs.dispose());
    eq(await ran, true, "dispose processed but reply lost");
    signal.close();
    await errno("EBADF", () => fs.stat("/file"));
  });
  await page.clock.fastForward(31_000);
  await page.evaluate(async () => {
    const { eq } = accessTest;
    eq((await pendingFault).message.includes("no dispose reply"), true, "dispose watchdog fired");
    await accessFault.peer.unlink("/file");
    await accessFault.peer.dispose();
  });
  console.log("OPFS access worker fault tests passed");
}
