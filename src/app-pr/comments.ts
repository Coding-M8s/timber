import { knownSecrets, safeAppDiagnostic } from "../app-config/input";
import { readBitbucketPullRequestComments } from "../bitbucket/pull-request-comments";
import { readBitbucketPullRequests } from "../bitbucket/pull-requests";
import { readGithubPullRequestComments } from "../github/pull-request-comments";
import type { PullRequestComment, PullRequestComments } from "../github/pull-request-comments";
import { readPullRequests, readPullRequestToken } from "../github/pull-requests";
import type { PullRequestFailureReason, PullRequestLookupFailure, PullRequestSummary } from "../github/pull-requests";
import type { PullRequestRepository } from "../github/repository";
import type { RepositoryContext } from "../types";
import { headsFor, hostName, lookupBitbucketLogin, notSupported, selectedPullRequestRepository, withLookupDeadline } from "./read";
import type { AppPullRequestServices } from "./read";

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

export type AppPullRequestCommentServices = Omit<AppPullRequestServices, "listWorktreeInventory">;

interface Found { pullRequest: PullRequestSummary & { state: "open" | "draft" }; read: PullRequestComments }

const open = (summary: PullRequestSummary | null | undefined): summary is Found["pullRequest"] =>
  summary?.state === "open" || summary?.state === "draft";

/** The branch's open pull request and its comments, or null when it has none. */
async function lookup(repository: RepositoryContext, base: PullRequestRepository, branch: string,
  services: AppPullRequestCommentServices, read: string[], signal: AbortSignal): Promise<Found | null> {
  const head = (await headsFor(repository, base, await services.listBranches(repository), [branch])).get(branch)!;
  if (base.host === "github") {
    const token = await readPullRequestToken(services.github, signal);
    read.push(token);
    const github = { owner: base.owner, name: base.name };
    const [summary] = await readPullRequests(github, [{ owner: head.owner, branch: head.branch }], token, services.github, signal);
    if (!open(summary)) return null;
    return { pullRequest: summary, read: await readGithubPullRequestComments(github, summary.number, token, services.github, signal) };
  }
  const login = await lookupBitbucketLogin(services.bitbucket, signal);
  read.push(login.token, login.email);
  const runtime = { ...services.bitbucket, login: async () => login };
  const bitbucket = { owner: base.owner, name: base.name };
  const [summary] = await readBitbucketPullRequests(bitbucket,
    [{ repository: { owner: head.owner, name: head.name }, branch: head.branch }], runtime, signal);
  if (!open(summary)) return null;
  return { pullRequest: summary,
    read: await readBitbucketPullRequestComments(bitbucket, summary.number, summary.headCommit, runtime, signal) };
}

const byCreation = (left: PullRequestComment, right: PullRequestComment) =>
  (Date.parse(left.createdAt) || 0) - (Date.parse(right.createdAt) || 0);

/**
 * Every comment on the open pull request of `branch`, read from the repository
 * containing `cwd`. Never prompts, writes, fetches or changes a ref. No host is
 * contacted and no login read when the selected remote is on neither github.com nor
 * bitbucket.org. The login and every request share one time limit.
 */
export async function readAppPullRequestComments(cwd: string, branch: string,
  services: AppPullRequestCommentServices): Promise<AppPullRequestCommentsRecord> {
  const record: AppPullRequestCommentsRecord = { schemaVersion: 1, branch, pullRequestRepository: null, outcome: "none",
    reason: null, diagnostic: null, pullRequest: null, complete: true, comments: [] };
  const secrets = knownSecrets(services.env);
  const fail = (reason: PullRequestFailureReason, error: unknown, fallback: string) => Object.assign(record, {
    outcome: "failed", reason, diagnostic: safeAppDiagnostic(error, secrets, fallback) });
  let repository: RepositoryContext;
  let selected: PullRequestRepository | null;
  try {
    repository = await services.discoverRepository(cwd);
    selected = await selectedPullRequestRepository(repository, await services.loadConfig(repository));
  } catch (error) {
    return fail("failed", error, "Cannot read this repository.");
  }
  const base = selected;
  if (base === null) return fail("not-github", new Error(notSupported), notSupported);
  record.pullRequestRepository = base;
  // Credentials read here are secrets too, even when they did not come from the environment.
  const read: string[] = [];
  const timeoutMs = base.host === "github" ? services.github.timeoutMs : services.bitbucket.timeoutMs;
  let found: Found | null;
  try {
    // The record changes only here, so a lookup still settling after the deadline cannot alter it.
    found = await withLookupDeadline(hostName[base.host], timeoutMs, signal => lookup(repository, base, branch, services, read, signal));
  } catch (error) {
    for (const value of read) if (value) secrets.push(value);
    secrets.sort((left, right) => right.length - left.length);
    const failure = error as PullRequestLookupFailure;
    return fail(failure.reason, failure, "Pull request comments lookup failed.");
  }
  if (found === null) return record;
  const { number, url, state, headCommit } = found.pullRequest;
  return Object.assign(record, { outcome: "found", pullRequest: { number, url, state, headCommit },
    complete: found.read.complete, comments: [...found.read.comments].sort(byCreation) });
}
