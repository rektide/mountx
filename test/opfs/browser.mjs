#!/usr/bin/env node
// Run after `pnpm build`. The browser imports only built ESM, without Node shims.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { chromium } from "playwright-core";
import { testAccess } from "./access.mjs";

const dist = resolve("dist");
const pageHtml = `<!doctype html><meta charset="utf-8">
<script type="importmap">{"imports":{"mountx":"/dist/index.mjs","mountx/drivers/opfs":"/dist/drivers/opfs.mjs","mountx/drivers/opfs-access":"/dist/drivers/opfs-access.mjs"}}</script>`;
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(pageHtml);
      return;
    }
    if (url.pathname === "/fault-worker.mjs") {
      const fixture = await readFile(new URL("./fault-worker.mjs", import.meta.url));
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(fixture);
      return;
    }
    // Except for the explicit fixture above, only built modules are reachable.
    // The alias proves the worker can be relocated as one standalone asset.
    const asset =
      url.pathname === "/assets/access-worker.mjs"
        ? "/dist/drivers/opfs-access-worker.mjs"
        : url.pathname;
    if (!asset.startsWith("/dist/") || !asset.endsWith(".mjs")) {
      res.writeHead(404).end();
      return;
    }
    const file = resolve(dist, decodeURIComponent(asset.slice(6)));
    if (!file.startsWith(dist + sep)) {
      res.writeHead(404).end();
      return;
    }
    const bytes = await readFile(file);
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(bytes);
  } catch {
    res.writeHead(404).end();
  }
});

await new Promise((done, fail) => {
  server.once("error", fail);
  server.listen(0, "127.0.0.1", done);
});
let browser;
let context;
try {
  browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    headless: true,
  });
  context = await browser.newContext();
  const pages = await Promise.all([context.newPage(), context.newPage()]);
  const url = `http://127.0.0.1:${server.address().port}/`;
  await Promise.all(pages.map((page) => page.goto(url)));

  // A timeout makes lock regressions fail rather than hang the integration gate.
  const timeout = setTimeout(() => {
    console.error("OPFS browser test timed out (possible lock deadlock)");
    void context.close();
  }, 60_000);
  try {
    await pages[0].evaluate(async () => {
      const { createOpfs, createOpfsDriver } = await import("mountx/drivers/opfs");
      const { createLoopback, ERRNO_CODES } = await import("mountx");
      const eq = (actual, expected, label) => {
        if (actual !== expected) throw new Error(`${label}: expected ${expected}, got ${actual}`);
      };
      const errno = async (code, action) => {
        try {
          await action();
        } catch (error) {
          eq(error.code, code, `errno (${error.message})`);
          eq(error.errno, -ERRNO_CODES[code], "numeric errno");
          return;
        }
        throw new Error(`expected ${code}, operation succeeded`);
      };
      const text = (bytes) => new TextDecoder().decode(bytes);
      const bytes = (value) => new TextEncoder().encode(value);
      eq(isSecureContext, true, "loopback HTTP secure context");
      if (typeof process !== "undefined" || typeof Buffer !== "undefined") {
        throw new Error("unexpected Node globals in browser");
      }
      const nativeRoot = await navigator.storage.getDirectory();
      const root = await nativeRoot.getDirectoryHandle("integration", { create: true });
      const fs = await createOpfs(root);
      const defaultFs = await createOpfs();
      const driver = await createOpfsDriver(root);
      const wrapped = createLoopback(driver);
      const caps = fs.capabilities;
      for (const [key, expected] of Object.entries({
        durableWrites: true,
        truncate: true,
        handles: false,
        hardlinks: false,
        symlinks: false,
        permissions: false,
        atomicRename: false,
        readOnly: false,
      }))
        eq(caps[key], expected, `capabilities.${key}`);

      await fs.mkdir("/nested/deep", { recursive: true });
      await fs.writeFile("/nested/deep/file", "abcdef");
      eq(text(await wrapped.readFile("/nested/deep/file")), "abcdef", "driver factory");
      eq(text(await defaultFs.readFile("/integration/nested/deep/file")), "abcdef", "default root");
      const entries = await fs.readdir("/nested", { withFileTypes: true });
      const deep = entries.find((entry) => entry.name === "deep");
      eq(deep?.isDirectory(), true, "directory dirent");
      const fileEntry = (await fs.readdir("/nested/deep", { withFileTypes: true })).find(
        (entry) => entry.name === "file",
      );
      eq(fileEntry?.isFile(), true, "file dirent");
      eq((await fs.stat("/nested/deep/file")).size, 6, "stat size");
      eq((await fs.lstat("/nested/deep/file")).isFile(), true, "lstat file");

      // Inspect the native object before close: resolution, not close, commits.
      const nativeNested = await root.getDirectoryHandle("nested");
      const nativeDeep = await nativeNested.getDirectoryHandle("deep");
      const nativeFile = await nativeDeep.getFileHandle("file");
      const handle = await fs.open("/nested/deep/file", "r+");
      const out = new Uint8Array(2);
      await handle.read(out, 0, 2, null);
      eq(text(out), "ab", "implicit read");
      await handle.write(bytes("XY"), 0, 2, 4);
      eq(await (await nativeFile.getFile()).text(), "abcdXY", "write committed before close");
      await handle.write(bytes("!"), 0, 1, null);
      eq(await (await nativeFile.getFile()).text(), "ab!dXY", "explicit write did not move cursor");
      await handle.truncate(3);
      eq(
        await (await nativeFile.getFile()).text(),
        "ab!",
        "handle truncate committed before close",
      );
      await errno("EBUSY", () => wrapped.unlink("/nested/deep/file"));
      await handle.close();
      await errno("EBADF", () => handle.read(new Uint8Array(1), 0, 1, 0));
      await errno("EBADF", () => handle.write(bytes("x"), 0, 1, 0));
      await fs.truncate("/nested/deep/file", 2);
      eq(await (await nativeFile.getFile()).text(), "ab", "path truncate committed");

      // Quota failure at browser stream close must reject write(), retain the
      // previous bytes and leave the handle's cursor alone. Inject the failure
      // instead of filling the test runner's disk; the staging file is real.
      const updating = await fs.open("/nested/deep/file", "r+");
      const proto = FileSystemWritableFileStream.prototype;
      const saved = Object.getOwnPropertyDescriptor(proto, "close");
      try {
        proto.close = async () => {
          throw new DOMException("test quota", "QuotaExceededError");
        };
        await errno("EDQUOT", () => updating.write(bytes("X")));
      } finally {
        if (saved) Object.defineProperty(proto, "close", saved);
        else delete proto.close;
      }
      eq(await (await nativeFile.getFile()).text(), "ab", "failed commit did not publish");
      const first = new Uint8Array(1);
      await updating.read(first);
      eq(text(first), "a", "failed write did not advance cursor");
      await updating.close();

      const readOnly = await fs.open("/nested/deep/file", "r");
      await errno("EBADF", () => readOnly.write(bytes("x"), 0, 1, 0));
      await readOnly.close();
      const writeOnly = await fs.open("/nested/deep/file", "a");
      await errno("EBADF", () => writeOnly.read(new Uint8Array(1), 0, 1, 0));
      await writeOnly.write(bytes("c"), 0, 1, 0);
      await writeOnly.close();
      eq(text(await fs.readFile("/nested/deep/file")), "abc", "append ignores position");
      await errno("EEXIST", () => fs.open("/nested/deep/file", "wx"));
      await errno("ENOENT", () => fs.open("/missing", "r"));
      await errno("ENOTDIR", () => fs.stat("/nested/deep/file/child"));
      await errno("EISDIR", () => fs.unlink("/nested"));
      await errno("EINVAL", () => fs.open("/\ud800", "w"));
      await errno("ENOTSUP", () => fs.open("/nested/deep/file", 0));
      await errno("ENOSYS", () => fs.chmod("/nested/deep/file", 0o600));
      await errno("ENOSYS", () => fs.link("/nested/deep/file", "/link"));
      await errno("ENOSYS", () => fs.rename("/nested/deep/file", "/renamed"));
      await errno("ENOTEMPTY", () => fs.rmdir("/nested"));

      // Native -> driver as well as driver -> native above.
      const nativeInput = await root.getFileHandle("native", { create: true });
      const writer = await nativeInput.createWritable();
      await writer.write("native bytes");
      await writer.close();
      eq(text(await fs.readFile("/native")), "native bytes", "native file visible to driver");
      await fs.unlink("/native");
      await fs.unlink("/nested/deep/file");
      await fs.rmdir("/nested/deep");
      await fs.rmdir("/nested");
      await fs.mkdir("/shared", { recursive: true });
      await fs.writeFile("/shared/append", "");
      await fs.writeFile("/persist", "survives reload");
    });

    // Each page gets an independent module instance and overlapping root: one
    // starts at /integration, the other at /integration/shared.
    await Promise.all(
      pages.map((page, index) =>
        page.evaluate(async (index) => {
          const { createOpfs } = await import("mountx/drivers/opfs");
          let root = await navigator.storage.getDirectory();
          root = await root.getDirectoryHandle("integration");
          if (index === 1) root = await root.getDirectoryHandle("shared");
          globalThis.testFs = await createOpfs(root);
          globalThis.testPrefix = index === 0 ? "/shared" : "";
        }, index),
      ),
    );
    await pages[0].evaluate(async () => {
      globalThis.heldHandle = await testFs.open("/shared/append", "r");
    });
    try {
      const unlinkResult = await pages[1].evaluate(async () => {
        try {
          await testFs.unlink("/append");
          return "unlinked";
        } catch (error) {
          return error.code;
        }
      });
      if (unlinkResult !== "EBUSY") throw new Error(`cross-tab open unlink: ${unlinkResult}`);
    } finally {
      await pages[0].evaluate(() => heldHandle.close());
    }
    const createResults = await Promise.all(
      pages.map((page) =>
        page.evaluate(async () => {
          try {
            const h = await testFs.open(`${testPrefix}/exclusive`, "wx");
            await h.close();
            return "created";
          } catch (error) {
            return error.code;
          }
        }),
      ),
    );
    if (
      createResults.filter((result) => result === "created").length !== 1 ||
      createResults.filter((result) => result === "EEXIST").length !== 1
    ) {
      throw new Error(`exclusive create race: ${createResults.join(", ")}`);
    }
    await Promise.all(
      pages.map((page, index) =>
        page.evaluate(async (index) => {
          const h = await testFs.open(`${testPrefix}/append`, "a");
          try {
            const data = new TextEncoder().encode(index === 0 ? "A" : "B");
            for (let i = 0; i < 20; i++) await h.write(data, 0, 1, null);
          } finally {
            await h.close();
          }
        }, index),
      ),
    );
    const appended = await pages[0].evaluate(async () =>
      new TextDecoder().decode(await testFs.readFile("/shared/append")),
    );
    if (
      appended.length !== 40 ||
      [...appended].filter((c) => c === "A").length !== 20 ||
      [...appended].filter((c) => c === "B").length !== 20
    ) {
      throw new Error(`concurrent append lost data: ${appended}`);
    }
    await pages[0].reload();
    const persisted = await pages[0].evaluate(async () => {
      const { createOpfs } = await import("mountx/drivers/opfs");
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("integration");
      const fs = await createOpfs(root);
      return new TextDecoder().decode(await fs.readFile("/persist"));
    });
    if (persisted !== "survives reload") throw new Error(`reload persistence: ${persisted}`);
    console.log("OPFS stream browser integration passed");
    await testAccess(pages[0]);
  } finally {
    clearTimeout(timeout);
  }
} finally {
  await context?.close();
  await browser?.close();
  await new Promise((done) => server.close(done));
}
