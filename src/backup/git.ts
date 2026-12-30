import { execa } from "execa";
import { gitCommand, longPathArgs } from "../platform/git-command";

export const backupGitEnvironment = {
  GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "false", SSH_ASKPASS: "false", GCM_INTERACTIVE: "Never",
  GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true", GIT_OPTIONAL_LOCKS: "0",
};
export const disabledHooks = process.platform === "win32" ? "NUL" : "/dev/null";
/** For plumbing that reads or writes names and contents: no repository code, and objects as they are. */
const plumbing = [...longPathArgs, "--no-replace-objects", "-c", `core.hooksPath=${disabledHooks}`, "-c", "core.fsmonitor=false", "-c", "core.splitIndex=false"];
const cannotStart = "Could not start Git for backup; check the Git installation and repository access.";

/** Hooks are repository code; backup commands never run them. */
export async function backupGit(cwd: string, args: readonly string[]) {
  try {
    return await execa(gitCommand(), [...longPathArgs, "-c", `core.hooksPath=${disabledHooks}`, ...args], { cwd, stdin: "ignore", reject: false, env: backupGitEnvironment });
  } catch {
    throw new Error(cannotStart);
  }
}

/** As backupGit, with exact bytes out, optional input and untranslated warnings. */
export async function backupGitBytes(
  cwd: string, args: readonly string[], options: { input?: string | Uint8Array; env?: Record<string, string> } = {},
) {
  try {
    return await execa(gitCommand(), [...plumbing, ...args], {
      cwd, reject: false, encoding: "buffer", stripFinalNewline: false,
      env: { ...backupGitEnvironment, LC_ALL: "C", ...options.env },
      ...options.input === undefined ? { stdin: "ignore" as const } : { input: options.input },
    });
  } catch {
    throw new Error(cannotStart);
  }
}

/** A read whose output is consumed as it arrives, so large contents are never held in memory. */
export function streamBackupGit(cwd: string, args: readonly string[], input: string) {
  return execa(gitCommand(), [...plumbing, ...args], {
    cwd, input, reject: false, buffer: false, encoding: "buffer", stderr: "ignore", env: backupGitEnvironment,
  });
}
