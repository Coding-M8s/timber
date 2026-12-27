import { readBitbucketPullRequestComments } from "../bitbucket/pull-request-comments";
import { readBitbucketPullRequests } from "../bitbucket/pull-requests";
import { readGithubPullRequestComments } from "../github/pull-request-comments";
import type { PullRequestComment, PullRequestComments } from "../github/pull-request-comments";
import { readPullRequests } from "../github/pull-requests";
import type { PullRequestFailureReason, PullRequestSummary } from "../github/pull-requests";
import type { PullRequestRepository } from "../github/repository";
import { readForBranch } from "./branch";
import type { AppBranchServices, BranchReads } from "./branch";

interface AppPullRequestCommentsRecord {
  schemaVersion: 1;
  branch: string;
  /** The github.com or bitbucket.org repository the pull request was read from; null when none was selected. */
  pullRequestRepository: PullRequestRepository | null;
  outcome: "found" | "none" | "failed";
  /** Non-null only when failed. */
  reason: PullRequestFailureReason | null;
  diagnostic: string | null;
  /** The branch's open or draft pull request; non-null only when found. */
  pullRequest: { number: number; url: string; state: "open" | "draft"; headCommit: string | null } | null;
  /** False when the host had more comments than Timber reads in one call. */
  complete: boolean;
  comments: PullRequestComment[];
}

export type AppPullRequestCommentServices = AppBranchServices;

interface Found { pullRequest: PullRequestSummary & { state: "open" | "draft" }; read: PullRequestComments }

const open = (summary: PullRequestSummary | null | undefined): summary is Found["pullRequest"] =>
  summary?.state === "open" || summary?.state === "draft";

/** The branch's open pull request and its comments, or null when it has none. */
function reads(services: AppPullRequestCommentServices): BranchReads<Found> {
  return {
    github: async (repository, head, token, signal) => {
      const [summary] = await readPullRequests(repository, [head], token, services.github, signal);
      if (!open(summary)) return null;
      return { pullRequest: summary, read: await readGithubPullRequestComments(repository, summary.number, token, services.github, signal) };
    },
    bitbucket: async (repository, head, runtime, signal) => {
      const [summary] = await readBitbucketPullRequests(repository, [head], runtime, signal);
      if (!open(summary)) return null;
      return { pullRequest: summary,
        read: await readBitbucketPullRequestComments(repository, summary.number, summary.headCommit, runtime, signal) };
    },
  };
}

const byCreation = (left: PullRequestComment, right: PullRequestComment) =>
  (Date.parse(left.createdAt) || 0) - (Date.parse(right.createdAt) || 0);

/**
 * Every comment on the open pull request of `branch`, read from the repository
 * containing `cwd`. Never prompts, writes, fetches or changes a ref.
 */
export async function readAppPullRequestComments(cwd: string, branch: string,
  services: AppPullRequestCommentServices): Promise<AppPullRequestCommentsRecord> {
  const record: AppPullRequestCommentsRecord = { schemaVersion: 1, branch, pullRequestRepository: null, outcome: "none",
    reason: null, diagnostic: null, pullRequest: null, complete: true, comments: [] };
  const answer = await readForBranch(cwd, branch, services, record, "Pull request comments lookup failed.", reads(services));
  if (!answer?.found) return record;
  const { pullRequest: { number, url, state, headCommit }, read } = answer.found;
  return Object.assign(record, { outcome: "found", pullRequest: { number, url, state, headCommit },
    complete: read.complete, comments: [...read.comments].sort(byCreation) });
}
