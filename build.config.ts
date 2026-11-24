import { defineBuildConfig } from "obuild/config";

export default defineBuildConfig({
  entries: [
    {
      type: "bundle",
      input: [
        "./src/index.ts",
        "./src/auto.ts",
        "./src/cli/index.ts",
        "./src/fuse/index.ts",
        "./src/nfs/index.ts",
        "./src/9p/index.ts",
        "./src/s3/index.ts",
        "./src/webdav/index.ts",
        "./src/drivers/memory.ts",
        "./src/drivers/node-fs.ts",
        "./src/drivers/opfs.ts",
        "./src/drivers/opfs-access.ts",
        "./src/drivers/directory-handle.ts",
        "./src/drivers/unstorage.ts",
      ],
    },
    {
      // One self-contained asset that can be hosted separately from the client.
      type: "bundle",
      input: "./src/drivers/opfs-access-worker.ts",
      dts: false,
      license: false,
    },
  ],
});
