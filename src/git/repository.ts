import { resolve } from "node:path";
import { samePath } from "../platform/paths";
import { stat } from "node:fs/promises";
import { execa } from "execa";
import type { GitReadOptions, Remote, RepositoryContext } from "../types";
import { gitCommand } from "../platform/git-command";

/** Discovery only reads; optional locks are never needed and must not block Tab. */
async function runGit(cwd: string, args: readonly string[], options?: GitReadOptions) {
  const result = await execa(gitCommand(), [...args], {
    cwd, reject: false, env: { GIT_OPTIONAL_LOCKS: "0" },
    ...(options?.signal === undefined ? {} : { cancelSignal: options.signal, forceKillAfterDelay: 250 }),
  });
  if (result.exitCode === undefined) {
    throw new Error("Could not run Git. Check that Git is installed and available on PATH.");
  }
  return result;
}

async function gitOutput(cwd: string, args: readonly string[], detail: string, options?: GitReadOptions): Promise<string> {
  const result = await runGit(cwd, args, options);
  if (result.exitCode !== 0) throw new Error(`Could not read ${detail} from Git.`);
  return result.stdout;
}

async function currentBranch(cwd: string, options?: GitReadOptions): Promise<string | null> {
  const result = await runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], options);
  if (result.exitCode === 1) return null;
  if (result.exitCode !== 0) throw new Error("Could not read current branch from Git.");
  return result.stdout;
}

/**
 * Each remote's default branch, as `symbolic-ref --quiet refs/remotes/<name>/HEAD` reports it.
 * `for-each-ref` reads every remote's HEAD in the same round as `git remote`. It leaves out a
 * HEAD whose target is missing and does not match remote names with a slash, so a remote it
 * does not list is read on its own as before.
 */
async function remotes(cwd: string, options?: GitReadOptions): Promise<readonly Remote[]> {
  const [names, heads] = await Promise.all([
    gitOutput(cwd, ["remote"], "remote names", options),
    runGit(cwd, ["for-each-ref", "--format=%(refname)%00%(symref)", "refs/remotes/*/HEAD"], options),
  ]);
  const listed = new Map<string, string>();
  if (heads.exitCode === 0) {
    for (const line of heads.stdout.split("\n")) {
      const separator = line.indexOf("\0");
      if (separator > 0) listed.set(line.slice(0, separator), line.slice(separator + 1));
    }
  }
  return Promise.all(names.split("\n").filter(Boolean).map(async name => {
    const ref = `refs/remotes/${name}/HEAD`;
    const target = listed.get(ref);
    // A HEAD that is not symbolic is listed with an empty target; symbolic-ref reports it as none.
    if (target !== undefined) return { name, defaultBranchRef: target === "" ? null : target };
    const result = await runGit(cwd, ["symbolic-ref", "--quiet", ref], options);
    if (result.exitCode === 1) return { name, defaultBranchRef: null };
    if (result.exitCode !== 0) throw new Error(`Could not read default branch for remote ${name} from Git.`);
    return { name, defaultBranchRef: result.stdout };
  }));
}

/** `worktree list` output read during discovery, kept only for a caller that asks for it once. */
const discoveredWorktreeLists = new WeakMap<RepositoryContext, string>();

/**
 * Take the `worktree list --porcelain -z` output that discovery already read, so `ls` does
 * not run it again. It is returned once; commands that change worktrees or wait between
 * discovery and listing must list again instead.
 */
export function takeDiscoveredWorktreeList(repository: RepositoryContext): string | undefined {
  const list = discoveredWorktreeLists.get(repository);
  discoveredWorktreeLists.delete(repository);
  return list;
}

/**
 * Read-only discovery from any directory in a non-bare Git worktree. Every read depends only
 * on the folder, so they start together; failures are reported in the order the reads used
 * to run: location, worktree list, branch, then remotes.
 */
export async function discoverRepository(cwd: string, options?: GitReadOptions): Promise<RepositoryContext> {
  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch {
    throw new Error(`Cannot access directory: ${cwd}`);
  }
  if (!cwdStat.isDirectory()) throw new Error(`Not a directory: ${cwd}`);

  const [location, worktrees, branch, remoteList] = await Promise.allSettled([
    readLocation(cwd, options),
    gitOutput(cwd, ["worktree", "list", "--porcelain", "-z"], "primary worktree", options),
    currentBranch(cwd, options),
    remotes(cwd, options),
  ]);
  if (location.status === "rejected") throw location.reason;
  if (worktrees.status === "rejected") throw worktrees.reason;
  const { currentWorktreeRoot, commonGitDir, gitDir } = location.value;
  const worktreeList = worktrees.value;
  const firstTerminator = worktreeList.indexOf("\0");
  if (firstTerminator < 0) throw new Error("Could not find primary worktree in Git metadata.");
  const firstField = worktreeList.slice(0, firstTerminator);
  if (!firstField.startsWith("worktree ")) throw new Error("Could not find primary worktree in Git metadata.");
  let primaryWorktreeRoot = resolve(firstField.slice("worktree ".length));
  if (samePath(primaryWorktreeRoot, commonGitDir)) {
    // Git lists a separate Git directory as the primary worktree, although it
    // contains metadata rather than working files. The primary's own cwd resolves it.
    const currentGitDir = gitDir
      ?? await gitOutput(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"], "current Git directory", options);
    if (!samePath(currentGitDir, commonGitDir)) {
      throw new Error("Could not locate primary worktree for linked checkout with separate Git metadata. Run Timber from the primary checkout.");
    }
    primaryWorktreeRoot = currentWorktreeRoot;
  }

  if (branch.status === "rejected") throw branch.reason;
  if (remoteList.status === "rejected") throw remoteList.reason;
  const repository = { currentWorktreeRoot, primaryWorktreeRoot, commonGitDir, currentBranch: branch.value, remotes: remoteList.value };
  discoveredWorktreeLists.set(repository, worktreeList);
  return repository;
}

/**
 * Read the worktree root, common Git directory and own Git directory. One `rev-parse`
 * answers all three inside a worktree; anywhere else it fails and the separate reads below explain why.
 */
async function readLocation(
  cwd: string, options?: GitReadOptions,
): Promise<{ currentWorktreeRoot: string; commonGitDir: string; gitDir?: string }> {
  const combined = await runGit(cwd, [
    "rev-parse", "--is-inside-work-tree", "--show-toplevel", "--path-format=absolute", "--git-common-dir", "--git-dir",
  ], options);
  const lines = combined.stdout.split("\n");
  if (combined.exitCode === 0 && lines.length === 4 && lines[0] === "true") {
    return { currentWorktreeRoot: resolve(lines[1]!), commonGitDir: resolve(lines[2]!), gitDir: lines[3]! };
  }

  const inWorktree = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"], options);
  if (inWorktree.exitCode !== 0) throw new Error(`Not a Git repository: ${cwd}`);
  if (inWorktree.stdout !== "true") {
    const isBare = await runGit(cwd, ["rev-parse", "--is-bare-repository"], options);
    if (isBare.exitCode === 0 && isBare.stdout === "true") {
      throw new Error(`Bare Git repositories are unsupported: ${cwd}`);
    }
    throw new Error(`Not inside a Git worktree: ${cwd}`);
  }
  return {
    currentWorktreeRoot: resolve(await gitOutput(cwd, ["rev-parse", "--show-toplevel"], "worktree root", options)),
    commonGitDir: resolve(await gitOutput(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], "common Git directory", options)),
  };
}
