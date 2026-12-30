import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { z } from "zod";
import { loadRepositoryConfig } from "./config";
import { BranchGoneError, deleteInspectedBranch, deletionEvidence, inspectBranchDeletion, restoreCommand } from "./git/branch-delete";
import { listBranches } from "./git/branches";
import { safeDisplay } from "./display";
import { discoverRepository } from "./git/repository";
import { approvalExpiry, approvalIsCurrent, previewReview, readApprovalFile } from "./machine-done";
import { runMachineCommand } from "./machine";
import { defaultAppBitbucketRuntime, defaultGithubRuntime } from "./app-pr/read";
import { reviewAuthorship } from "./review/authorship";
import type { ReviewAuthorshipReader } from "./review/authorship";
import { branchBeforeDeletion, remoteReviewPolicy, settleReview } from "./review/cleanup";
import type { CommandContext } from "./services";
import type { BranchDeleteOptions } from "./types";

/** Longer lists are cut here; `unpreservedCount` and the snapshot still cover every commit. */
const listed = 200;

type AppOptions = Pick<BranchDeleteOptions, "base" | "keepReview" | "deleteReview">;

const approvalSchema = z.object({
  schemaVersion: z.literal(1),
  snapshot: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.number().int().nonnegative(),
  branch: z.object({ name: z.string() }).passthrough(),
  options: z.object({ base: z.string().optional(), keepReview: z.boolean().optional(), deleteReview: z.boolean().optional() })
    .strict().transform((value): AppOptions => ({
      ...(value.base === undefined ? {} : { base: value.base }),
      ...(value.keepReview === true ? { keepReview: true } : {}),
      ...(value.deleteReview === true ? { deleteReview: true } : {}),
    })),
}).passthrough();

async function inspect(cwd: string, name: string, options: AppOptions) {
  const repository = await discoverRepository(cwd);
  const config = await loadRepositoryConfig(repository);
  const review = previewReview(repository, config, name, { keepBranch: false, discardIgnored: true, ...options });
  const deletion = await inspectBranchDeletion(repository, name, config, options.base);
  const identity = { commonGitDir: await realpath(repository.commonGitDir),
    primaryWorktreeRoot: repository.primaryWorktreeRoot, currentWorktreeRoot: repository.currentWorktreeRoot };
  const snapshot = createHash("sha256").update(JSON.stringify({
    repository: identity.commonGitDir, primary: identity.primaryWorktreeRoot, evidence: deletionEvidence(deletion),
    options: { base: options.base ?? null, keepReview: options.keepReview === true, deleteReview: options.deleteReview === true },
    review,
  })).digest("hex");
  return { repository, config, deletion, record: {
    schemaVersion: 1 as const, snapshot, expiresAt: approvalExpiry(), repository: identity,
    branch: { name: deletion.branch, ref: deletion.ref, commit: deletion.commit, subject: deletion.subject },
    base: deletion.base, preservation: deletion.preservation, keptIn: deletion.keptIn,
    confirmationRequired: deletion.preservation === "none", reason: deletion.reason,
    unpreservedCommits: deletion.unkept.slice(0, listed), unpreservedCount: deletion.unkept.length, options, review,
  } };
}

export async function runNativeBranchDelete(
  action: string, name: string,
  options: AppOptions & { approvalFile?: string; resultFile?: string },
  context: CommandContext,
  readAuthorship: ReviewAuthorshipReader = reviewAuthorship({ github: defaultGithubRuntime(process.env), bitbucket: defaultAppBitbucketRuntime(process.env) }),
): Promise<number> {
  const chosen: AppOptions = {
    ...(options.base === undefined ? {} : { base: options.base }),
    ...(options.keepReview === true ? { keepReview: true } : {}),
    ...(options.deleteReview === true ? { deleteReview: true } : {}),
  };
  if (action === "preview") {
    if (options.approvalFile || options.resultFile) throw new Error("Preview does not accept approval or result files.");
    context.io.stdout(JSON.stringify((await inspect(context.cwd, name, chosen)).record) + "\n");
    return 0;
  }
  if (action !== "apply" || !options.approvalFile || !options.resultFile || Object.keys(chosen).length > 0) {
    throw new Error("Apply requires an approval file and result file; settings come from the approved preview.");
  }
  const approvalFile = options.approvalFile;
  return runMachineCommand("branch-delete", context, async machineContext => {
    const approval = approvalSchema.parse(await readApprovalFile(approvalFile));
    await machineContext.machine?.repository(await discoverRepository(context.cwd));
    if (!approvalIsCurrent(approval.expiresAt) || approval.branch.name !== name) {
      throw new Error("Branch preview expired or target changed. Review the branch again.");
    }
    // The approval is the person's consent to lose exactly the commits its preview listed.
    const current = await inspect(context.cwd, name, approval.options);
    if (current.record.snapshot !== approval.snapshot) {
      throw new Error("Branch, its commits, settings or repository changed. Review the updated preview before deleting.");
    }
    const { repository, config, deletion } = current;
    // Read before deletion: once the branch is gone, its upstream no longer names the pull request's head.
    const local = await branchBeforeDeletion(listBranches, repository, name);
    const record = () => machineContext.machine?.branchDelete({ branch: name, commit: deletion.commit,
      preservation: deletion.preservation, restore: restoreCommand(deletion) });
    try {
      await deleteInspectedBranch(repository, deletion, config, approval.options.base);
    } catch (error) {
      if (error instanceof BranchGoneError) record();
      throw error;
    }
    // Recorded before review cleanup, so a failure there still reports how to restore the branch.
    record();
    context.io.stdout(`Deleted local branch ${safeDisplay(name)} (was ${deletion.commit})\n`);
    const error = await settleReview(repository, config, { deletedLocalBranch: name, retainedLocalBranch: null },
      remoteReviewPolicy(approval.options, config, readAuthorship, local, deletion.commit),
      context.io, report => machineContext.machine?.reviewCleanup(report));
    if (error !== null) throw new Error(error);
  }, options.resultFile);
}
