import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { loadRepositoryConfig } from "./config";
import { cleanupWorktree } from "./git/cleanup";
import { approvalBase } from "./git/cleanup-base";
import { discardFingerprint } from "./git/cleanup-discard";
import { readCleanupTarget } from "./git/cleanup-evidence";
import { discoverRepository } from "./git/repository";
import { listWorktreeInventory, uninspectedWorktree } from "./git/worktrees";
import type { CommandContext, CommandIO } from "./services";
import type { CleanupOptions, RepositoryConfig, RepositoryContext, ValidatedBase } from "./types";
import { runMachineCommand } from "./machine";
import { defaultAppBitbucketRuntime, defaultGithubRuntime } from "./app-pr/read";
import { listBranches } from "./git/branches";
import { reviewAuthorship } from "./review/authorship";
import type { ReviewAuthorshipReader } from "./review/authorship";
import { assertReviewDeletable, branchBeforeDeletion, remoteReviewPolicy, settleReview } from "./review/cleanup";

const approvalSchema = z.object({
  schemaVersion: z.literal(1),
  snapshot: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.number().int().nonnegative(),
  repository: z.object({ commonGitDir: z.string(), primaryWorktreeRoot: z.string(), currentWorktreeRoot: z.string() }),
  worktree: z.object({ path: z.string(), canonicalPath: z.string() }).passthrough(),
  options: z.object({ keepBranch: z.boolean(), discardIgnored: z.boolean(), base: z.string().optional(), deleteReview: z.boolean().optional(),
    keepReview: z.boolean().optional() })
    .strict().transform((value): CleanupOptions => ({
      keepBranch: value.keepBranch, discardIgnored: value.discardIgnored,
      ...(value.base === undefined ? {} : { base: value.base }),
      ...(value.deleteReview === true ? { deleteReview: true } : {}),
      ...(value.keepReview === true ? { keepReview: true } : {}),
    })),
}).passthrough();

/**
 * The review on the remote that apply may delete: always with --delete-review, or when
 * the merged pull request is the user's own by default. Null when it is kept whatever happens.
 */
export function previewReview(repository: RepositoryContext, config: RepositoryConfig, branch: string | null, options: CleanupOptions):
  { remote: string; ref: string; when: "always" | "merged-author" } | null {
  if (options.deleteReview) {
    if (options.keepBranch) throw new Error("Cannot combine --keep-branch and --delete-review; the review is deleted only with its branch.");
    if (options.keepReview) throw new Error("Cannot combine --keep-review and --delete-review.");
    return { ...assertReviewDeletable(repository, config, branch), when: "always" };
  }
  if (options.keepBranch || options.keepReview || config.deleteReviewAfterMerge === false) return null;
  try { return { ...assertReviewDeletable(repository, config, branch), when: "merged-author" }; } catch { return null; }
}

const approvalLifetime = 10 * 60_000;

export const approvalExpiry = () => Date.now() + approvalLifetime;

export const approvalIsCurrent = (expiresAt: number) => expiresAt > Date.now() && expiresAt <= approvalExpiry();

export async function readApprovalFile(path: string): Promise<unknown> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Invalid cleanup approval file.");
  return JSON.parse(await readFile(path, "utf8"));
}

/**
 * Reads the preview and the base its snapshot binds. That is approvedBase when the current
 * base is the same remote base with only new commits, and the current base otherwise.
 */
async function readPreview(cwd: string, target: string, options: CleanupOptions, approvedBase: ValidatedBase | null) {
  if (!isAbsolute(target)) throw new Error("Native cleanup requires an exact absolute worktree path.");
  const repository = await discoverRepository(cwd);
  const config = await loadRepositoryConfig(repository);
  const selected = (await listWorktreeInventory(repository)).find(tree => tree.path === target);
  if (!selected || selected.isPrimary) throw new Error("Select an existing linked worktree; the primary worktree cannot be removed.");
  const evidence = await readCleanupTarget(repository, uninspectedWorktree(selected), config, options.base);
  const worktree = evidence.inspection.worktree;
  if (worktree.status.kind !== "known") throw new Error("Cannot verify worktree file status.");
  if (!options.discardIgnored && worktree.status.ignored.length) {
    throw new Error("Ignored files exist. Move them out of the worktree or choose to discard ignored files.");
  }
  if (!options.keepBranch && evidence.branchRef === evidence.validatedBase?.ref) {
    throw new Error("The cleanup target is the base branch and cannot be deleted.");
  }
  const base = await approvalBase(repository, approvedBase, evidence.validatedBase);
  const review = previewReview(repository, config, worktree.branch, options);
  const identity = { commonGitDir: await realpath(repository.commonGitDir),
    primaryWorktreeRoot: repository.primaryWorktreeRoot, currentWorktreeRoot: repository.currentWorktreeRoot };
  const canonicalPath = await realpath(worktree.path);
  const directory = await lstat(canonicalPath);
  const fingerprint = await discardFingerprint(worktree, options.discardIgnored);
  const snapshot = createHash("sha256").update(JSON.stringify({
    repository: identity.commonGitDir, primary: identity.primaryWorktreeRoot, target: canonicalPath,
    directory: [directory.dev, directory.ino], head: evidence.headCommit, branch: evidence.branchRef,
    base, options: { keepBranch: options.keepBranch, discardIgnored: options.discardIgnored, base: options.base ?? null,
      deleteReview: options.deleteReview === true, keepReview: options.keepReview === true }, review, fingerprint, hooks: config.hooks?.preDelete ?? [],
  })).digest("hex");
  const preview = { schemaVersion: 1 as const, snapshot, expiresAt: approvalExpiry(),
    repository: identity, worktree: { ...worktree, canonicalPath, detached: worktree.branch === null }, options, review };
  return { preview, base };
}

/** A read-only snapshot for a native confirmation, not an unbound force option. It does not fetch. */
export async function previewCleanup(cwd: string, target: string, options: CleanupOptions) {
  return (await readPreview(cwd, target, options, null)).preview;
}

export async function applyCleanup(cwd: string, target: string, input: unknown, io: CommandIO) {
  const approval = approvalSchema.parse(input);
  // Null for the first check, which is exact. Later checks follow cleanup's refresh of a remote base.
  let approvedBase: ValidatedBase | null = null;
  const assertCurrent = async () => {
    if (!approvalIsCurrent(approval.expiresAt) || approval.worktree.path !== target) throw new Error("Cleanup preview expired or target changed. Review the worktree again.");
    const { preview: current, base } = await readPreview(cwd, target, approval.options, approvedBase);
    if (current.snapshot !== approval.snapshot || current.worktree.canonicalPath !== approval.worktree.canonicalPath
      || current.repository.commonGitDir !== approval.repository.commonGitDir) {
      throw new Error("Worktree, files, settings or repository changed. Review the updated preview before removing.");
    }
    approvedBase = base;
    return current;
  };
  const current = await assertCurrent();
  const repository = await discoverRepository(cwd);
  const config = await loadRepositoryConfig(repository);
  // The native Remove button approved only this snapshot. Recheck at the normal
  // discard decision, then let cleanup enforce its post-hook identity/file checks.
  return cleanupWorktree(repository, current.worktree, config, current.options, io, async () => {
    await assertCurrent();
    return true;
  }, async () => { await assertCurrent(); });
}

export async function runNativeCleanup(
  action: string, target: string,
  options: { keepBranch?: boolean; keepIgnored?: boolean; deleteReview?: boolean; keepReview?: boolean; base?: string; approvalFile?: string; resultFile?: string },
  context: CommandContext,
  readAuthorship: ReviewAuthorshipReader = reviewAuthorship({ github: defaultGithubRuntime(process.env), bitbucket: defaultAppBitbucketRuntime(process.env) }),
): Promise<number> {
  if (action === "preview") {
    if (options.approvalFile || options.resultFile) throw new Error("Preview does not accept approval or result files.");
    const preview = await previewCleanup(context.cwd, target, {
      keepBranch: options.keepBranch === true, discardIgnored: options.keepIgnored !== true,
      ...(options.base === undefined ? {} : { base: options.base }),
      ...(options.deleteReview === true ? { deleteReview: true } : {}),
      ...(options.keepReview === true ? { keepReview: true } : {}),
    });
    context.io.stdout(JSON.stringify(preview) + "\n");
    return 0;
  }
  if (action !== "apply" || !options.approvalFile || !options.resultFile
    || options.base !== undefined || options.keepBranch || options.keepIgnored || options.deleteReview || options.keepReview) {
    throw new Error("Apply requires an approval file and result file; settings come from the approved preview.");
  }
  const approvalFile = options.approvalFile;
  return runMachineCommand("done", context, async machineContext => {
    const approval = await readApprovalFile(approvalFile);
    const parsed = approvalSchema.parse(approval);
    const repository = await discoverRepository(context.cwd);
    // Read before removal, as done does, so the review cleanup never depends on a later read.
    const config = await loadRepositoryConfig(repository);
    await machineContext.machine?.repository(repository);
    const current = await previewCleanup(context.cwd, target, parsed.options);
    await machineContext.machine?.worktree(current.worktree, false);
    // Read before removal: once the branch is gone, its upstream no longer names the pull request's head.
    const local = await branchBeforeDeletion(listBranches, repository, current.worktree.branch);
    const result = await applyCleanup(context.cwd, target, approval, context.io);
    context.io.stdout(`Removed worktree at ${result.removedWorktreePath}\n`);
    // The approved snapshot bound the setting, so the config read before removal is the approved one.
    const policy = remoteReviewPolicy(current.options, config, readAuthorship, local, current.worktree.head);
    const error = await settleReview(repository, config, result, policy, context.io, report => machineContext.machine?.reviewCleanup(report));
    if (error !== null) throw new Error(error);
  }, options.resultFile);
}
