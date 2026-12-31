import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { lstat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { assertPrivateStorage, protectNewStorage } from "../../src/platform/private-storage";

export const windows = process.platform === "win32";

/** Why a test cannot run on Windows. A new reason belongs here, so every skip states a known one. */
export const posixReasons = {
  shellScript: "Timber cannot start a fake program that is a #!/bin/sh script on Windows",
  fileName: "Windows does not allow the control characters in this test's file names",
  fileMode: "Windows has no owner, group and other permission bits; windows*.test.ts cover its access lists",
  symlink: "this account may not create symbolic links; Windows allows it for administrators and developer mode",
  terminal: "the test drives a POSIX pseudo-terminal or checks its exact output",
  signal: "Windows has no POSIX signals or process groups",
  posixShell: "the test runs a POSIX shell or a tool that Windows does not have",
  editorTerminal: "Timber does not open editor terminals on Windows",
  openFolder: "Windows refuses to move or remove a folder that a running program uses",
  notDirectory: "Windows reports a path below a file as missing, not as a wrong path",
} as const;
export type PosixReason = keyof typeof posixReasons;

let links: boolean | undefined;
/** Whether this account may link to a file. Links to a folder always work: `symlink(target, path, "junction")`. */
export function canLink(): boolean {
  if (!windows) return true;
  if (links !== undefined) return links;
  const directory = mkdtempSync(join(tmpdir(), "timber-link-"));
  try { symlinkSync(directory, join(directory, "link"), "dir"); links = true; }
  catch { links = false; }
  finally { rmSync(directory, { recursive: true, force: true }); }
  return links;
}

const applies = (reason: PosixReason): boolean => {
  if (!(reason in posixReasons)) throw new Error(`Unknown reason: ${reason}`);
  return reason === "symlink" ? canLink() : !windows;
};

/**
 * A test that does not run on Windows, with the reason. When a whole file is like that, list the
 * file in tests/platforms.ts instead, so that it is not even loaded.
 */
export const posixTest = (reason: PosixReason): typeof test => test.skipIf(!applies(reason)) as typeof test;

/** The same for some rows of `test.each`: `[...rows, ...posixRows("fileMode", [row])]`. */
export const posixRows = <const T>(reason: PosixReason, rows: readonly T[]): readonly T[] => applies(reason) ? rows : [];

/** Git prints C:/dir/file on Windows, where Node and Timber use C:\\dir\\file. */
export const nativePath = (path: string): string => windows ? path.replaceAll("/", sep) : path;

const printsPath = new Set(["--absolute-git-dir", "--git-common-dir", "--git-dir", "--git-path", "--show-toplevel"]);

/** Git output with its absolute paths in this system's form, so that tests compare one form. */
export function nativeOutput(args: readonly string[], output: string): string {
  if (!windows) return output;
  if (args[0] === "rev-parse" && args.some(arg => printsPath.has(arg))) return nativePath(output);
  if (args[0] === "worktree" && args[1] === "list") {
    return output.replace(/(^|\0|\n)(worktree )?([A-Za-z]:\/[^\0\n]*)/gu, (_all, start: string, key = "", path: string) => start + key + nativePath(path));
  }
  return output;
}

/** An odd file name as it is, or on Windows without the characters that Windows does not allow. */
export const portableName = (name: string): string => windows ? name.replace(/[\u0000-\u001f"*/:<>?\\|]/gu, "-") : name;

/** How Timber quotes a plain value in a command it prints: for PowerShell on Windows, for sh elsewhere. */
export const quoted = (value: string): string => `'${value.replaceAll("'", windows ? "''" : "'\\''")}'`;

/** Inside double quotes in a hook: the folder it runs in, as Timber writes it. Git's sh prints /c/dir on Windows. */
export const hookDirectory = windows ? '$(cygpath -w "$PWD")' : "$PWD";

/** Storage that only the person can use: mode 0600 or 0700, or on Windows a private access list. */
export async function expectPrivate(path: string): Promise<void> {
  const info = await lstat(path);
  if (windows) await assertPrivateStorage(path, info, info.isDirectory());
  else expect(info.mode & 0o777).toBe(info.isDirectory() ? 0o700 : 0o600);
}

/** The permission bits of a file outside private storage; Windows has none. */
export async function expectMode(path: string, mode: number): Promise<void> {
  if (!windows) expect((await lstat(path)).mode & 0o777).toBe(mode);
}

/** On Windows, make files and folders that a test wrote itself private, as Timber makes its own. */
export async function makePrivate(...paths: string[]): Promise<void> {
  for (const path of paths) await protectNewStorage(path);
}

/** Remove a test's folder. Windows refuses while a program that was just stopped still has it open. */
export async function removeDirectory(path: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { return await rm(path, { recursive: true, force: true }); }
    catch (error) {
      if (!windows || attempt === 50 || !["EBUSY", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await Bun.sleep(100);
    }
  }
}
