import { readBitbucketPullRequestHistory } from "../bitbucket/pull-request-history";
import { findBitbucketPullRequest } from "../bitbucket/pull-requests";
import { readGithubPullRequestHistory } from "../github/pull-request-history";
import type { PullRequestHistory } from "../github/pull-request-history";
import { readPullRequests } from "../github/pull-requests";
import type { PullRequestFailureReason, PullRequestSummary } from "../github/pull-requests";
import type { PullRequestRepository } from "../github/repository";
import { readForBranch } from "./branch";
import type { AppBranchServices, BranchReads } from "./branch";

type Found = PullRequestHistory & { number: number; url: string; state: PullRequestSummary["state"] };

interface AppPullRequestHistoryRecord {
  schemaVersion: 1;
  branch: string;
  /** The github.com or bitbucket.org repository the pull request was read from; null when none was selected. */
  pullRequestRepository: PullRequestRepository | null;
  outcome: "found" | "none" | "failed";
  /** Non-null only when failed. */
  reason: PullRequestFailureReason | null;
  diagnostic: string | null;
  /** The pull request `__app-pr` shows for the branch, open or not; non-null only when found. */
  pullRequest: Found | null;
}

export type AppPullRequestHistoryServices = AppBranchServices & {
  /** The clock that decides whether a head is too old for its missing checks to be believed. */
  now?: () => number;
};

/** The branch's pull request and its history, or null when it has none. */
function reads(services: AppPullRequestHistoryServices): BranchReads<Found> {
  const now = services.now ?? Date.now;
  return {
    github: async (repository, head, token, signal) => {
      const [summary] = await readPullRequests(repository, [head], token, services.github, signal);
      if (!summary) return null;
      const { number, url, state } = summary;
      return { number, url, state,
        ...await readGithubPullRequestHistory(repository, number, token, services.github, signal, now()) };
    },
    bitbucket: async (repository, head, runtime, signal) => {
      const found = await findBitbucketPullRequest(repository, head, runtime, signal);
      if (!found) return null;
      return { number: found.id, url: found.url,
        ...await readBitbucketPullRequestHistory(repository, found.id, runtime, signal, now()) };
    },
  };
}

/**
 * When the pull request of `branch` was opened and merged, and how its first checks
 * ended, read from the repository containing `cwd`. Never prompts, writes, fetches or
 * changes a ref.
 */
export async function readAppPullRequestHistory(cwd: string, branch: string,
  services: AppPullRequestHistoryServices): Promise<AppPullRequestHistoryRecord> {
  const record: AppPullRequestHistoryRecord = { schemaVersion: 1, branch, pullRequestRepository: null, outcome: "none",
    reason: null, diagnostic: null, pullRequest: null };
  const answer = await readForBranch(cwd, branch, services, record, "Pull request history lookup failed.", reads(services));
  return answer?.found ? Object.assign(record, { outcome: "found", pullRequest: answer.found }) : record;
}
