/** Node-side handle helpers. Only this entry needs host numeric `O_*` values. */
import { constants } from "node:fs";
import { type OpenFlags, parseStringFlags } from "./handle-common.ts";

export { resizeBytes, validatePosition, validateRange } from "./handle-common.ts";
export type { ByteHolder, OpenFlags } from "./handle-common.ts";

/** Parse host flags, treating the synchronous string modifier as write-through. */
export function parseOpenFlags(flags: string | number, path: string): OpenFlags {
  if (typeof flags === "string") return parseStringFlags(flags, path, flags.replace(/s/g, ""));
  const access = flags & (constants.O_RDONLY | constants.O_WRONLY | constants.O_RDWR);
  return {
    read: access === constants.O_RDONLY || access === constants.O_RDWR,
    write: access === constants.O_WRONLY || access === constants.O_RDWR,
    create: (flags & constants.O_CREAT) !== 0,
    truncate: (flags & constants.O_TRUNC) !== 0,
    append: (flags & constants.O_APPEND) !== 0,
    exclusive: (flags & constants.O_EXCL) !== 0,
  };
}
