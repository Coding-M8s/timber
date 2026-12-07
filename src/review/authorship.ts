import { headsFor, lookupBitbucketLogin, withLookupDeadline } from "../app-pr/read";
import { accountTimeout, BitbucketAccountRefused, readBitbucketAccount } from "../bitbucket/account";
import type { BitbucketRuntime } from "../bitbucket/client";
import { readBitbucketPullRequests } from "../bitbucket/pull-requests";
import type { GithubRuntime } from "../github/client";
import { PullRequestLookupFailure, readPullRequests, readPullRequestToken } from "../github/pull-requests";
import type { PullRequestFailureReason, PullRequestSummary } from "../github/pull-requests";
import { pullRequestRepositoryOfRemote } from "../github/repository";
import type { PullRequestRepository, RemoteReader } from "../github/repository";
import type { Branch, RepositoryContext } from "../types";

/** The pull request from a review's branch, as far as deleting the review needs it. */
export interface ReviewPullRequest {
  number: number;
  url: string;
  state: PullRequestSummary["state"];
  /** The GitHub login, or Bitbucket account ID, that opened it; null when the account is gone. */
  author: string | null;
  /** Whether the signed-in GitHub login or Bitbucket account opened it. */
  viewerIsAuthor: boolean;
  /** The head commit the host holds for it; Bitbucket may give it abbreviated. */
  headCommit: string | null;
}

/** One answer per branch asked about (null: no pull request), or why authorship cannot be read at all. */
export type Authorship =
  | { outcome: "read"; host: PullRequestRepository["host"]; pullRequests: (ReviewPullRequest | null)[] }
  | { outcome: "failed"; reason: PullRequestFailureReason; diagnostic: string };

/** A branch to look up, with its local branch when it is still known, so its upstream names the head as `__app-pr` does. */
interface AuthorshipLookup { branch: string; local: Branch | null }

export type ReviewAuthorshipReader = (repository: RepositoryContext, remote: string, lookups: readonly AuthorshipLookup[]) => Promise<Authorship>;

/** How each host is reached: the GitHub CLI login or GH_TOKEN, and the Bitbucket login. */
interface AuthorshipRuntimes { github: GithubRuntime; bitbucket: BitbucketRuntime }

const failed = (reason: PullRequestFailureReason, diagnostic: string): Authorship => ({ outcome: "failed", reason, diagnostic });

const hostName = { github: "GitHub", bitbucket: "Bitbucket" } as const;

type Heads = Map<string, { owner: string; name: string; branch: string }>;

/** GitHub reports whether the signed-in login opened each pull request. */
async function githubPullRequests(runtime: GithubRuntime, base: PullRequestRepository, names: readonly string[], heads: Heads,
  signal: AbortSignal): Promise<(ReviewPullRequest | null)[]> {
  const token = await readPullRequestToken(runtime, signal);
  const found = await readPullRequests({ owner: base.owner, name: base.name },
    names.map(name => { const head = heads.get(name)!; return { owner: head.owner, branch: head.branch }; }), token, runtime, signal);
  return found.map(summary => summary === null ? null : { number: summary.number, url: summary.url, state: summary.state,
    author: summary.author, viewerIsAuthor: summary.viewerIsAuthor === true, headCommit: summary.headCommit });
}

/** The signed-in Bitbucket account ID; a refusal or timeout becomes a lookup failure that keeps the review. */
async function bitbucketViewer(runtime: BitbucketRuntime, signal: AbortSignal): Promise<string> {
  try { return (await readBitbucketAccount(runtime, signal)).accountId; }
  catch (error) {
    if (error instanceof BitbucketAccountRefused) {
      throw new PullRequestLookupFailure(error.status === 401 ? "sign-in-needed" : "failed",
        error.status === 403 ? `Who opened the pull request cannot be checked: ${error.message}` : error.message);
    }
    if (signal.aborted || (error instanceof Error && error.message === accountTimeout)) {
      throw new PullRequestLookupFailure("offline", accountTimeout);
    }
    throw new PullRequestLookupFailure("failed", error instanceof Error ? error.message : "Bitbucket failed while reading your account.");
  }
}

/**
 * Bitbucket does not say whether the login opened a pull request, so its author's account
 * ID is compared with the signed-in account's. The account is read only once a pull request
 * is found, so a branch with none needs no account scope.
 */
async function bitbucketPullRequests(runtime: BitbucketRuntime, base: PullRequestRepository, names: readonly string[], heads: Heads,
  signal: AbortSignal): Promise<(ReviewPullRequest | null)[]> {
  const login = await lookupBitbucketLogin(runtime, signal);
  const signedIn: BitbucketRuntime = { ...runtime, login: async () => login };
  const found = await readBitbucketPullRequests({ owner: base.owner, name: base.name },
    names.map(name => { const head = heads.get(name)!; return { repository: { owner: head.owner, name: head.name }, branch: head.branch }; }),
    signedIn, signal);
  if (found.every(summary => summary === null)) return found.map(() => null);
  const viewer = await bitbucketViewer(signedIn, signal);
  return found.map(summary => summary === null ? null : { number: summary.number, url: summary.url, state: summary.state,
    author: summary.author, viewerIsAuthor: summary.author !== null && summary.author === viewer, headCommit: summary.headCommit });
}

/**
 * Pull requests opened from each branch into the review remote's github.com or bitbucket.org
 * repository, read with Timber's own login for that host. Read-only; never prompts. `read`
 * resolves remote URLs, so tests can name a hosted repository while Git talks to a local one.
 */
export function reviewAuthorship(runtimes: AuthorshipRuntimes, read?: RemoteReader): ReviewAuthorshipReader {
  return async (repository, remote, lookups) => {
    const neither = `The review remote ${JSON.stringify(remote)} is on neither github.com nor bitbucket.org, so who opened the pull request cannot be read.`;
    let base: PullRequestRepository;
    try { base = await pullRequestRepositoryOfRemote(repository, remote, "review", false, read); }
    catch { return failed("not-github", neither); }
    if (lookups.length === 0) return { outcome: "read", host: base.host, pullRequests: [] };
    const host = hostName[base.host];
    const lookup = async (signal: AbortSignal) => {
      const names = lookups.map(entry => entry.branch);
      const heads = await headsFor(repository, base, lookups.flatMap(entry => entry.local ? [entry.local] : []), names, read);
      return base.host === "github"
        ? githubPullRequests(runtimes.github, base, names, heads, signal)
        : bitbucketPullRequests(runtimes.bitbucket, base, names, heads, signal);
    };
    try {
      return { outcome: "read", host: base.host, pullRequests: await withLookupDeadline(host, runtimes[base.host].timeoutMs, lookup) };
    } catch (error) {
      const failure = error as PullRequestLookupFailure;
      return failed(failure.reason, failure.message);
    }
  };
}
