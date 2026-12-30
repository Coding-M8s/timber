import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";

/**
 * How a `timber shell-init` function learns where to move. For `new` and `open` it sets
 * this to an empty private file, and Timber writes the worktree's path there when the
 * terminal should end in it. A value that is not an absolute path says the function is
 * loaded but wants no path, for example when a PowerShell script called it.
 */
export const SHELL_DIRECTORY_VARIABLE = "TIMBER_SHELL_DIRECTORY_FILE";

/** Read the setting and remove it, so no hook, editor, agent or other child inherits it. */
export function takeShellDirectoryFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[SHELL_DIRECTORY_VARIABLE];
  delete env[SHELL_DIRECTORY_VARIABLE];
  return value === "" ? undefined : value;
}

/** Write the path for the shell to read. Throws rather than touch anything but this user's empty file. */
export async function writeShellDirectory(file: string, directory: string, uid = process.getuid?.()): Promise<void> {
  if (!isAbsolute(file)) return;
  // Never creates it: the function that made the file may already be gone.
  const handle = await open(file, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== 0 || (uid !== undefined && info.uid !== uid)) {
      throw new Error("it is not an empty file of this user");
    }
    await handle.writeFile(directory, "utf8");
  } finally {
    await handle.close();
  }
}

/** Whether a terminal in `cwd` is already somewhere inside this worktree. */
export function isInside(cwd: string, worktree: string): boolean {
  const path = relative(worktree, cwd);
  return path === "" || (path !== ".." && !/^\.\.[\\/]/u.test(path) && !isAbsolute(path));
}
