import { CleanupCancelled } from "../git/cleanup-discard";
import { FormattedError, safeDiagnostic } from "../display";
import type { Authorship, ReviewAuthorshipReader } from "../review/authorship";
import { assertReviewDeletable, branchBeforeDeletion, remoteReviewPolicy, settleReview } from "../review/cleanup";
import type { CommandHandlers, CommandIO, CommandServices } from "../services";
import type { CleanupOptions, RepositoryConfig, RepositoryContext, Worktree } from "../types";

const controls = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;

function escapeControl(character: string): string {
  if (character === "\n") return "\\n";
  if (character === "\r") return "\\r";
  if (character === "\t") return "\\t";
  return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

function quoted(value: string): string {
  return JSON.stringify(value).replace(controls, escapeControl);
}

function display(value: string): string {
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value) ? quoted(value) : value;
}

function worktreeLabel(tree: Worktree): string {
  return `Worktree ${quoted(tree.path)} (${tree.branch === null ? "detached HEAD" : display(tree.branch)})`;
}

function ambiguousMessage(input: string, candidates: readonly Worktree[]): string {
  const rows = candidates.slice(0, 5).map(tree => `  ${worktreeLabel(tree)}`);
  return `Input ${quoted(input)} matches multiple worktrees (${candidates.length}; showing ${rows.length}). Choose an exact branch name or absolute worktree path and run timber done again:\n${rows.join("\n")}\nRerun in an interactive terminal to choose from all matches.`;
}

/** Resolve one existing worktree; fresh safety checks and all mutations belong to cleanup. */
export function createDoneHandler(
  services: Pick<CommandServices,
    "discoverRepository" | "loadConfig" | "resolveOpenTarget" | "cleanupWorktree" | "retainedBackups" | "cleanUpReview"
    | "readReviewAuthorship"> & Partial<Pick<CommandServices, "listBranches">>,
): CommandHandlers["done"] {
  return async (input, options, context) => {
    if (!input.trim()) throw new Error("Provide an existing branch or absolute worktree path to clean up.");
    const repository = await services.discoverRepository(context.cwd);
    const config = await services.loadConfig(repository);
    const resolution = await services.resolveOpenTarget(repository, input, config, { assertOpenable: false });
    if (resolution.kind === "not-found") {
      throw new Error(`No existing worktree or branch matches ${quoted(input)}. Check timber ls and use an exact branch or absolute worktree path.`);
    }
    let selected;
    if (resolution.kind === "ambiguous") {
      const candidates = [...new Map(resolution.candidates.flatMap(target => target.kind === "worktree"
        ? [[target.worktree.path, target.worktree] as const] : [])).values()]
        .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
      if (candidates.length === 0) {
        throw new Error(`No registered worktree matches ${quoted(input)}; no branch was deleted.`);
      }
      let worktree = candidates[0]!;
      if (candidates.length > 1) {
        if (!context.choose) throw new FormattedError(ambiguousMessage(input, candidates));
        const choice = await context.choose(
          `Input ${quoted(input)} matches ${candidates.length} worktrees. Which one should be cleaned up?`,
          candidates.map(tree => ({ value: tree.path, label: worktreeLabel(tree) })),
        );
        if (choice === null) {
          context.io.stdout("Cancelled.\n");
          return;
        }
        const chosen = candidates.find(tree => tree.path === choice);
        if (!chosen) throw new Error("Invalid selection; no worktree was removed.");
        worktree = chosen;
      }
      const verified = await services.resolveOpenTarget(repository, worktree.path, config, { assertOpenable: false });
      if (verified.kind !== "found" || verified.value.kind !== "worktree"
        || verified.value.worktree.path !== worktree.path || verified.value.worktree.branch !== worktree.branch) {
        throw new Error("Selected worktree changed or is no longer available; run timber done again.");
      }
      selected = verified.value;
    } else {
      selected = resolution.value;
    }
    if (selected.kind === "branch") {
      throw new Error(`Branch ${display(selected.branch.ref)} has no registered worktree to remove. timber done only cleans up existing linked worktrees; no branch was deleted.`);
    }
    const worktree = selected.worktree;
    if (worktree.isPrimary) throw new Error(`Cannot clean up the primary worktree at ${display(worktree.path)}.`);
    if (options.deleteReview) refuseReviewDeletion(repository, config, worktree, options);
    // Read before removal: once the branch is gone, its upstream no longer names the pull request's head.
    const local = options.deleteReview || options.keepReview || config.deleteReviewAfterMerge === false ? null
      : await branchBeforeDeletion(services.listBranches, repository, worktree.branch);

    const choose = context.choose;
    const confirmDiscard = choose ? async (reason: string) => {
      context.io.stderr(`error: ${safeDiagnostic(reason)}\n`);
      const choice = await choose(
        `Delete anyway? This discards local commits and all modified and untracked files in ${quoted(worktree.path)}.` +
        (options.keepBranch ? " The local branch will be retained." : " The local branch will also be deleted."),
        [{ value: "cancel", label: "No, keep the worktree (default)", default: true },
          { value: "delete", label: "Yes, delete anyway" }],
      );
      return choice === "delete";
    } : undefined;
    let result;
    try {
      result = await services.cleanupWorktree(repository, worktree, config, options, context.io, confirmDiscard);
    } catch (error) {
      if (!(error instanceof CleanupCancelled)) throw error;
      context.io.stdout("Cancelled. Worktree and local branch retained.\n");
      return;
    }
    context.io.stdout(`Removed worktree at ${display(result.removedWorktreePath)}\n`);
    if (result.deletedLocalBranch !== null) {
      context.io.stdout(`Deleted local branch ${display(result.deletedLocalBranch)}\n`);
    } else if (result.retainedLocalBranch !== null) {
      context.io.stdout(`Retained local branch ${display(result.retainedLocalBranch)}\n`);
    }
    const reviewError = !services.cleanUpReview ? null : await settleReview(repository, config, result,
      remoteReviewPolicy(options, config, services.readReviewAuthorship ?? noAuthorship, local, worktree.head),
      context.io, undefined, services.cleanUpReview);
    // Report kept backups even when a review ref was left behind, then fail.
    await reportBackups(services, repository, result.removedWorktreePath, context.io);
    if (reviewError !== null) throw new FormattedError(reviewError);
  };
}

/** Refuse what is knowable now, so a review deletion that cannot work never follows a removal. */
function refuseReviewDeletion(repository: RepositoryContext, config: RepositoryConfig, worktree: Worktree, options: CleanupOptions): void {
  if (options.keepReview) throw new Error("Cannot combine --keep-review and --delete-review.");
  if (options.keepBranch) throw new Error("Cannot combine --keep-branch and --delete-review; the review is deleted only with its branch.");
  assertReviewDeletable(repository, config, worktree.branch);
}

/** Without a pull request reader, authorship is unknown, so the review is kept. */
const noAuthorship: ReviewAuthorshipReader = async (): Promise<Authorship> =>
  ({ outcome: "failed", reason: "failed", diagnostic: "Pull requests cannot be read here." });

async function reportBackups(
  services: Pick<CommandServices, "retainedBackups">, repository: RepositoryContext, removedWorktreePath: string, io: CommandIO,
): Promise<void> {
  if (!services.retainedBackups) return;
  // Cleanup already succeeded; a backup read failure only changes this report.
  let kept: readonly { id: string; detail: string }[];
  try { kept = await services.retainedBackups(repository, removedWorktreePath); }
  catch {
    io.stdout("Could not check for recovery backups of this worktree; review them with timber backup list.\n");
    return;
  }
  if (!kept.length) return;
  io.stdout([
    `Kept ${kept.length} recovery backup${kept.length === 1 ? "" : "s"} of this worktree:`,
    ...kept.map(backup => `  ${backup.id} (${backup.detail})`),
    "Backups are not removed by timber done and can still contain copies of ignored files, including secrets such as .env.",
    "Review with timber backup list, restore with timber backup restore <id> <new-directory>, delete with timber backup done.",
    "Expired backups are deleted by a later timber backup create or timber backup cleanup; keep one with timber backup keep <id>.",
    "",
  ].join("\n"));
}
