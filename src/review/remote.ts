import { randomBytes } from "node:crypto";
import { safeDiagnostic } from "../display";
import type { PullRequestFailureReason } from "../github/pull-requests";
import type { Branch, RepositoryContext } from "../types";
import type { Authorship, ReviewAuthorshipReader, ReviewPullRequest } from "./authorship";
import { deleteLocalReviewRefs } from "./cleanup";
import { ReviewGit, reviewRef } from "./store";

const prefix = "refs/timber/reviews/";
const roundPath = /^rounds\/([1-9][0-9]{0,5})\/review\.json$/u;

/** The parts of a pull request `review list` and `review delete` report. */
type ReviewPullRequestView = Pick<ReviewPullRequest, "number" | "url" | "state" | "author">;

export interface ReviewListEntry {
  branch: string;
  ref: string;
  /** The review commit on the remote. */
  commit: string;
  /** Rounds with a review.json. */
  rounds: number;
  pullRequest: ReviewPullRequestView | null;
  /** Null when the pull request lookup failed; false when there is no pull request. */
  viewerIsAuthor: boolean | null;
}

interface ReviewListRecord {
  schemaVersion: 1;
  remote: string;
  /** Whether pull requests could be read; when failed, every entry's pullRequest and viewerIsAuthor are null. */
  pullRequests: { outcome: "read" | "failed"; reason: PullRequestFailureReason | null; diagnostic: string | null };
  reviews: ReviewListEntry[];
}

const view = (found: ReviewPullRequest): ReviewPullRequestView =>
  ({ number: found.number, url: found.url, state: found.state, author: found.author });

const localOf = (branches: readonly Branch[], name: string) =>
  branches.find(branch => branch.kind === "local" && branch.name === name) ?? null;

/** Rounds in a review commit, read from its tree alone. */
async function roundCount(git: ReviewGit, commit: string): Promise<number> {
  return [...(await git.tree(commit)).keys()].filter(path => roundPath.test(path)).length;
}

/**
 * Every review on `remote`, each with its round count and the pull request from its branch.
 * Fetches every review, screenshots included, into a private namespace that is deleted after
 * reading, so no fetched copy is left behind. Throws when the remote cannot be read.
 */
export async function listReviews(
  repository: RepositoryContext, remote: string, read: ReviewAuthorshipReader, branches: readonly Branch[],
): Promise<ReviewListRecord> {
  const git = new ReviewGit(repository.primaryWorktreeRoot);
  const listed = [...(await git.listRemote(remote, `${prefix}*`)).keys()].flatMap(ref => {
    if (!ref.startsWith(prefix)) return [];
    const branch = ref.slice(prefix.length);
    try { return reviewRef(branch) === ref ? [branch] : []; } catch { return []; }
  }).sort();
  const record: ReviewListRecord = { schemaVersion: 1, remote,
    pullRequests: { outcome: "read", reason: null, diagnostic: null }, reviews: [] };
  if (listed.length === 0) return record;
  const namespace = `refs/timber/review-list/${randomBytes(6).toString("hex")}/`;
  try {
    await git.fetchAll(remote, namespace);
    for (const branch of listed) {
      const commit = await git.resolve(`${namespace}${branch}`);
      if (commit === null) continue;
      record.reviews.push({ branch, ref: `${prefix}${branch}`, commit, rounds: await roundCount(git, commit),
        pullRequest: null, viewerIsAuthor: null });
    }
  } finally {
    const scratch = await git.run(["for-each-ref", "--format=%(refname)", namespace]).catch(() => null);
    for (const ref of scratch?.stdout.split("\n").filter(Boolean) ?? []) await git.drop(ref);
  }
  const authorship = await read(repository, remote, record.reviews.map(entry => ({ branch: entry.branch, local: localOf(branches, entry.branch) })));
  if (authorship.outcome === "failed") {
    record.pullRequests = { outcome: "failed", reason: authorship.reason, diagnostic: safeDiagnostic(authorship.diagnostic) };
    return record;
  }
  record.reviews.forEach((entry, index) => {
    const found = authorship.pullRequests[index] ?? null;
    entry.pullRequest = found && view(found);
    entry.viewerIsAuthor = found !== null && found.viewerIsAuthor;
  });
  return record;
}

type ReviewDeleteReason = "not-author" | "no-pull-request" | PullRequestFailureReason | "confirmation-needed";

export interface ReviewDeleteRecord {
  schemaVersion: 1;
  branch: string;
  remote: string;
  ref: string;
  outcome: "deleted" | "absent" | "cancelled" | "refused" | "failed";
  /** Set only when refused. */
  reason: ReviewDeleteReason | null;
  pullRequest: ReviewPullRequestView | null;
  /** Local review refs deleted after the remote one, each with the commit it held. */
  deletedRefs: { ref: string; commit: string }[];
  retainedRefs: { ref: string; diagnostic: string }[];
  diagnostic: string | null;
}

/** Asks whether to delete; null when no terminal can ask. */
type ReviewDeleteConfirm = ((question: string) => Promise<boolean>) | null;

/** Why the signed-in login may not delete the review, or null when it opened the pull request. */
function authorRefusal(authorship: Authorship, branch: string): { reason: ReviewDeleteReason; diagnostic: string } | null {
  if (authorship.outcome === "failed") return { reason: authorship.reason, diagnostic: safeDiagnostic(authorship.diagnostic) };
  const found = authorship.pullRequests[0] ?? null;
  if (found === null) {
    return { reason: "no-pull-request", diagnostic: `No pull request from ${branch} was found, so who may delete its review cannot be checked.` };
  }
  if (!found.viewerIsAuthor) {
    return { reason: "not-author",
      diagnostic: `Pull request #${found.number} was opened by ${authorship.host === "github" && found.author !== null ? found.author : "another account"}, not the signed-in login; only its author can delete the review.` };
  }
  return null;
}

const failure = (error: unknown) => safeDiagnostic(error instanceof Error ? error.message : "no detail");

/** List, confirm and delete the remote ref; the outcome and, when it failed, why. */
async function deleteRemoteReview(git: ReviewGit, remote: string, ref: string, confirm: ReviewDeleteConfirm):
  Promise<Pick<ReviewDeleteRecord, "outcome" | "reason" | "diagnostic">> {
  let present: boolean;
  try { present = (await git.listRemote(remote, ref)).has(ref); }
  catch (error) { return { outcome: "failed", reason: null, diagnostic: failure(error) }; }
  if (!present) return { outcome: "absent", reason: null, diagnostic: null };
  if (confirm === null) {
    return { outcome: "refused", reason: "confirmation-needed", diagnostic: "Deleting a review needs confirmation; run in a terminal or pass --yes." };
  }
  if (!await confirm(`Delete the review ${ref} on ${remote}? This deletes every reviewer's decisions for everyone.`)) {
    return { outcome: "cancelled", reason: null, diagnostic: null };
  }
  try { return { outcome: await git.deleteRemote(remote, ref), reason: null, diagnostic: null }; }
  catch (error) { return { outcome: "failed", reason: null, diagnostic: failure(error) }; }
}

/**
 * Delete one branch's review on `remote`, only when the signed-in GitHub login or Bitbucket account opened
 * the pull request from it. Nothing is touched when authorship cannot be read. After the
 * remote deletion, the local review refs go too, so a later sync cannot push it back.
 */
export async function deleteReview(
  repository: RepositoryContext, remote: string, branch: string, read: ReviewAuthorshipReader, local: Branch | null,
  confirm: ReviewDeleteConfirm,
): Promise<ReviewDeleteRecord> {
  const ref = reviewRef(branch);
  const authorship = await read(repository, remote, [{ branch, local }]);
  const found = authorship.outcome === "read" ? authorship.pullRequests[0] ?? null : null;
  const record: ReviewDeleteRecord = { schemaVersion: 1, branch, remote, ref, outcome: "refused", reason: null,
    pullRequest: found && view(found), deletedRefs: [], retainedRefs: [], diagnostic: null };
  const refusal = authorRefusal(authorship, branch);
  if (refusal !== null) return { ...record, ...refusal };
  const settled = { ...record, ...await deleteRemoteReview(new ReviewGit(repository.primaryWorktreeRoot), remote, ref, confirm) };
  // Only after a deletion: with the remote absent, local refs may hold the only copy of unsynced decisions.
  if (settled.outcome !== "deleted") return settled;
  return { ...settled, ...await deleteLocalReviewRefs(repository, branch) };
}
