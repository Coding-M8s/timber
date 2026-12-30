import type { CommandIO } from "../services";
import type { RepositoryConfig, RepositoryContext, Worktree } from "../types";
import {
  createBaseUpdateReport, git, mergeRecovery, runOwnedGit, updateFromBase,
  type BaseUpdateReport, type BaseUpdateStrategy, type BaseUpdateWording,
} from "./base-update";

export type MergeReport = BaseUpdateReport<"merged">;
export const createMergeReport: () => MergeReport = createBaseUpdateReport;

const wording: BaseUpdateWording = { verb: "merge", title: "Merge", gerund: "merging" };

const mergeStrategy: BaseUpdateStrategy<"merged"> = {
  wording,
  done: "merged",
  completed: "Merge completed.\n",
  async assertApplicable(tree, commit) {
    const common = await git(tree.path, ["merge-base", tree.head!, commit], undefined, wording);
    if (common.exitCode === 1) throw new Error("The branch and the base have no common history, which Timber does not merge. Merge was not started.");
    if (common.exitCode !== 0) throw new Error("Cannot verify base ancestry; merge was not started.");
  },
  // The merge writes only its result, which merge-tree computes without touching the worktree. It
  // follows renames and names conflict files as the real merge does, so "HEAD" is passed literally.
  async writtenRevisions(tree, commit) {
    const preview = await git(tree.path, ["merge-tree", "--write-tree", "-z", "HEAD", commit], undefined, wording);
    // Exit 1 is a merge with conflicts, whose tree is just as complete.
    if (preview.exitCode !== 0 && preview.exitCode !== 1) {
      throw new Error("Cannot preview the merge to protect ignored files (this needs Git 2.38 or newer); merge was not started.");
    }
    return [preview.stdout.split("\0", 1)[0]!];
  },
  // Flags override merge.ff and merge.autoStash. A branch's mergeOptions can also add strategies
  // that flags cannot remove, so it is replaced; --config-env allows "=" in the branch name.
  run: (tree, commit, base) => runOwnedGit(tree.path, [
    `--config-env=branch.${tree.branch}.mergeOptions=TIMBER_MERGE_OPTIONS`,
    "merge", "--ff", "--no-squash", "--no-autostash", "--commit", "--no-edit", "--no-log",
    "--no-rerere-autoupdate", "--no-overwrite-ignore", "--strategy=ort",
    "-m", `Merge ${base} into ${tree.branch}`, commit,
  ], { TIMBER_MERGE_OPTIONS: "--no-edit" }),
  // HEAD stays on the branch while a merge is paused.
  async pausedBranch(path) {
    const head = await git(path, ["symbolic-ref", "--quiet", "HEAD"], undefined, wording);
    return head.stdout.trim();
  },
  recovery: path => mergeRecovery(path),
  failedRecovery: path => mergeRecovery(path, "Fix what stopped the merge, such as a rejecting hook"),
};

/** Merge the worktree's remembered or explicit base into its branch; the base never changes. */
export function mergeWorktree(
  repository: RepositoryContext, selected: Worktree, config: RepositoryConfig,
  explicitBase: string | undefined, io: CommandIO, report: MergeReport = createMergeReport(),
): Promise<number> {
  return updateFromBase(mergeStrategy, repository, selected, config, explicitBase, io, report);
}
