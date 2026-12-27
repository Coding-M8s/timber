import { knownSecrets } from "../app-config/input";
import type { BitbucketRuntime } from "../bitbucket/client";
import type { BitbucketRepository } from "../bitbucket/repository";
import { readPullRequestToken } from "../github/pull-requests";
import type { PullRequestFailureReason, PullRequestHead, PullRequestLookupFailure } from "../github/pull-requests";
import type { GithubRepository, PullRequestRepository } from "../github/repository";
import type { RepositoryContext } from "../types";
import { failRecord, headsFor, hostName, lookupBitbucketLogin, notSupported, selectedPullRequestRepository, withLookupDeadline } from "./read";
import type { AppPullRequestServices } from "./read";

export type AppBranchServices = Omit<AppPullRequestServices, "listWorktreeInventory">;

/** What each host does for one branch once it is signed in; null when the branch has nothing to report. */
export interface BranchReads<T> {
  github(repository: GithubRepository, head: PullRequestHead, token: string, signal: AbortSignal): Promise<T | null>;
  bitbucket(repository: BitbucketRepository, head: { repository: BitbucketRepository; branch: string },
    runtime: BitbucketRuntime, signal: AbortSignal): Promise<T | null>;
}

interface BranchRecord { pullRequestRepository: PullRequestRepository | null }

/** Signs in to the selected host and reads where it holds the branch. */
async function lookup<T>(repository: RepositoryContext, base: PullRequestRepository, branch: string,
  services: AppBranchServices, reads: BranchReads<T>, secrets: string[], signal: AbortSignal): Promise<T | null> {
  const head = (await headsFor(repository, base, await services.listBranches(repository), [branch])).get(branch)!;
  const selected = { owner: base.owner, name: base.name };
  if (base.host === "github") {
    const token = await readPullRequestToken(services.github, signal);
    secrets.push(token);
    return reads.github(selected, { owner: head.owner, branch: head.branch }, token, signal);
  }
  const login = await lookupBitbucketLogin(services.bitbucket, signal);
  secrets.push(login.token, login.email);
  return reads.bitbucket(selected, { repository: { owner: head.owner, name: head.name }, branch: head.branch },
    { ...services.bitbucket, login: async () => login }, signal);
}

/**
 * One read about one branch of the repository containing `cwd`, on the host of its
 * selected remote, within one time limit for the login and every request. No host is
 * contacted and no login read when that remote is on neither github.com nor
 * bitbucket.org. Returns what was found, or null after marking `record` failed.
 */
export async function readForBranch<T>(cwd: string, branch: string, services: AppBranchServices, record: BranchRecord,
  fallback: string, reads: BranchReads<T>): Promise<{ found: T | null } | null> {
  const secrets = knownSecrets(services.env);
  const fail = failRecord(record, secrets);
  const failed = (reason: PullRequestFailureReason, error: unknown, message: string) => { fail(reason, error, message); return null; };
  let repository: RepositoryContext;
  let base: PullRequestRepository | null;
  try {
    repository = await services.discoverRepository(cwd);
    base = await selectedPullRequestRepository(repository, await services.loadConfig(repository));
  } catch (error) {
    return failed("failed", error, "Cannot read this repository.");
  }
  if (base === null) return failed("not-github", new Error(notSupported), notSupported);
  record.pullRequestRepository = base;
  // Credentials read here are secrets too, even when they did not come from the environment.
  const read: string[] = [];
  const host = base;
  const timeoutMs = host.host === "github" ? services.github.timeoutMs : services.bitbucket.timeoutMs;
  try {
    // The caller changes the record from what is returned, so a lookup still settling after the deadline cannot alter it.
    return { found: await withLookupDeadline(hostName[host.host], timeoutMs,
      signal => lookup(repository, host, branch, services, reads, read, signal)) };
  } catch (error) {
    for (const value of read) if (value) secrets.push(value);
    secrets.sort((left, right) => right.length - left.length);
    const failure = error as PullRequestLookupFailure;
    return failed(failure.reason, failure, fallback);
  }
}
