import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { safeDisplay, shellQuoteForDisplay } from "../display";
import { assertWindowsPrivateAcl, protectWindowsPath } from "./windows-acl";

const windowsStorageMessage = "Cannot establish private Windows storage. Use an NTFS directory owned by your account with access limited to you, SYSTEM and Administrators; inspect its ACL privately before retrying.";

async function withStorageMessage(action: Promise<void>): Promise<void> {
  try { await action; }
  catch (error) { throw new Error(`${windowsStorageMessage} ${(error as Error).message}`); }
}

/** Never weaken POSIX permissions to accommodate Windows mode emulation. */
export async function assertPrivateStorage(path: string, info: Stats, directory: boolean): Promise<void> {
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) {
    throw new Error("Private storage must be a regular file or directory, never a link.");
  }
  if (process.platform === "win32") await withStorageMessage(assertWindowsPrivateAcl(path));
  else if ((info.mode & 0o077) !== 0) throw new Error("Private storage permissions must exclude other users.");
}

/** Only call for a new, empty, exclusively created object before writing bytes. */
export async function protectNewStorage(path: string): Promise<void> {
  if (process.platform === "win32") await withStorageMessage(protectWindowsPath(path));
}

async function createStorageDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
    await protectNewStorage(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export async function privateDirectory(path: string): Promise<void> {
  await createStorageDirectory(path);
  await assertPrivateStorage(path, await lstat(path), true);
}

/** A refused Timber folder. The message names it, so callers must not replace it with a general one. */
export class PrivateFolderError extends Error {}

interface PrivateFolderOptions {
  /** Create the folder first when it is missing; otherwise a missing folder throws ENOENT. */
  create?: boolean;
  notify?: (message: string) => void;
}

function unsafeFolder(path: string, reason: string): PrivateFolderError {
  return new PrivateFolderError(`Unsafe Timber folder ${safeDisplay(path)}: ${reason}`);
}

/** Why a POSIX folder can never be used or repaired as it stands, or null. */
function folderRefusal(path: string, info: Stats): PrivateFolderError | null {
  if (!info.isDirectory()) return unsafeFolder(path, "it is a link or not a folder. It was left unchanged.");
  if (info.uid !== process.getuid!()) return unsafeFolder(path, "it belongs to another user. It was left unchanged; inspect it.");
  if ((info.mode & 0o022) !== 0) {
    return unsafeFolder(path, `others can write to it. Check its contents, then run: chmod 700 ${shellQuoteForDisplay(path)}`);
  }
  return null;
}

/**
 * For Timber's folders under a Git directory. A folder you own that others can only
 * read is set to 0700; links, other owners and folders others can write to are refused
 * unchanged. Windows ACLs are only checked, never changed.
 */
export async function ensurePrivateFolder(path: string, options: PrivateFolderOptions = {}): Promise<void> {
  const { create = false, notify = (message: string) => { process.stderr.write(`${message}\n`); } } = options;
  if (create) await createStorageDirectory(path);
  const info = await lstat(path);
  if (process.platform === "win32") {
    try { await assertPrivateStorage(path, info, true); }
    catch (error) { throw unsafeFolder(path, (error as Error).message); }
    return;
  }
  const refused = folderRefusal(path, info);
  if (refused) throw refused;
  if ((info.mode & 0o077) === 0) return;
  try {
    // Change the folder through a handle that cannot follow a link swapped in since the check.
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
    try {
      const refusedNow = folderRefusal(path, await handle.stat());
      if (refusedNow) throw refusedNow;
      await handle.chmod(0o700);
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof PrivateFolderError) throw error;
    throw unsafeFolder(path, `it could not be made private. Run: chmod 700 ${shellQuoteForDisplay(path)}`);
  }
  notify(`Made ${safeDisplay(path)} private (mode 0700); other users could read it.`);
}
