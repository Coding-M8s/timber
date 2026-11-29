import { request, type GithubRuntime } from "./client";
import type { GithubRepository } from "./repository";

/** A pull request as Timber reports it; the URL is built from validated parts, never taken from GitHub. */
export interface PullRequest { number: number; url: string; base: string; draft: boolean }

/** Every GitHub answer is an operation failure; none of them changed anything local. */
export class PullRequestFailure extends Error {
  constructor(message: string, readonly reason?: "already-exists") { super(message); }
}

const path = (repo: GithubRepository) => `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const malformed = () => new PullRequestFailure("GitHub returned an invalid pull request response.");

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function validNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Validate one pull request body; null when it is not for this head branch and repository. */
function pullRequest(value: unknown, base: GithubRepository, head: GithubRepository, branch: string): PullRequest | null {
  const body = record(value), headRef = record(body?.head), baseRef = record(body?.base);
  if (!body || !headRef || !baseRef || !validNumber(body.number) || typeof headRef.ref !== "string"
    || typeof baseRef.ref !== "string" || !baseRef.ref) throw malformed();
  // GitHub ignores a head filter it cannot parse and lists every pull request,
  // so the head branch and its repository are checked here, not trusted.
  const headRepo = record(headRef.repo);
  if (headRef.ref !== branch || typeof headRepo?.full_name !== "string"
    || !sameName(headRepo.full_name, `${head.owner}/${head.name}`)) return null;
  return { number: body.number, url: `https://github.com/${base.owner}/${base.name}/pull/${body.number}`,
    base: baseRef.ref, draft: body.draft === true };
}

const status = (action: string) => (code: number): Error => {
  if (code === 401) return new PullRequestFailure(`GitHub did not accept the sign-in while ${action}; run gh auth login or check GH_TOKEN, then retry.`);
  if (code === 403 || code === 429) return new PullRequestFailure(`GitHub denied access or rate limited the request while ${action}; check repository permissions and rate limits.`);
  if (code === 404 || code === 410) return new PullRequestFailure(`GitHub could not find the repository while ${action}, or the signed-in account cannot access it.`);
  return new PullRequestFailure(`GitHub failed while ${action}; retry when GitHub is reachable.`);
};

/**
 * The open pull request from this branch in the head repository into baseBranch,
 * if there is one. GitHub allows one per head and base, so other bases do not count.
 */
export async function findOpenPullRequest(base: GithubRepository, head: GithubRepository, branch: string,
  baseBranch: string, runtime: GithubRuntime): Promise<PullRequest | null> {
  const query = new URLSearchParams({ state: "open", head: `${head.owner}:${branch}`, base: baseBranch, per_page: "100" });
  return request(`${path(base)}/pulls?${query}`, runtime, body => {
    if (!Array.isArray(body)) throw malformed();
    const matches = body.map(item => pullRequest(item, base, head, branch))
      .filter(item => item !== null && item.base === baseBranch) as PullRequest[];
    // Report the lowest number for a stable answer.
    return matches.sort((a, b) => a.number - b.number)[0] ?? null;
  }, { timeout: "GitHub did not answer the pull request lookup in time; nothing was created. Retry when GitHub is reachable.",
    malformed, rejected: status("looking up pull requests") });
}

/** Map a creation rejection to fixed wording; GitHub's own text is never echoed. */
function rejectedCreation(code: number, value: unknown): Error | undefined {
  if (code !== 422) return status("creating the pull request")(code);
  const body = record(value);
  const messages = [body?.message, ...(Array.isArray(body?.errors) ? body.errors.map(item => record(item)?.message) : [])]
    .filter((item): item is string => typeof item === "string");
  const fields = Array.isArray(body?.errors) ? body.errors.map(item => record(item)?.field) : [];
  if (messages.some(text => /already exists/iu.test(text))) {
    return new PullRequestFailure("A pull request for this branch already exists.", "already-exists");
  }
  if (messages.some(text => /no commits between/iu.test(text))) {
    return new PullRequestFailure("GitHub rejected the pull request: the branch has no commits that the base does not already contain.");
  }
  if (messages.some(text => /draft/iu.test(text))) {
    return new PullRequestFailure("GitHub rejected the pull request: this repository does not support draft pull requests. Retry without --draft.");
  }
  if (fields.includes("base")) {
    return new PullRequestFailure("GitHub rejected the pull request: the base branch does not exist on GitHub. Choose another with --base.");
  }
  return new PullRequestFailure("GitHub rejected the pull request as invalid; check the title, base and branch, then retry.");
}

/** Create one pull request; never retried, so a timeout leaves its outcome unknown. */
export async function createPullRequest(base: GithubRepository, head: GithubRepository, input: {
  branch: string; baseBranch: string; title: string; body: string; draft: boolean;
}, runtime: GithubRuntime): Promise<PullRequest> {
  return request(`${path(base)}/pulls`, runtime, body => {
    const created = pullRequest(body, base, head, input.branch);
    if (!created) throw malformed();
    return created;
  }, {
    method: "POST",
    body: { title: input.title, head: `${head.owner}:${input.branch}`, base: input.baseBranch,
      body: input.body, draft: input.draft },
    timeout: "GitHub did not answer the pull request creation in time; it may have been created. Run timber pr again to report it.",
    malformed, rejected: rejectedCreation,
  });
}

/** One pull request from a head branch, as listed; `open` is false for closed and merged ones. */
export interface HeadPullRequest { number: number; open: boolean }

/** A pull request read alone, with what a merge check needs. */
export interface PullRequestDetail {
  number: number;
  url: string;
  merged: boolean;
  /** The commit GitHub merged into the base; null until merged. */
  mergeCommit: string | null;
  headSha: string;
  base: string;
  changedFiles: number;
  commits: number;
}

/** One changed file; `previousPath` is the old name of a renamed file. */
export interface PullRequestFile { path: string; previousPath: string | null }

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const validCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const browseUrl = (base: GithubRepository, number: number) => `https://github.com/${base.owner}/${base.name}/pull/${number}`;

/**
 * Every pull request, open or closed, from this branch of the head repository,
 * newest first. A head whose fork was deleted still matches by its owner's login.
 */
export async function listPullRequestsForHead(base: GithubRepository, head: GithubRepository, branch: string,
  runtime: GithubRuntime): Promise<HeadPullRequest[]> {
  const query = new URLSearchParams({ state: "all", head: `${head.owner}:${branch}`, per_page: "100" });
  return request(`${path(base)}/pulls?${query}`, runtime, body => {
    if (!Array.isArray(body)) throw malformed();
    const found: HeadPullRequest[] = [];
    for (const item of body) {
      const value = record(item), headRef = record(value?.head);
      if (!value || !headRef || !validNumber(value.number) || typeof headRef.ref !== "string"
        || (value.state !== "open" && value.state !== "closed")) throw malformed();
      // As in pullRequest(), the head filter is checked here, not trusted.
      const owner = record(headRef.repo)?.full_name, user = record(headRef.user)?.login;
      const sameHead = typeof owner === "string" ? sameName(owner, `${head.owner}/${head.name}`)
        : headRef.repo === null && typeof user === "string" && sameName(user, head.owner);
      if (headRef.ref === branch && sameHead) found.push({ number: value.number, open: value.state === "open" });
    }
    return found.sort((a, b) => b.number - a.number);
  }, { timeout: "GitHub did not answer the pull request lookup in time; nothing was changed. Retry when GitHub is reachable.",
    malformed, rejected: status("looking up pull requests") });
}

/** One pull request by number, with its merge commit and head commit. */
export async function readPullRequestDetail(base: GithubRepository, number: number, runtime: GithubRuntime): Promise<PullRequestDetail> {
  return request(`${path(base)}/pulls/${number}`, runtime, body => {
    const value = record(body), headRef = record(value?.head), baseRef = record(value?.base);
    if (!value || !headRef || !baseRef || value.number !== number || typeof value.merged !== "boolean"
      || typeof headRef.sha !== "string" || !objectId.test(headRef.sha) || typeof baseRef.ref !== "string" || !baseRef.ref
      || !validCount(value.changed_files) || !validCount(value.commits)) throw malformed();
    const mergeCommit = value.merged ? value.merge_commit_sha : null;
    if (mergeCommit !== null && (typeof mergeCommit !== "string" || !objectId.test(mergeCommit))) throw malformed();
    return { number, url: browseUrl(base, number), merged: value.merged, mergeCommit, headSha: headRef.sha,
      base: baseRef.ref, changedFiles: value.changed_files, commits: value.commits };
  }, { timeout: "GitHub did not answer the pull request read in time; nothing was changed. Retry when GitHub is reachable.",
    malformed, rejected: status("reading the pull request") });
}

/** GitHub lists at most 3,000 files of one pull request, 100 to a page. */
const filePages = 30;

/**
 * Every file the pull request changed. Throws when GitHub's list is not whole:
 * past its 3,000 file limit, or fewer files than the pull request says it changed.
 */
export async function listPullRequestFiles(base: GithubRepository, number: number, changedFiles: number,
  runtime: GithubRuntime): Promise<PullRequestFile[]> {
  const files: PullRequestFile[] = [];
  for (let page = 1; page <= filePages; page++) {
    const batch = await request(`${path(base)}/pulls/${number}/files?per_page=100&page=${page}`, runtime, body => {
      if (!Array.isArray(body)) throw malformed();
      return body.map(item => {
        const value = record(item);
        if (!value || typeof value.filename !== "string" || !value.filename) throw malformed();
        const previous = value.previous_filename;
        if (previous !== undefined && previous !== null && (typeof previous !== "string" || !previous)) throw malformed();
        return { path: value.filename, previousPath: typeof previous === "string" ? previous : null };
      });
    }, { timeout: "GitHub did not answer the pull request file list in time; nothing was changed. Retry when GitHub is reachable.",
      malformed, rejected: status("listing the pull request's files") });
    files.push(...batch);
    if (batch.length < 100) break;
  }
  if (files.length !== changedFiles) {
    throw new PullRequestFailure(changedFiles > filePages * 100
      ? `The pull request changed more than ${filePages * 100} files, the most GitHub lists, so Timber cannot check them all.`
      : "GitHub listed a different number of files than the pull request changed; retry later.");
  }
  return files;
}
