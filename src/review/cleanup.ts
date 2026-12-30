import { safeDiagnostic } from "../display";
import type { CommandIO } from "../services";
import type { Branch, CleanupOptions, CleanupResult, RepositoryConfig, RepositoryContext } from "../types";
import type { Authorship, ReviewAuthorshipReader, ReviewPullRequest } from "./authorship";
import { reviewRemote } from "./service";
import { fetchedRef, ReviewGit, ReviewNetworkFailure, ReviewPushRefused, reviewRef } from "./store";

/** Why the review on the remote was kept. */
type ReviewKeepReason =
  | "not-author" | "not-merged" | "different-commit" | "no-pull-request"
  | "offline" | "sign-in-needed" | "not-github" | "lookup-failed"
  | "keep-review" | "setting";

/** Without a pull request reader, authorship is unknown, so the review is kept. */
export const noAuthorship: ReviewAuthorshipReader = async (): Promise<Authorship> =>
  ({ outcome: "failed", reason: "failed", diagnostic: "Pull requests cannot be read here." });

/** What happens to the review on the remote when its branch is deleted. */
export type RemoteReviewPolicy =
  /** `--delete-review`: delete it, with no author check. */
  | { kind: "delete" }
  /** `--keep-review` or `delete_review_after_merge = false`: keep it, with no network request. */
  | { kind: "keep"; reason: "keep-review" | "setting" }
  /**
   * The default: delete it only when the pull request from the branch merged, the signed-in
   * login opened it, and its head is `tip`, the deleted branch's last commit. `local` is the
   * branch as read before deletion, so its upstream names the pull request's head.
   */
  | { kind: "if-merged-author"; read: ReviewAuthorshipReader; local: Branch | null; tip: string | null };

/** What `done` did with a deleted branch's review refs, for the terminal and the machine record. */
export interface ReviewCleanupReport {
  branch: string;
  /** Local refs deleted, each with the commit it held, so `git update-ref <ref> <commit>` restores it. */
  deletedRefs: { ref: string; commit: string }[];
  /** Local refs that could not be deleted. */
  retainedRefs: { ref: string; diagnostic: string }[];
  /** The review on the review remote; null when no review is known to exist and no deletion was asked for. */
  remote: {
    name: string;
    ref: string;
    outcome: "deleted-merged-author" | "deleted-requested" | "kept" | "absent" | "failed";
    /** Set only when kept. */
    reason: ReviewKeepReason | null;
    /** The pull request the decision was read from, when one was found. */
    pullRequest: { number: number; url: string; state: ReviewPullRequest["state"] } | null;
    diagnostic: string | null;
  } | null;
  /** True when a ref was left behind that `done` meant to delete. */
  failed: boolean;
}

/** Delete a branch's local review ref and fetched copies, each only if it still holds the commit just read. Never throws. */
export async function deleteLocalReviewRefs(repository: RepositoryContext, branch: string): Promise<Pick<ReviewCleanupReport, "deletedRefs" | "retainedRefs">> {
  const report: Pick<ReviewCleanupReport, "deletedRefs" | "retainedRefs"> = { deletedRefs: [], retainedRefs: [] };
  let candidates: string[];
  try { candidates = localCandidates(repository, branch); } catch { return report; }
  try { await deleteLocal(new ReviewGit(repository.primaryWorktreeRoot), candidates, report); }
  catch (error) { for (const ref of candidates) report.retainedRefs.push({ ref, diagnostic: message(error) }); }
  return report;
}

/**
 * The local branch as Git lists it now, read before `done` deletes it so its upstream can
 * name the pull request's head. Null when unknown, which only narrows the lookup to the name.
 */
export async function branchBeforeDeletion(
  list: ((repository: RepositoryContext) => Promise<readonly Branch[]>) | undefined, repository: RepositoryContext, name: string | null,
): Promise<Branch | null> {
  if (name === null || list === undefined) return null;
  const branches = await list(repository).catch(() => []);
  return branches.find(branch => branch.kind === "local" && branch.name === name) ?? null;
}

/**
 * The policy for the review on the remote: `--delete-review`, then `--keep-review`, then
 * `delete_review_after_merge = false`, else the merged-author default.
 */
export function remoteReviewPolicy(
  options: Pick<CleanupOptions, "deleteReview" | "keepReview">, config: RepositoryConfig, read: ReviewAuthorshipReader, local: Branch | null, tip: string | null,
): RemoteReviewPolicy {
  if (options.deleteReview) return { kind: "delete" };
  if (options.keepReview) return { kind: "keep", reason: "keep-review" };
  if (config.deleteReviewAfterMerge === false) return { kind: "keep", reason: "setting" };
  return { kind: "if-merged-author", read, local, tip };
}

/** End a diagnostic as a sentence, so a following instruction does not run on. */
const sentence = (text: string) => /[.!?]$/u.test(text.trim()) ? text.trim() : `${text.trim()}.`;
const message = (error: unknown) => safeDiagnostic(error instanceof Error ? error.message : "no detail");

/**
 * Refuse `--delete-review` before any mutation when it cannot work: no branch, a branch
 * name that cannot name a review ref, or no review remote.
 */
export function assertReviewDeletable(
  repository: RepositoryContext, config: RepositoryConfig, branch: string | null,
): { remote: string; ref: string } {
  if (branch === null) throw new Error("--delete-review needs a worktree on a branch; this worktree has a detached HEAD.");
  let ref: string;
  try { ref = reviewRef(branch); } catch { throw new Error(`--delete-review cannot name a review ref for branch ${JSON.stringify(branch)}.`); }
  try { return { remote: reviewRemote(repository, config), ref }; }
  catch (error) { throw new Error(`--delete-review needs a review remote: ${message(error)}`); }
}

/**
 * The local review ref and one fetched copy per configured remote; both names can hold
 * slashes, so no glob. With remotes such as origin and origin/x, the copy for one pair
 * can share its name with another pair's copy; Git refs cannot tell them apart.
 */
function localCandidates(repository: RepositoryContext, branch: string): string[] {
  const refs = [reviewRef(branch)];
  for (const remote of repository.remotes) {
    try { refs.push(fetchedRef(remote.name, branch)); } catch { /* a remote name that cannot name a ref has no copy */ }
  }
  return refs;
}

async function deleteLocal(git: ReviewGit, candidates: readonly string[], report: Pick<ReviewCleanupReport, "deletedRefs" | "retainedRefs">): Promise<void> {
  const listed = await git.run(["for-each-ref", "--format=%(objectname) %(refname)", ...candidates]);
  if (listed.exitCode !== 0) {
    for (const ref of candidates) report.retainedRefs.push({ ref, diagnostic: "Git could not list review refs." });
    return;
  }
  // for-each-ref also lists refs below a pattern, such as the review of feature/x for feature.
  const present = listed.stdout.split("\n").map(line => line.split(" ")).filter(([, ref]) => ref !== undefined && candidates.includes(ref));
  for (const [commit, ref] of present) {
    const deleted = await git.run(["update-ref", "--no-deref", "-d", ref!, commit!]);
    if (deleted.exitCode === 0) report.deletedRefs.push({ ref: ref!, commit: commit! });
    else report.retainedRefs.push({ ref: ref!, diagnostic: safeDiagnostic(deleted.stderr.split("\n")[0] || "Git refused to delete it.") });
  }
}

type RemoteReport = NonNullable<ReviewCleanupReport["remote"]>;

const kept = (name: string, ref: string, reason: ReviewKeepReason, pullRequest: RemoteReport["pullRequest"] = null,
  diagnostic: string | null = null): RemoteReport => ({ name, ref, outcome: "kept", reason, pullRequest, diagnostic });

/** A network failure as a keep reason: the review stays when its fate cannot be settled. */
const unreachable = (error: unknown): "offline" | "sign-in-needed" =>
  error instanceof ReviewNetworkFailure && error.signIn ? "sign-in-needed" : "offline";

/** Why a review must be kept, or null when the signed-in login's own pull request merged the deleted tip. */
async function keepReason(git: ReviewGit, found: ReviewPullRequest | null, tip: string | null): Promise<ReviewKeepReason | null> {
  if (found === null) return "no-pull-request";
  if (!found.viewerIsAuthor) return "not-author";
  if (found.state !== "merged") return "not-merged";
  // A reused branch name can carry an old merged pull request of the same author; only work the merge
  // carried counts: the deleted tip is the merged head, or Git knows it to be one of its ancestors
  // (the head gained a suggestion or update commit on the host that was fetched but never pulled).
  if (tip === null || found.headCommit === null) return "different-commit";
  return await mergedTip(git, found.headCommit, tip) ? null : "different-commit";
}

/** Whether a pull request's head, which Bitbucket may abbreviate, is the tip or Git knows it to descend from the tip. */
async function mergedTip(git: ReviewGit, head: string, tip: string): Promise<boolean> {
  // A prefix of the tip matches without the head being fetched.
  if (head === tip || (head.length < tip.length && tip.startsWith(head))) return true;
  // Git prefers a ref named like an abbreviated hash, so the resolved commit must still start with it.
  const full = await git.resolve(head).catch(() => null);
  return full !== null && full.startsWith(head) && await git.isAncestor(tip, full).catch(() => false);
}

/**
 * The default: list the remote's review first, so a branch without one makes no pull request
 * request and prints nothing; then delete it only for the merged author. A network
 * failure keeps it; only a refusal by the remote fails.
 */
async function mergedAuthorOutcome(
  repository: RepositoryContext, git: ReviewGit, branch: string, remote: string, ref: string,
  policy: Extract<RemoteReviewPolicy, { kind: "if-merged-author" }>, hadLocal: boolean, announce: (line: string) => void,
): Promise<ReviewCleanupReport["remote"]> {
  try { if (!(await git.listRemote(remote, ref)).has(ref)) return null; }
  catch (error) { return hadLocal ? kept(remote, ref, unreachable(error), null, message(error)) : null; }
  const authorship = await policy.read(repository, remote, [{ branch, local: policy.local }]);
  if (authorship.outcome === "failed") {
    return kept(remote, ref, authorship.reason === "failed" ? "lookup-failed" : authorship.reason, null, safeDiagnostic(authorship.diagnostic));
  }
  const found = authorship.pullRequests[0] ?? null;
  const pullRequest = found && { number: found.number, url: found.url, state: found.state };
  const reason = await keepReason(git, found, policy.tip);
  if (reason !== null) return kept(remote, ref, reason, pullRequest);
  announce(`PR #${found!.number} merged and you are its author: deleting the remote review and every reviewer's decisions for everyone.`);
  return deleteAsAuthor(git, remote, ref, pullRequest);
}

/** Delete a merged author's review; a network failure keeps it, only a refusal fails. */
async function deleteAsAuthor(git: ReviewGit, remote: string, ref: string, pullRequest: RemoteReport["pullRequest"]): Promise<RemoteReport> {
  try {
    const outcome = await git.deleteRemote(remote, ref);
    return { name: remote, ref, outcome: outcome === "deleted" ? "deleted-merged-author" : "absent", reason: null, pullRequest, diagnostic: null };
  } catch (error) {
    if (error instanceof ReviewNetworkFailure && !(error instanceof ReviewPushRefused)) {
      return kept(remote, ref, unreachable(error), pullRequest, message(error));
    }
    return { name: remote, ref, outcome: "failed", reason: null, pullRequest, diagnostic: message(error) };
  }
}

async function remoteOutcome(
  repository: RepositoryContext, config: RepositoryConfig, git: ReviewGit, branch: string, ref: string,
  policy: RemoteReviewPolicy, hadLocal: boolean, announce: (line: string) => void,
): Promise<ReviewCleanupReport["remote"]> {
  let remote: string;
  try { remote = reviewRemote(repository, config); }
  catch {
    return policy.kind === "delete"
      ? { name: "", ref, outcome: "failed", reason: null, pullRequest: null, diagnostic: "No remote is selected for reviews." } : null;
  }
  if (policy.kind === "keep") return hadLocal ? kept(remote, ref, policy.reason) : null;
  if (policy.kind === "if-merged-author") return mergedAuthorOutcome(repository, git, branch, remote, ref, policy, hadLocal, announce);
  try {
    const outcome = await git.deleteRemote(remote, ref);
    return { name: remote, ref, outcome: outcome === "deleted" ? "deleted-requested" : "absent", reason: null, pullRequest: null, diagnostic: null };
  } catch (error) {
    return { name: remote, ref, outcome: "failed", reason: null, pullRequest: null, diagnostic: message(error) };
  }
}

/**
 * Delete a deleted branch's local review refs, then settle its review on the review remote
 * by `policy`. Run only after the worktree and branch are gone. `announce` prints a line
 * before a deletion the user did not ask for by flag. Never throws: failures are in the
 * report, so callers can finish their output before exiting non-zero.
 */
export async function cleanUpReview(
  repository: RepositoryContext, config: RepositoryConfig, branch: string, policy: RemoteReviewPolicy,
  announce: (line: string) => void = () => {},
): Promise<ReviewCleanupReport> {
  let ref: string;
  try { ref = reviewRef(branch); } catch { return { branch, deletedRefs: [], retainedRefs: [], remote: null, failed: false }; }
  const report: ReviewCleanupReport = { branch, ...await deleteLocalReviewRefs(repository, branch), remote: null, failed: false };
  const git = new ReviewGit(repository.primaryWorktreeRoot);
  report.remote = await remoteOutcome(repository, config, git, branch, ref, policy,
    report.deletedRefs.length + report.retainedRefs.length > 0, announce);
  report.failed = report.retainedRefs.length > 0 || report.remote?.outcome === "failed";
  return report;
}

/**
 * After `done` removed a worktree: print the kept line when it kept the branch, or clean up
 * the deleted branch's review refs by `policy` and print what happened. Returns the error to
 * fail with once the caller has finished its output, if any.
 */
export async function settleReview(
  repository: RepositoryContext, config: RepositoryConfig,
  result: Pick<CleanupResult, "deletedLocalBranch" | "retainedLocalBranch"> & Partial<Pick<CleanupResult, "removedWorktreePath">>,
  policy: RemoteReviewPolicy, io: CommandIO,
  record: (report: ReviewCleanupReport) => void = () => {},
  clean: typeof cleanUpReview = cleanUpReview,
): Promise<string | null> {
  if (result.deletedLocalBranch === null) {
    const line = result.retainedLocalBranch === null ? null : await describeKeptBranchReview(repository, config, result.retainedLocalBranch);
    if (line !== null) io.stdout(line + "\n");
    return null;
  }
  const report = await clean(repository, config, result.deletedLocalBranch, policy, line => io.stdout(line + "\n"));
  record(report);
  const described = describeReviewCleanup(report, result.removedWorktreePath !== undefined);
  if (described.lines.length) io.stdout(described.lines.join("\n") + "\n");
  return described.error;
}

/** The terminal line for a branch `done` kept: its review refs stay too. Null when it has no local review. */
async function describeKeptBranchReview(repository: RepositoryContext, config: RepositoryConfig, branch: string): Promise<string | null> {
  let candidates: string[];
  let remote: string;
  try { candidates = localCandidates(repository, branch); remote = reviewRemote(repository, config); } catch { return null; }
  const listed = await new ReviewGit(repository.primaryWorktreeRoot).run(["for-each-ref", "--format=%(refname)", ...candidates]).catch(() => null);
  if (listed === null || !listed.stdout.split("\n").some(ref => candidates.includes(ref))) return null;
  return `Kept the review ${candidates[0]} on ${remote} and its local refs: the local branch was kept.`
    + ` To delete it and every reviewer's decisions for everyone, run timber review delete --branch ${branch}`;
}

const pullRequestState = (state: ReviewPullRequest["state"]) =>
  state === "closed" ? "closed without merging" : state === "draft" ? "a draft" : state === "merged" ? "merged" : "open";

/** Reasons with fixed wording; the others carry the network or lookup diagnostic. */
const keptWording: Partial<Record<ReviewKeepReason, (pull: string, remote: RemoteReport, branch: string) => string>> = {
  "not-author": pull => `${pull} was opened by someone else, so only its author can delete the review.`,
  "not-merged": (pull, remote) => `${pull} is ${pullRequestState(remote.pullRequest?.state ?? "open")}.`,
  "different-commit": pull => `${pull} merged a different commit than the deleted branch's last commit.`,
  "no-pull-request": (_pull, _remote, branch) => `no pull request from ${branch} was found.`,
  "keep-review": () => "--keep-review was given.",
  "setting": () => "delete_review_after_merge is false.",
};

/** Why a review was kept, as a sentence. */
function keptBecause(remote: RemoteReport, branch: string): string {
  const pull = remote.pullRequest === null ? "the pull request" : `pull request #${remote.pullRequest.number}`;
  const wording = remote.reason === null ? undefined : keptWording[remote.reason];
  return wording ? wording(pull, remote, branch) : sentence(remote.diagnostic ?? "who opened the pull request could not be read");
}

/** The command that deletes a kept review, when the user may run one. */
function deleteHint(remote: RemoteReport, branch: string): string {
  const lead = " To delete it and every reviewer's decisions for everyone, run";
  if (remote.reason === "not-author") return "";
  if (remote.reason === "no-pull-request" || remote.reason === "not-github") return `${lead} git push ${remote.name} :${remote.ref}`;
  return `${lead} timber review delete --branch ${branch}`;
}

/** The remote outcome as a line, and whether it is a problem to exit with. */
function remoteLine(remote: RemoteReport, branch: string): { line: string; problem: boolean } {
  switch (remote.outcome) {
    case "kept": return { line: `Kept the review ${remote.ref} on ${remote.name}: ${keptBecause(remote, branch)}${deleteHint(remote, branch)}`, problem: false };
    case "absent": return { line: `${remote.name} has no review ${remote.ref}; nothing to delete there`, problem: false };
    case "failed": return { problem: true, line: remote.name === ""
      ? `The review ${remote.ref} was not deleted on a remote: ${sentence(remote.diagnostic ?? "")}`
      : `The review ${remote.ref} was not deleted on ${remote.name}: ${sentence(remote.diagnostic ?? "")} Delete it with git push ${remote.name} :${remote.ref}` };
    default: return { line: `Deleted the review ${remote.ref} and every reviewer's decisions on ${remote.name}`, problem: false };
  }
}

/** Terminal lines for a report, and the error to exit with when a ref was left behind. */
function describeReviewCleanup(report: ReviewCleanupReport, removedWorktree: boolean): { lines: string[]; error: string | null } {
  const lines = report.deletedRefs.map(({ ref, commit }) => `Deleted local review ref ${ref} (was ${commit})`);
  const problems = report.retainedRefs.map(({ ref, diagnostic }) =>
    `Could not delete local review ref ${ref}: ${sentence(diagnostic)} Delete it with git update-ref -d ${ref}`);
  if (report.remote !== null) {
    const { line, problem } = remoteLine(report.remote, report.branch);
    (problem ? problems : lines).push(line);
  }
  return {
    lines,
    error: problems.length === 0 ? null
      : `${removedWorktree ? `The worktree and local branch ${report.branch} were` : `The local branch ${report.branch} was`} removed, but review refs were left behind.\n${problems.join("\n")}`,
  };
}
