import { execa } from "execa";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { exists, planWorktree, refExists } from "../git/worktree-plan";
import { gitCommand } from "../platform/git-command";
import type { RepositoryConfig, RepositoryContext } from "../types";
import type { ArenaAttemptRecord, ArenaPickRename } from "./types";

/**
 * Where the winner goes when it takes the arena's name: branch `<name>` in the
 * folder `timber new <name>` would plan. Refuses an existing local branch, a known
 * remote branch, or an existing destination folder. Read-only.
 */
export async function planArenaRename(
  repository: RepositoryContext, config: RepositoryConfig, name: string, winner: ArenaAttemptRecord,
): Promise<ArenaPickRename> {
  for (const remote of repository.remotes) {
    if (await refExists(repository, `refs/remotes/${remote.name}/${name}`))
      throw new Error(`Remote branch ${remote.name}/${name} exists; the winner cannot take the arena's name.`);
  }
  let path: string;
  try { ({ path } = await planWorktree(repository, { kind: "new", branch: name }, config)); }
  catch (error) {
    throw new Error(`${error instanceof Error ? error.message : "Cannot plan the arena's folder."} The winner cannot take the arena's name.`);
  }
  return { fromBranch: winner.branch, toBranch: name, fromPath: winner.path, toPath: path };
}

async function git(repository: RepositoryContext, args: readonly string[], action: string): Promise<void> {
  const result = await execa(gitCommand(), [...args], {
    cwd: repository.primaryWorktreeRoot, stdin: "ignore", reject: false, timeout: 60_000,
  });
  if (result.exitCode !== 0) throw new Error(`Git could not ${action}: ${result.stderr.split("\n")[0] || "no detail"}`);
}

/** `git branch -m` keeps the branch's reflog and config and updates the worktree's HEAD. */
export async function renameArenaBranch(repository: RepositoryContext, from: string, to: string): Promise<void> {
  if (from.startsWith("-") || to.startsWith("-")) throw new Error("Invalid branch name.");
  await git(repository, ["branch", "-m", from, to], `rename branch ${from} to ${to}`);
}

/**
 * `git worktree move` keeps files, index and the worktree's Git directory. Git moves
 * a worktree inside an existing directory, so the destination must be absent.
 */
export async function moveArenaWorktree(repository: RepositoryContext, from: string, to: string): Promise<void> {
  if (await exists(to)) throw new Error(`Destination folder already exists: ${to}`);
  await mkdir(dirname(to), { recursive: true });
  await git(repository, ["worktree", "move", "--", from, to], `move the worktree to ${to}`);
}
