/**
 * A picker-free oracle for adapter decisions, not for native browser behavior.
 * The fake supplies named entries, injectable grants and a staged-write barrier.
 * It never accesses disk or silently enforces a permission on the driver's behalf.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDirectoryHandle,
  createDirectoryHandleDriver,
} from "../src/drivers/directory-handle.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);
const dom = (name: string) => new DOMException(name, name);

class FakeFile {
  readonly kind = "file";
  data: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  beforeClose?: () => Promise<void>;
  aborted = 0;
  streams = 0;
  constructor(readonly name: string) {}

  async getFile() {
    return new File([this.data], this.name, { lastModified: 12345 });
  }

  async createWritable({ keepExistingData }: { keepExistingData: boolean }) {
    this.streams++;
    let draft = keepExistingData ? this.data.slice() : new Uint8Array(0);
    function resize(size: number) {
      const next = new Uint8Array(size);
      next.set(draft.subarray(0, size));
      draft = next;
    }
    return {
      async write({ position, data }: { position: number; data: Uint8Array }) {
        if (position + data.length > draft.length) resize(position + data.length);
        draft.set(data, position);
      },
      async truncate(size: number) {
        resize(size);
      },
      close: async () => {
        await this.beforeClose?.();
        this.data = draft;
      },
      abort: async () => {
        this.aborted++;
      },
    };
  }
}

class FakeDirectory {
  readonly kind = "directory";
  readonly entries = new Map<string, FakeDirectory | FakeFile>();
  readonly traversed: string[] = [];
  readonly grants: Record<"read" | "readwrite", PermissionState> = {
    read: "granted",
    readwrite: "granted",
  };
  readonly requestPermission = vi.fn(() => {
    throw new Error("unexpected permission request");
  });
  constructor(readonly name: string) {}

  async queryPermission({ mode }: { mode: keyof FakeDirectory["grants"] }) {
    return this.grants[mode];
  }

  key(name: string): string {
    this.traversed.push(name);
    if (name === "." || name === ".." || !name || /[/\\\0]/u.test(name)) {
      throw new Error(`not a segment: ${name}`);
    }
    return name.toLowerCase(); // explicitly model one kind of host alias
  }

  async getDirectoryHandle(name: string, options?: { create: boolean }) {
    const key = this.key(name);
    let child = this.entries.get(key);
    if (!child && options?.create) this.entries.set(key, (child = new FakeDirectory(name)));
    if (!child) throw dom("NotFoundError");
    if (child.kind !== "directory") throw dom("TypeMismatchError");
    return child;
  }

  async getFileHandle(name: string, options?: { create: boolean }) {
    const key = this.key(name);
    let child = this.entries.get(key);
    if (!child && options?.create) this.entries.set(key, (child = new FakeFile(name)));
    if (!child) throw dom("NotFoundError");
    if (child.kind !== "file") throw dom("TypeMismatchError");
    return child;
  }

  async removeEntry(name: string) {
    const key = this.key(name);
    const child = this.entries.get(key);
    if (child?.kind === "directory" && child.entries.size) throw dom("InvalidModificationError");
    if (!this.entries.delete(key)) throw dom("NotFoundError");
  }

  async *values() {
    yield* this.entries.values();
  }
}

const asRoot = (handle: unknown) => handle as FileSystemDirectoryHandle;

describe("picked directory driver (fake File System Access handles)", () => {
  const unexpected = () => {
    throw new Error("must not use OPFS or a picker");
  };
  const getDirectory = vi.fn(unexpected);
  const picker = vi.fn(unexpected);

  beforeEach(() => {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("FileSystemFileHandle", FakeFile);
    vi.stubGlobal("FileSystemDirectoryHandle", FakeDirectory);
    vi.stubGlobal("showDirectoryPicker", picker);
    vi.stubGlobal("navigator", { storage: { getDirectory } }); // deliberately no Web Locks
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("requires an explicit directory and browser support, without discovery, I/O or a prompt", async () => {
    const root = new FakeDirectory("picked");
    const query = vi.spyOn(root, "queryPermission");
    const list = vi.spyOn(root, "values");
    const fs = await createDirectoryHandle(asRoot(root));
    expect(fs.capabilities).toMatchObject({
      readOnly: false,
      handles: false,
      caseSensitive: false,
      durableWrites: true,
      truncate: true,
      atomicRename: false,
      symlinks: false,
      hardlinks: false,
      permissions: false,
      times: false,
      statfs: false,
    });
    expect(query).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(root.traversed).toEqual([]);
    expect(root.requestPermission).not.toHaveBeenCalled();
    for (const invalid of [
      undefined,
      null,
      "/absolute/path",
      new FakeFile("leaf"),
      { kind: "directory" },
    ]) {
      await expect(createDirectoryHandle(asRoot(invalid))).rejects.toMatchObject({
        code: "EINVAL",
      });
    }
    vi.stubGlobal("FileSystemFileHandle", class {});
    await expect(createDirectoryHandle(asRoot(root))).rejects.toMatchObject({ code: "ENOTSUP" });
    vi.stubGlobal("FileSystemFileHandle", FakeFile);
    vi.stubGlobal("isSecureContext", false);
    await expect(createDirectoryHandle(asRoot(root))).rejects.toMatchObject({ code: "ENOTSUP" });
    expect(getDirectory).not.toHaveBeenCalled();
    expect(picker).not.toHaveBeenCalled();
  });

  it("checks read and write grants separately and rechecks open handles after revocation", async () => {
    const root = new FakeDirectory("picked");
    const file = await root.getFileHandle("item", { create: true });
    file.data = bytes("before");
    root.grants.readwrite = "prompt";
    const fs = await createDirectoryHandle(asRoot(root));
    expect(text(await fs.readFile("/item"))).toBe("before");
    const r = await fs.open("/item", "r");
    try {
      await expect(r.write(bytes("no"))).rejects.toMatchObject({ code: "EBADF" });
    } finally {
      await r.close();
    }
    for (const flags of ["r+", "a", "a+", "w", "w+"]) {
      await expect(fs.open("/item", flags)).rejects.toMatchObject({
        code: "EACCES",
        syscall: "open",
      });
    }
    await expect(fs.open("/new", "wx")).rejects.toMatchObject({ code: "EACCES" });
    await expect(fs.mkdir("/new", { recursive: true })).rejects.toMatchObject({ code: "EACCES" });
    await expect(fs.truncate("/item", 1)).rejects.toMatchObject({ code: "EACCES" });
    await expect(fs.unlink("/item")).rejects.toMatchObject({ code: "EACCES" });
    await expect(fs.rmdir("/empty")).rejects.toMatchObject({ code: "EACCES" });
    expect(file.streams).toBe(0);
    expect([...root.entries.keys()]).toEqual(["item"]);

    root.grants.readwrite = "granted";
    const h = await fs.open("/item", "r+");
    try {
      root.grants.readwrite = "denied";
      await expect(h.write(bytes("no"))).rejects.toMatchObject({ code: "EACCES" });
      await expect(h.truncate(1)).rejects.toMatchObject({ code: "EACCES" });
      expect((await h.stat()).size).toBe(6);
      root.grants.read = "prompt";
      await expect(h.read(new Uint8Array(1))).rejects.toMatchObject({ code: "EACCES" });
      await expect(fs.stat("/")).rejects.toMatchObject({ code: "EACCES" });
      await expect(fs.readdir("/", { withFileTypes: true })).rejects.toMatchObject({
        code: "EACCES",
      });
    } finally {
      await h.close(); // cleanup cannot require a grant
      await h.close();
    }
    expect(root.requestPermission).not.toHaveBeenCalled();
    expect(file.streams).toBe(0);
    root.grants.read = root.grants.readwrite = "granted";
    await fs.unlink("/item");
  });

  it("normalizes even direct driver paths and only walks single names below the supplied root", async () => {
    const parent = new FakeDirectory("parent");
    const root = await parent.getDirectoryHandle("picked", { create: true });
    await parent.getFileHandle("outside", { create: true });
    const driver = await createDirectoryHandleDriver(asRoot(root));
    await expect(driver.stat("/../../outside")).rejects.toMatchObject({
      code: "ENOENT",
      path: "/outside",
    });
    await expect(
      driver.mkdir?.("/../../scratch//out/.././nested", { recursive: true }),
    ).resolves.toBe("/scratch");
    expect((await driver.stat("/scratch/nested")).isDirectory()).toBe(true);
    expect(
      (await driver.readdir("/scratch", { withFileTypes: true })).map((d) => [
        d.name,
        d.parentPath,
      ]),
    ).toEqual([["nested", "/scratch"]]);
    await expect(driver.stat("/..\\outside")).rejects.toMatchObject({ code: "EINVAL" });
    await expect(driver.stat("/\0")).rejects.toMatchObject({ code: "EINVAL" });
    await expect(driver.stat("/\uD800")).rejects.toMatchObject({ code: "EINVAL" });
    expect(new Set(root.traversed)).toEqual(new Set(["outside", "scratch"]));
    expect(parent.traversed).toEqual(["picked", "outside"]);
    await expect(driver.rmdir?.("/scratch")).rejects.toMatchObject({ code: "ENOTEMPTY" });
    await expect(driver.rmdir?.("/../")).rejects.toMatchObject({ code: "EBUSY" });
    await expect(driver.mkdir?.("/scratch")).rejects.toMatchObject({ code: "EEXIST" });
    await expect(driver.unlink?.("/scratch")).rejects.toMatchObject({ code: "EISDIR" });
    await driver.rmdir?.("/scratch/nested");
    await driver.rmdir?.("/scratch");
    expect(root.entries.size).toBe(0);
  });

  it("implements stream flags, cursor/sparse writes, truncate and publication before logical close", async () => {
    const root = new FakeDirectory("picked");
    const fs = await createDirectoryHandle(asRoot(root));
    await expect(fs.open("/item", 2)).rejects.toMatchObject({ code: "ENOTSUP" });
    await expect(fs.open("/item", "?+")).rejects.toMatchObject({ code: "EINVAL" });
    await expect(fs.open("/item", "r+")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.open("/", "w")).rejects.toMatchObject({ code: "EISDIR" });
    await expect(fs.rename("/item", "/other")).rejects.toMatchObject({ code: "ENOSYS" });
    const h = await fs.open("/item", "wx+");
    try {
      const native = await root.getFileHandle("item");
      await h.write(bytes("zabz"), 1, 2);
      await h.write(bytes("x"), 0, 1, 4);
      expect(await (await native.getFile()).text()).toBe("ab\0\0x");
      const dst = new Uint8Array(3);
      expect((await h.read(dst, 1, 1)).bytesRead).toBe(1);
      expect([...dst]).toEqual([0, 0, 0]); // positional write did not move the cursor
      expect((await h.read(dst, 0, 1, 0)).bytesRead).toBe(1);
      expect(text(dst.subarray(0, 1))).toBe("a");
      await h.truncate(1);
      expect(await (await native.getFile()).text()).toBe("a");
      expect(await h.stat()).toMatchObject({ size: 1, mtimeMs: 12345, ino: 0 });
    } finally {
      await h.close();
    }
    await expect(h.stat()).rejects.toMatchObject({ code: "EBADF" });
    await expect(fs.open("/item", "ax")).rejects.toMatchObject({ code: "EEXIST" });
    const append = await fs.open("/item", "a");
    try {
      await expect(append.read(new Uint8Array(1))).rejects.toMatchObject({ code: "EBADF" });
      await append.write(bytes("b"), 0, 1, 0); // append ignores explicit offset for writes
    } finally {
      await append.close();
    }
    expect(text(await fs.readFile("/item"))).toBe("ab");
    await fs.truncate("/item", 4);
    expect(text(await fs.readFile("/item"))).toBe("ab\0\0");
    await (await fs.open("/item", "w+")).close();
    expect((await fs.lstat("/item")).size).toBe(0);
    await fs.writeFile("/item", "whole file");
    expect(text(await fs.readFile("/item"))).toBe("whole file");
    await expect(fs.stat("/item/leaf")).rejects.toMatchObject({ code: "ENOTDIR" });
    expect([...root.entries.keys()]).toEqual(["item"]);
  });

  it("serializes staged commits and fences removals across aliases, overlapping roots and other roots", async () => {
    const root = new FakeDirectory("root");
    const subtree = await root.getDirectoryHandle("picked", { create: true });
    const other = new FakeDirectory("picked");
    const outer = await createDirectoryHandle(asRoot(root));
    const inner = await createDirectoryHandle(asRoot(subtree));
    const unrelated = await createDirectoryHandle(asRoot(other));
    await unrelated.writeFile("/item", "unrelated");
    const one = await outer.open("/picked/Item", "a+");
    const two = await inner.open("/item", "a+");
    try {
      const native = await subtree.getFileHandle("Item");
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      native.beforeClose = async () => {
        entered.resolve();
        await release.promise;
      };
      const write1 = one.write(bytes("1"));
      const write2 = two.write(bytes("2"));
      try {
        await entered.promise;
        expect(await (await native.getFile()).text()).toBe("");
        expect(native.streams).toBe(1);
      } finally {
        release.resolve();
        await Promise.all([write1, write2]);
      }
      expect(await (await native.getFile()).text()).toBe("12");
      await expect(outer.unlink("/PICKED/ITEM")).rejects.toMatchObject({ code: "EBUSY" });
      await expect(unrelated.unlink("/item")).rejects.toMatchObject({ code: "EBUSY" });
      expect(text(await unrelated.readFile("/ITEM"))).toBe("unrelated");
    } finally {
      await two.close();
      await one.close();
    }
    await Promise.all([inner.unlink("/ITEM"), unrelated.unlink("/item")]);

    const directory = await inner.open("/", "r");
    try {
      await expect(outer.rmdir("/PICKED")).rejects.toMatchObject({ code: "EBUSY" });
    } finally {
      await directory.close();
    }
    await outer.rmdir("/PICKED");
  });

  it("reports native denial during commit, aborts staging and does not advance a failed write's cursor", async () => {
    const root = new FakeDirectory("picked");
    const fs = await createDirectoryHandle(asRoot(root));
    await fs.writeFile("/item", "before");
    const native = await root.getFileHandle("item");
    const h = await fs.open("/item", "r+");
    try {
      native.beforeClose = async () => {
        throw dom("NotAllowedError");
      };
      await expect(h.write(bytes("after"))).rejects.toMatchObject({
        code: "EACCES",
        syscall: "write",
        path: "/item",
      });
      expect(native.aborted).toBe(1);
      expect(await (await native.getFile()).text()).toBe("before");
      native.beforeClose = undefined;
      await h.write(bytes("A"));
      expect(await (await native.getFile()).text()).toBe("Aefore");
      vi.spyOn(native, "getFile").mockRejectedValueOnce(dom("SecurityError"));
      await expect(h.read(new Uint8Array(1))).rejects.toMatchObject({
        code: "EACCES",
        syscall: "read",
      });
    } finally {
      await h.close();
    }
  });
});
