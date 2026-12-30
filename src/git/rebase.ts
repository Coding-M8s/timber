import { WorktreeReadPhase } from "./worktree-read-phase";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CommandIO } from "../services";
import type { OpenTarget, RepositoryConfig, RepositoryContext, ResolveOpenTargetOptions, Resolution, Worktree } from "../types";
import { inspectWorktree, listWorktreeInventory } from "./worktrees";
import { resolveOpenTarget } from "./open-target";
import {
  createBaseUpdateReport, git, objectId, rebaseRecovery, runOwnedGit, updateFromBase,
  type BaseUpdateReport, type BaseUpdateResult, type BaseUpdateStrategy,
} from "./base-update";

export interface RebaseRunOptions {
  /** `--resolve`: report a verified conflict pause without manual guidance; the caller continues. */
  assisted?: boolean;
}

export type RebaseResult = BaseUpdateResult<"rebased">;
export type RebaseReport = BaseUpdateReport<"rebased">;
export const createRebaseReport: () => RebaseReport = createBaseUpdateReport;

const rebaseStrategy: BaseUpdateStrategy<"rebased"> = {
  wording: { verb: "rebase", title: "Rebase", gerund: "rebasing" },
  done: "rebased",
  completed: "Rebase completed (or already up to date).\n",
  // Replaying writes the base and then each of the branch's own commits.
  async writtenRevisions(tree, base) {
    const listed = await git(tree.path, ["rev-list", `${base}..${tree.head}`]);
    if (listed.exitCode !== 0) throw new Error("Git could not verify rebase inputs; check repository access and remote/base selection.");
    const commits = listed.stdout.split("\n").filter(Boolean);
    if (!commits.every(commit => objectId.test(commit))) throw new Error("Cannot validate commits for ignored-file preservation.");
    return [base, ...commits];
  },
  run: (tree, commit) => runOwnedGit(tree.path, ["-c", "rebase.autoStash=false", "-c", "rebase.updateRefs=false",
    "-c", "rebase.autoSquash=false", "-c", "rebase.abbreviateCommands=false",
    "rebase", "--no-autostash", "--no-update-refs", "--no-autosquash", "--merge", "--no-rebase-merges", "--empty=keep", "--no-fork-point", "--", commit]),
  // Git detaches HEAD while it rebases and records the branch here.
  pausedBranch: async (_path, gitDirectory) => (await readFile(join(gitDirectory, "rebase-merge", "head-name"), "utf8")).trim(),
  recovery: rebaseRecovery,
  failedRecovery: rebaseRecovery,
};

/** Select a remembered/explicit base, fetching only remote bases. */
export function rebaseWorktree(
  repository: RepositoryContext, selected: Worktree, config: RepositoryConfig,
  explicitBase: string | undefined, io: CommandIO, report: RebaseReport = createRebaseReport(),
  options: RebaseRunOptions = {},
): Promise<number> {
  return updateFromBase({ ...rebaseStrategy, assisted: options.assisted === true },
    repository, selected, config, explicitBase, io, report);
}

/** Git detaches HEAD during rebase; use its saved branch only for recovery lookup. */
export async function resolveRebaseTarget(
  repository: RepositoryContext, input: string, config: RepositoryConfig,
  options: Pick<ResolveOpenTargetOptions, "inspectStatus"> = {},
): Promise<Resolution<OpenTarget>> {
  // Selection is shared with backup, which never runs status because status can
  // execute repository clean filters. Only rebase's machine record asks for status;
  // otherwise selection stays inventory-only and preflight inspects afresh.
  const inspectStatus = options.inspectStatus === true;
  const resolution = await resolveOpenTarget(repository, input, config, { assertOpenable: false, inspectStatus });
  if (resolution.kind === "not-found" || (resolution.kind === "found" && resolution.value.kind === "worktree")) return resolution;
  const targets = resolution.kind === "found" ? [resolution.value] : resolution.candidates;
  const branchRefs = new Set(targets.flatMap(target => target.kind === "branch" && target.branch.kind === "local" ? [target.branch.ref] : []));
  if (!branchRefs.size) return resolution;
  const recovered = new Map<string, Worktree[]>();
  for (const inventory of await listWorktreeInventory(repository)) {
    if (inventory.branch !== null || inventory.prunable !== null) continue;
    const phase = new WorktreeReadPhase(repository);
    const tree = await inspectWorktree(repository, inventory, phase, inspectStatus);
    if (!tree.pathExists) continue;
    const directory = await phase.gitDirectory(tree);
    for (const state of ["rebase-merge", "rebase-apply"]) {
      let ref: string;
      try { ref = (await readFile(join(directory, state, "head-name"), "utf8")).replace(/\n$/, ""); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw new Error("Cannot identify a paused rebase; use its absolute worktree path for recovery guidance.");
      }
      if (branchRefs.has(ref)) recovered.set(ref, [...recovered.get(ref) ?? [], tree]);
    }
  }
  const candidates = targets.flatMap<OpenTarget>(target => target.kind === "branch" && recovered.has(target.branch.ref)
    ? recovered.get(target.branch.ref)!.map(worktree => ({ kind: "worktree", worktree })) : [target]);
  return candidates.length === 1 ? { kind: "found", value: candidates[0]! } : { kind: "ambiguous", candidates };
}
