import { FormattedError, safeDiagnostic, safeDisplay } from "../display";
import { restoreCommand, type BranchDeletion, type deleteInspectedBranch, type inspectBranchDeletion } from "../git/branch-delete";
import { assertReviewDeletable, branchBeforeDeletion, noAuthorship, remoteReviewPolicy, settleReview } from "../review/cleanup";
import type { CommandContext, CommandServices } from "../services";
import type { BranchDeleteOptions } from "../types";

type BranchDeleteServices = Pick<CommandServices,
  "discoverRepository" | "loadConfig" | "cleanUpReview" | "readReviewAuthorship"> & Partial<Pick<CommandServices, "listBranches">> & {
    inspectBranchDeletion: typeof inspectBranchDeletion;
    deleteBranch: typeof deleteInspectedBranch;
  };

const listed = 20;
const short = (commit: string) => commit.slice(0, 12);
const commitLine = (commit: string, subject: string) => `${short(commit)} ${safeDisplay(subject)}`;

/** Why confirmation is needed, then the commits that would be lost. */
function describeUnkept(deletion: BranchDeletion): string {
  const { unkept } = deletion;
  const more = unkept.length - listed;
  return [
    `Branch ${safeDisplay(deletion.branch)} has ${unkept.length} commit${unkept.length === 1 ? "" : "s"} not proven to be kept anywhere else. ${safeDiagnostic(deletion.reason ?? "")}`.trimEnd(),
    ...unkept.slice(0, listed).map(entry => `  ${commitLine(entry.commit, entry.subject)}`),
    ...(more > 0 ? [`  and ${more} more`] : []),
  ].join("\n");
}

function keptSentence(deletion: BranchDeletion): string {
  const where = deletion.keptIn === null ? "other local branches and tags" : safeDisplay(deletion.keptIn);
  if (deletion.preservation === "integrated") return `Its work is in ${where}.`;
  if (deletion.preservation === "published") return `Its commits are on ${where}.`;
  return `Its commits are also in ${where}.`;
}

function preview(deletion: BranchDeletion): string {
  const head = `Branch ${safeDisplay(deletion.branch)} is at ${commitLine(deletion.commit, deletion.subject)}\n`;
  return head + (deletion.preservation === "none"
    ? `Would delete it only after confirmation.\n${describeUnkept(deletion)}\n`
    : `Would delete it. ${keptSentence(deletion)}\n`);
}

/** Ask before discarding the listed commits, defaulting to No. Refuses without a terminal. */
async function confirmDiscard(deletion: BranchDeletion, context: CommandContext): Promise<boolean> {
  if (!context.choose) {
    throw new FormattedError(`${describeUnkept(deletion)}\nRerun in an interactive terminal to choose whether to delete anyway.`);
  }
  context.io.stderr(`error: ${describeUnkept(deletion)}\n`);
  const choice = await context.choose(
    "Delete anyway? This discards these commits.",
    [{ value: "cancel", label: "No, keep the branch (default)", default: true },
      { value: "delete", label: "Yes, delete anyway" }],
  );
  return choice === "delete";
}

export function createBranchDeleteHandler(services: BranchDeleteServices) {
  return async (name: string, options: BranchDeleteOptions, context: CommandContext): Promise<void> => {
    if (options.keepReview && options.deleteReview) throw new Error("Cannot combine --keep-review and --delete-review.");
    const repository = await services.discoverRepository(context.cwd);
    const config = await services.loadConfig(repository);
    if (options.deleteReview) assertReviewDeletable(repository, config, name);
    const deletion = await services.inspectBranchDeletion(repository, name, config, options.base);
    if (options.dryRun) {
      context.io.stdout(preview(deletion));
      return;
    }
    if (deletion.preservation === "none" && !await confirmDiscard(deletion, context)) {
      context.io.stdout("Cancelled. Local branch retained.\n");
      return;
    }
    // Read before deletion: once the branch is gone, its upstream no longer names the pull request's head.
    const local = options.deleteReview || options.keepReview || config.deleteReviewAfterMerge === false ? null
      : await branchBeforeDeletion(services.listBranches, repository, deletion.branch);
    await services.deleteBranch(repository, deletion, config, options.base);
    context.io.stdout(`Deleted local branch ${safeDisplay(deletion.branch)} (was ${commitLine(deletion.commit, deletion.subject)})\n`);
    context.io.stdout(`Restore it, before Git prunes the commit, with: ${restoreCommand(deletion)}\n`);
    if (!services.cleanUpReview) return;
    const reviewError = await settleReview(repository, config, { deletedLocalBranch: deletion.branch, retainedLocalBranch: null },
      remoteReviewPolicy(options, config, services.readReviewAuthorship ?? noAuthorship, local, deletion.commit),
      context.io, undefined, services.cleanUpReview);
    if (reviewError !== null) throw new FormattedError(reviewError);
  };
}
