import { accessSync, constants, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { executableCandidates } from "./executable";

const resolved = new Map<string, string>();

/**
 * Leading Git arguments that let one command use paths over 260 characters, which Git for
 * Windows refuses by default. Pass them to every command that removes a worktree, or that
 * reads or writes its files: without them Git only warns about such a path and leaves it
 * out, or counts it as deleted. Git configuration is never written. Empty off Windows.
 */
export const longPathArgs: readonly string[] = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Git for Windows puts `<root>\cmd\git.exe` on PATH, a wrapper that starts the real git.exe
 * under `<root>`; this returns the real one, so each call starts one process less, and any
 * other git.exe as it is. The real one sets up what the wrapper does for hooks, SSH and
 * credential helpers (HOME, PLINK_PROTOCOL and Git's folders on PATH) since Git for Windows
 * 2.30, but touches PATH only while MSYSTEM is unset or empty, so the wrapper stays otherwise.
 * Unlike the wrapper it does not read `MSYS=` from `etc\git-bash.config`, and it puts
 * `%HOME%\bin` first on PATH rather than after Git's folders.
 */
export function unwrappedGit(path: string, env: NodeJS.ProcessEnv): string {
  if (env.MSYSTEM || basename(dirname(path)).toLowerCase() !== "cmd") return path;
  const root = dirname(dirname(path));
  // ucrt64 first: such an install may keep a mingw64\bin\git.exe that only warns and forwards.
  return ["ucrt64", "clangarm64", "mingw64", "mingw32"].map(system => join(root, system, "bin", "git.exe")).find(isProgram) ?? path;
}

function findGitExe(env: NodeJS.ProcessEnv): string | null {
  // Only a native git.exe: Windows cannot spawn git.cmd or an extensionless script directly.
  const found = executableCandidates("git.exe", env, "win32").find(isProgram);
  return found === undefined ? null : unwrappedGit(found, env);
}

/**
 * The program to spawn for Git. On Windows, the full path of the first git.exe on PATH, or of
 * the real one behind it (see unwrappedGit), looked up once per PATH value and MSYSTEM state,
 * so each call skips the per-spawn PATH search. Elsewhere, and when no git.exe is found, plain
 * "git", so a missing Git fails exactly as before.
 */
export function gitCommand(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform !== "win32") return "git";
  const key = `${env.MSYSTEM ? "msys" : ""}\0${env.PATH ?? ""}`;
  let command = resolved.get(key);
  if (command === undefined) {
    command = findGitExe(env) ?? "git";
    resolved.set(key, command);
  }
  return command;
}
