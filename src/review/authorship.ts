import { headsFor } from "../app-pr/read";
import type { GithubRuntime } from "../github/client";
import { PullRequestLookupFailure, readPullRequests, readPullRequestToken } from "../github/pull-requests";
import type { PullRequestFailureReason, PullRequestSummary } from "../github/pull-requests";
import { pullRequestRepositoryOfRemote } from "../github/repository";
import type { RemoteReader } from "../github/repository";
import type { Branch, RepositoryContext } from "../types";

/** The pull request from a review's branch, as far as deleting the review needs it. */
export interface ReviewPullRequest {
  number: number;
  url: string;
  state: PullRequestSummary["state"];
  /** The GitHub login that opened it; null when the account is gone. */
  author: string | null;
  /** Whether the signed-in GitHub login opened it. */
  viewerIsAuthor: boolean;
  /** The head commit GitHub holds for it. */
  headCommit: string | null;
}

/** One answer per branch asked about (null: no pull request), or why authorship cannot be read at all. */
export type Authorship =
  | { outcome: "read"; pullRequests: (ReviewPullRequest | null)[] }
  | { outcome: "failed"; reason: PullRequestFailureReason; diagnostic: string };

/** A branch to look up, with its local branch when it is still known, so its upstream names the head as `__app-pr` does. */
interface AuthorshipLookup { branch: string; local: Branch | null }

export type ReviewAuthorshipReader = (repository: RepositoryContext, remote: string, lookups: readonly AuthorshipLookup[]) => Promise<Authorship>;

const failed = (reason: PullRequestFailureReason, diagnostic: string): Authorship => ({ outcome: "failed", reason, diagnostic });

/**
 * Pull requests opened from each branch into the review remote's github.com repository,
 * read with the GitHub CLI login or GH_TOKEN. Read-only; never prompts. `read` resolves
 * remote URLs, so tests can name a github.com repository while Git talks to a local one.
 */
export function githubAuthorship(runtime: GithubRuntime, read?: RemoteReader): ReviewAuthorshipReader {
  return async (repository, remote, lookups) => {
    const notGithub = `The review remote ${JSON.stringify(remote)} is not a github.com repository, so who opened the pull request cannot be read.`;
    let base;
    try { base = await pullRequestRepositoryOfRemote(repository, remote, "review", false, read); }
    catch { return failed("not-github", notGithub); }
    if (base.host !== "github") return failed("not-github", notGithub);
    if (lookups.length === 0) return { outcome: "read", pullRequests: [] };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = () => new PullRequestLookupFailure("offline", "GitHub did not answer in time; check connectivity and try again.");
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(late()); }, runtime.timeoutMs);
    });
    const lookup = async () => {
      const heads = await headsFor(repository, base, lookups.flatMap(entry => entry.local ? [entry.local] : []),
        lookups.map(entry => entry.branch), read);
      const token = await readPullRequestToken(runtime, controller.signal);
      const found = await readPullRequests({ owner: base.owner, name: base.name },
        lookups.map(entry => { const head = heads.get(entry.branch)!; return { owner: head.owner, branch: head.branch }; }),
        token, runtime, controller.signal);
      return found.map((summary): ReviewPullRequest | null => summary === null ? null : {
        number: summary.number, url: summary.url, state: summary.state, author: summary.author,
        viewerIsAuthor: summary.viewerIsAuthor === true, headCommit: summary.headCommit,
      });
    };
    try {
      return { outcome: "read", pullRequests: await Promise.race([lookup(), deadline]) };
    } catch (error) {
      if (error instanceof PullRequestLookupFailure) return failed(error.reason, error.message);
      if (controller.signal.aborted) return failed("offline", late().message);
      return failed("failed", "Reading the pull request from GitHub failed.");
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
}
