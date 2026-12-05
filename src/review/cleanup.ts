import { safeDiagnostic } from "../display";
import type { RepositoryConfig, RepositoryContext } from "../types";
import { reviewRemote } from "./service";
import { fetchedRef, ReviewGit, reviewRef } from "./store";

/** What `done` did with a deleted branch's review refs, for the terminal and the machine record. */
export interface ReviewCleanupReport {
  branch: string;
  /** Local refs deleted, each with the commit it held, so `git update-ref <ref> <commit>` restores it. */
  deletedRefs: { ref: string; commit: string }[];
  /** Local refs that could not be deleted. */
  retainedRefs: { ref: string; diagnostic: string }[];
  /** The review on the review remote; null when nothing points to one and no deletion was asked for. */
  remote: {
    name: string;
    ref: string;
    outcome: "kept" | "deleted" | "absent" | "failed";
    diagnostic: string | null;
  } | null;
  /** True when a ref was left behind that `done` meant to delete. */
  failed: boolean;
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

async function deleteLocal(git: ReviewGit, candidates: readonly string[], report: ReviewCleanupReport): Promise<void> {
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

/** The remote review: deleted when asked, otherwise named as kept when a local copy showed it exists. */
async function remoteOutcome(
  repository: RepositoryContext, config: RepositoryConfig, git: ReviewGit, ref: string, deleteRemote: boolean, hadLocal: boolean,
): Promise<ReviewCleanupReport["remote"]> {
  let remote: string;
  try { remote = reviewRemote(repository, config); }
  catch { return deleteRemote ? { name: "", ref, outcome: "failed", diagnostic: "No remote is selected for reviews." } : null; }
  if (!deleteRemote) return hadLocal ? { name: remote, ref, outcome: "kept", diagnostic: null } : null;
  try { return { name: remote, ref, outcome: await git.deleteRemote(remote, ref), diagnostic: null }; }
  catch (error) { return { name: remote, ref, outcome: "failed", diagnostic: message(error) }; }
}

/**
 * Delete a deleted branch's local review refs and, when asked, its review on the review
 * remote. Run only after the worktree and branch are gone. Never throws: failures are
 * in the report, so callers can finish their output before exiting non-zero.
 */
export async function cleanUpReview(
  repository: RepositoryContext, config: RepositoryConfig, branch: string, deleteRemote: boolean,
): Promise<ReviewCleanupReport> {
  const report: ReviewCleanupReport = { branch, deletedRefs: [], retainedRefs: [], remote: null, failed: false };
  let candidates: string[];
  try { candidates = localCandidates(repository, branch); } catch { return report; }
  const git = new ReviewGit(repository.primaryWorktreeRoot);
  try { await deleteLocal(git, candidates, report); }
  catch (error) { for (const ref of candidates) report.retainedRefs.push({ ref, diagnostic: message(error) }); }

  report.remote = await remoteOutcome(repository, config, git, candidates[0]!, deleteRemote, report.deletedRefs.length + report.retainedRefs.length > 0);
  report.failed = report.retainedRefs.length > 0 || report.remote?.outcome === "failed";
  return report;
}

/** Terminal lines for a report, and the error to exit with when a ref was left behind. */
export function describeReviewCleanup(report: ReviewCleanupReport): { lines: string[]; error: string | null } {
  const lines = report.deletedRefs.map(({ ref, commit }) => `Deleted local review ref ${ref} (was ${commit})`);
  const problems = report.retainedRefs.map(({ ref, diagnostic }) =>
    `Could not delete local review ref ${ref}: ${sentence(diagnostic)} Delete it with git update-ref -d ${ref}`);
  const remote = report.remote;
  if (remote?.outcome === "kept") {
    lines.push(`Kept any review ${remote.ref} on ${remote.name}; to delete it and every reviewer's decisions for everyone, run git push ${remote.name} :${remote.ref}`);
  } else if (remote?.outcome === "deleted") {
    lines.push(`Deleted the review ${remote.ref} and every reviewer's decisions on ${remote.name}`);
  } else if (remote?.outcome === "absent") {
    lines.push(`${remote.name} has no review ${remote.ref}; nothing to delete there`);
  } else if (remote?.outcome === "failed") {
    problems.push(remote.name === ""
      ? `The review ${remote.ref} was not deleted on a remote: ${sentence(remote.diagnostic ?? "")}`
      : `The review ${remote.ref} was not deleted on ${remote.name}: ${sentence(remote.diagnostic ?? "")} Delete it with git push ${remote.name} :${remote.ref}`);
  }
  return {
    lines,
    error: problems.length === 0 ? null
      : `The worktree and local branch ${report.branch} were removed, but review refs were left behind.\n${problems.join("\n")}`,
  };
}
