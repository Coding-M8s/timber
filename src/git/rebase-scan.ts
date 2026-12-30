import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

interface RebaseState {
  admin: string;
  /** Null for a detached rebase; undefined when the rebased branch cannot be identified. */
  branch: string | null | undefined;
}

export interface RebaseScan {
  /** Every per-worktree Git admin directory, including stale ones Git has not pruned. */
  admins: string[];
  uncertain: boolean;
  rebases: RebaseState[];
}

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;

export async function scanRebases(commonGitDir: string): Promise<RebaseScan> {
  const admins = [commonGitDir];
  let uncertain = false;
  try {
    for (const name of await readdir(join(commonGitDir, "worktrees"))) {
      const path = join(commonGitDir, "worktrees", name);
      try {
        const info = await lstat(path);
        if (info.isDirectory()) admins.push(path);
        else if (info.isSymbolicLink()) uncertain = true;
      } catch (error) { if (code(error) !== "ENOENT") uncertain = true; }
    }
  } catch (error) { if (code(error) !== "ENOENT") uncertain = true; }
  const rebases: RebaseState[] = [];
  for (const admin of admins) {
    for (const marker of ["rebase-merge", "rebase-apply"]) {
      try { await lstat(join(admin, marker)); }
      catch (error) {
        if (code(error) !== "ENOENT") rebases.push({ admin, branch: undefined });
        continue;
      }
      let branch: string | null | undefined;
      try {
        const name = (await readFile(join(admin, marker, "head-name"), "utf8")).replace(/\n$/u, "");
        branch = name.startsWith("refs/heads/") && name.length > 11 ? name.slice(11) : name === "detached HEAD" ? null : undefined;
      } catch { branch = undefined; }
      rebases.push({ admin, branch });
    }
  }
  return { admins, uncertain, rebases };
}

async function linesOf(path: string): Promise<string[]> {
  try { return (await readFile(path, "utf8")).split("\n"); }
  catch (error) {
    if (code(error) === "ENOENT") return [];
    throw error;
  }
}

/**
 * Why a rebase or bisect in any worktree stops this branch from being deleted, or null.
 * Git detaches HEAD for both, so the worktree list does not show the branch as checked
 * out. State that cannot be read holds every branch.
 */
export async function branchHold(commonGitDir: string, branch: string): Promise<string | null> {
  const unreadable = "rebase or bisect state in this repository cannot be inspected";
  const scan = await scanRebases(commonGitDir);
  if (scan.uncertain) return unreadable;
  if (scan.rebases.some(rebase => rebase.branch === undefined)) {
    return "a rebase or am whose branch cannot be identified is in progress; finish or abort it";
  }
  if (scan.rebases.some(rebase => rebase.branch === branch)) return "it has a rebase in progress; finish or abort it";
  try {
    for (const admin of scan.admins) {
      // `rebase --update-refs` moves these branches when it finishes.
      if ((await linesOf(join(admin, "rebase-merge", "update-refs"))).includes(`refs/heads/${branch}`)) {
        return "a rebase with --update-refs will move it; finish or abort that rebase";
      }
      if ((await linesOf(join(admin, "BISECT_START")))[0] === branch) return "a bisect started on it is in progress; run git bisect reset";
    }
  } catch { return unreadable; }
  return null;
}
