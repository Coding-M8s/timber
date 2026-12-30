import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { FormattedError, safeDisplay } from "./display";
import { setupRetryCommand } from "./hooks";
import { gitCommand } from "./platform/git-command";
import { samePath } from "./platform/paths";
import type { CommandIO } from "./services";
import type { RepositoryConfig, RepositoryContext, Worktree } from "./types";

/** Some chosen files could not be copied. Names them; each caller adds how to retry. */
export class CopyIgnoredFailure extends Error {}

async function git(cwd: string, args: readonly string[], input?: string) {
  return execa(gitCommand(), [...args], {
    cwd, reject: false, stripFinalNewline: false,
    ...(input === undefined ? { stdin: "ignore" as const } : { input }),
    // Patterns carry their own pathspec magic, which a literal-pathspec environment would switch off.
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "0" },
  });
}

/** Untracked files Git ignores in the primary checkout. Git does not enter links or nested repositories. */
async function ignoredMatches(root: string, pattern: string): Promise<string[]> {
  const result = await git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", `:(glob)${pattern}`]);
  if (result.exitCode !== 0) throw new CopyIgnoredFailure("Could not list ignored files in the primary checkout.");
  // A trailing slash is a nested repository or worktree, not a file.
  return result.stdout.split("\0").filter(name => name !== "" && !name.endsWith("/"));
}

async function statOrMissing(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Why the source must not be read, or null. A link anywhere on its path could leave the repository. */
async function sourceRefusal(root: string, parts: readonly string[]): Promise<string | null> {
  for (let index = 0; index < parts.length; index++) {
    const info = await lstat(join(root, ...parts.slice(0, index + 1)));
    if (info.isSymbolicLink()) return "it is a link or inside one";
    if (index === parts.length - 1 && !info.isFile()) return "it is not a regular file";
  }
  return null;
}

/** "exists" leaves the file alone; a refusal means writing there could leave the worktree. */
async function destinationState(root: string, parts: readonly string[]): Promise<"missing" | "exists" | "refused"> {
  for (let index = 0; index < parts.length; index++) {
    const info = await statOrMissing(join(root, ...parts.slice(0, index + 1)));
    if (info === null) return "missing";
    if (index < parts.length - 1 && !info.isDirectory()) return "refused";
  }
  return "exists";
}

/** Create missing parent folders with their source folder's permissions. */
async function createParents(source: string, destination: string, parts: readonly string[]): Promise<void> {
  for (let index = 1; index < parts.length; index++) {
    const folder = parts.slice(0, index);
    const mode = ((await lstat(join(source, ...folder))).mode & 0o777) | 0o700;
    try { await mkdir(join(destination, ...folder), { mode }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    await chmod(join(destination, ...folder), mode);
  }
}

/** Never replaces a file, and removes its own partial copy so a retry can make a whole one. */
async function copyNewFile(source: string, destination: string): Promise<boolean> {
  const reader = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await reader.stat();
    let writer: Awaited<ReturnType<typeof open>>;
    try { writer = await open(destination, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    let complete = false;
    try {
      const buffer = Buffer.alloc(64 * 1024);
      for (;;) {
        const { bytesRead } = await reader.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        for (let written = 0; written < bytesRead;) {
          written += (await writer.write(buffer, written, bytesRead - written)).bytesWritten;
        }
      }
      await writer.chmod(info.mode & 0o777);
      await writer.close();
      complete = true;
    } finally {
      if (!complete) {
        await writer.close().catch(() => {});
        await rm(destination, { force: true });
      }
    }
    return true;
  } finally {
    await reader.close();
  }
}

/** Each matching file once; a pattern that matches nothing is a note. */
async function matchingFiles(root: string, patterns: readonly string[], io: CommandIO): Promise<Set<string>> {
  const names = new Set<string>();
  for (const pattern of patterns) {
    const matches = await ignoredMatches(root, pattern);
    if (matches.length === 0) io.stdout(`No ignored file matches ${safeDisplay(pattern)}\n`);
    for (const name of matches) names.add(name);
  }
  return names;
}

/** The names Git ignores in the worktree. The new branch may have other rules; an unignored file could be committed. */
async function ignoredThere(worktree: string, names: readonly string[]): Promise<Set<string>> {
  if (names.length === 0) return new Set();
  const result = await git(worktree, ["check-ignore", "-z", "--stdin"], names.map(name => `${name}\0`).join(""));
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    throw new CopyIgnoredFailure("Could not check ignore rules in the worktree, so no file was copied.");
  }
  return new Set(result.stdout.split("\0"));
}

/** One pass over the files: refusals are printed and skipped, errors collected so the rest are still copied. */
function copyRun(source: string, destination: string, io: CommandIO) {
  const failures: string[] = [];
  const refuse = (name: string, reason: string) => io.stderr(`Not copied: ${safeDisplay(name)} (${reason})\n`);
  const attempt = async (name: string, step: (parts: string[]) => Promise<void>) => {
    try { await step(name.split("/")); }
    catch (error) {
      failures.push(`${safeDisplay(name)} (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
    }
  };
  return {
    failures,
    /** The files that are safe to write and not there yet. */
    async missing(names: Iterable<string>): Promise<string[]> {
      const wanted: string[] = [];
      for (const name of names) {
        await attempt(name, async parts => {
          const refusal = await sourceRefusal(source, parts);
          if (refusal !== null) return refuse(name, refusal);
          const state = await destinationState(destination, parts);
          if (state === "refused") refuse(name, "a folder on its path is a link or a file in this worktree");
          if (state === "missing") wanted.push(name);
        });
      }
      return wanted;
    },
    async copy(names: readonly string[], ignored: ReadonlySet<string>): Promise<void> {
      for (const name of names) {
        if (!ignored.has(name)) { refuse(name, "Git does not ignore it in this worktree"); continue; }
        await attempt(name, async parts => {
          await createParents(source, destination, parts);
          if (await copyNewFile(join(source, ...parts), join(destination, ...parts))) {
            io.stdout(`Copied ignored file ${safeDisplay(name)}\n`);
          }
        });
      }
    },
  };
}

/**
 * Copy the configured ignored files from the primary checkout into a linked worktree.
 * Existing files are left alone. Only names are ever printed, never contents.
 */
export async function copyIgnoredFiles(
  repository: RepositoryContext, worktree: Worktree, config: RepositoryConfig, io: CommandIO,
): Promise<void> {
  const patterns = config.copyIgnored;
  const source = repository.primaryWorktreeRoot;
  if (patterns === undefined || samePath(source, worktree.path)) return;

  const run = copyRun(source, worktree.path, io);
  const wanted = await run.missing(await matchingFiles(source, patterns, io));
  await run.copy(wanted, await ignoredThere(worktree.path, wanted));
  if (run.failures.length > 0) throw new CopyIgnoredFailure(`Could not copy ignored files: ${run.failures.join(", ")}.`);
}

/** The copy step of `new` and `open`: a failure keeps the worktree and stops before setup and launches. */
export async function copyIgnoredBeforeSetup(
  repository: RepositoryContext, worktree: Worktree, config: RepositoryConfig, io: CommandIO, workflow?: string,
): Promise<void> {
  try {
    await copyIgnoredFiles(repository, worktree, config, io);
  } catch (error) {
    if (!(error instanceof CopyIgnoredFailure)) throw error;
    throw new FormattedError(`${error.message} The worktree was kept at ${safeDisplay(worktree.path)}. Setup and launch have not run. `
      + `Fix the cause, then retry (this also runs setup hooks) with:\n${setupRetryCommand(worktree.path, workflow)}`);
  }
}
