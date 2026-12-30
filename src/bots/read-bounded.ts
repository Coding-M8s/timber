import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

/**
 * Read at most `limit + 1` bytes of a regular file, never following a symbolic
 * link. `lstat` comes first because Windows has no `O_NOFOLLOW`, and so a FIFO
 * is refused before an open that would wait for a writer.
 */
export async function readBounded(path: string, limit: number): Promise<Uint8Array | "too-large" | "not-a-file"> {
  if (!(await lstat(path)).isFile()) return "not-a-file";
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") return "not-a-file" as const;
    throw error;
  });
  if (handle === "not-a-file") return handle;
  try {
    if (!(await handle.stat()).isFile()) return "not-a-file";
    const buffer = new Uint8Array(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return length > limit ? "too-large" : buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}
