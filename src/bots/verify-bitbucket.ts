import { headsFor, lookupBitbucketLogin, withLookupDeadline } from "../app-pr/read";
import type { BitbucketRuntime } from "../bitbucket/client";
import { listBitbucketPullRequestFiles } from "../bitbucket/merged";
import { findBitbucketPullRequest } from "../bitbucket/pull-requests";
import type { BitbucketRepository } from "../bitbucket/repository";
import { PullRequestLookupFailure } from "../github/pull-requests";
import type { RemoteReader } from "../github/repository";
import type { Branch, RepositoryContext } from "../types";
import { fetchObjects, git, VerifyFailure, type MergedCommits, type PullRequestLookup, type PullRequestNamed } from "./verify-git";

interface BitbucketVerifyInput {
  repository: RepositoryContext;
  base: BitbucketRepository;
  /** The remote that holds the base repository. */
  remote: string;
  branch: string;
  branches: readonly Branch[];
  readRemote?: RemoteReader | undefined;
  bitbucket: Omit<BitbucketRuntime, "timeoutMs">;
  timeoutMs: number;
  /** Receives the login's token and email, to hide them in every diagnostic. */
  secrets: string[];
  /** Receives the pull request once read, so a later failure still names it. */
  note(pullRequest: PullRequestNamed): void;
}

/**
 * The one commit an abbreviated hash names among the objects already here, in full;
 * null when none does, and a failure when more than one does. Never read as a ref name.
 */
async function resolve(cwd: string, short: string): Promise<string | null> {
  const listed = await git(cwd, ["rev-parse", "--disambiguate=" + short]);
  if (listed.exitCode !== 0) return null;
  const commits: string[] = [];
  for (const name of listed.stdout.split("\n").filter(Boolean)) {
    const type = await git(cwd, ["cat-file", "-t", name]);
    if (type.exitCode === 0 && type.stdout === "commit") commits.push(name);
  }
  if (commits.length > 1) throw new VerifyFailure(`Bitbucket's abbreviated hash ${short} names more than one commit here, so Timber cannot tell which to check.`);
  return commits.length === 1 && commits[0]!.startsWith(short) ? commits[0]! : null;
}

/** A branch name Git accepts, so it goes into a refspec as one exact ref. */
async function exactBranch(cwd: string, name: string): Promise<string> {
  if ((await git(cwd, ["check-ref-format", `refs/heads/${name}`])).exitCode !== 0) {
    throw new VerifyFailure("Bitbucket named a branch that is not a valid Git branch name, so Timber did not fetch it.");
  }
  return `refs/heads/${name}`;
}

/**
 * Bitbucket names both commits by 12 characters and has no `refs/pull/<n>/head`, so the
 * commits are found among the objects already here (the worktree's own branch usually
 * holds the head), then in the destination branch, then in the source branch. Branches
 * are fetched by name into the object store only; an abbreviated hash is never fetched.
 */
async function bring(cwd: string, input: { remote: string; headRemote: string; destination: string; source: string;
  merge: string; head: string }): Promise<MergedCommits> {
  let merge = await resolve(cwd, input.merge);
  let head = await resolve(cwd, input.head);
  if (merge === null) {
    if ((await fetchObjects(cwd, input.remote, [await exactBranch(cwd, input.destination)])).exitCode !== 0) {
      throw new VerifyFailure(`Fetching the pull request's destination branch ${input.destination} failed; the branch may have been deleted since the merge, or check the remote, authentication and network access, then retry.`);
    }
    merge = await resolve(cwd, input.merge);
    if (merge === null) {
      throw new VerifyFailure("The pull request's destination branch no longer holds its merge commit, so Timber cannot check it.");
    }
    head ??= await resolve(cwd, input.head);
  }
  if (head === null) {
    // A deleted source branch fails this fetch; the diagnostic below covers both.
    await fetchObjects(cwd, input.headRemote, [await exactBranch(cwd, input.source)]);
    head = await resolve(cwd, input.head);
    if (head === null) {
      throw new VerifyFailure("The pull request's head commit is neither on the worktree's branch nor on its source branch on the remote, so Timber cannot check it.");
    }
  }
  // Commits of the head that the merge does not hold: none for a merge commit or fast-forward.
  const count = await git(cwd, ["rev-list", "--count", head, "--not", merge]);
  const commits = Number(count.stdout);
  if (count.exitCode !== 0 || !Number.isSafeInteger(commits)) throw new VerifyFailure("Git could not count the pull request's commits.");
  return { merge, head, commits };
}

/** Both commits a merged pull request names; a failure when Bitbucket gives either one no usable hash. */
function recorded(found: { mergeCommit: string | null; headCommit: string | null }): { merge: string; head: string } {
  if (found.mergeCommit === null) {
    throw new PullRequestLookupFailure("failed", "Bitbucket has not recorded the pull request's merge commit; try again later.");
  }
  if (found.headCommit === null) throw new PullRequestLookupFailure("failed", "Bitbucket returned an invalid response.");
  return { merge: found.mergeCommit, head: found.headCommit };
}

/** The remote that holds the head: the branch's upstream when the head was taken from it, the base remote otherwise. */
function headRemote(input: BitbucketVerifyInput, head: { owner: string; name: string; branch: string }): string {
  const local = input.branches.find(value => value.kind === "local" && value.name === input.branch);
  const upstream = local?.kind === "local" ? local.upstream : null;
  if (upstream === null || head.branch !== upstream.name) return input.remote;
  const fallback = head.owner === input.base.owner && head.name === input.base.name && head.branch === input.branch;
  return fallback ? input.remote : upstream.remote;
}

/**
 * The worktree's pull request on Bitbucket, read within one deadline. The head is the
 * worktree's branch on its upstream's bitbucket.org repository, the base repository
 * otherwise, and is fetched from that upstream's remote.
 */
export function lookupBitbucket(input: BitbucketVerifyInput): Promise<PullRequestLookup> {
  return withLookupDeadline("Bitbucket", input.timeoutMs, async signal => {
    const runtime: BitbucketRuntime = { ...input.bitbucket, timeoutMs: input.timeoutMs };
    const login = await lookupBitbucketLogin(runtime, signal);
    input.secrets.push(...[login.token, login.email].filter(Boolean));
    const signed: BitbucketRuntime = { ...runtime, login: async () => login };
    const head = (await headsFor(input.repository, { host: "bitbucket", ...input.base }, input.branches, [input.branch],
      input.readRemote)).get(input.branch)!;
    const found = await findBitbucketPullRequest(input.base, { repository: { owner: head.owner, name: head.name }, branch: head.branch },
      signed, signal);
    if (found === null) return { kind: "none" };
    if (found.state !== "MERGED") return { kind: "open", number: found.id, url: found.url };
    const pullRequest = { number: found.id, url: found.url, mergeCommit: found.mergeCommit };
    input.note(pullRequest);
    const { merge, head: tip } = recorded(found);
    const files = await listBitbucketPullRequestFiles(input.base, found.id, signed, signal);
    const commits = { remote: input.remote, headRemote: headRemote(input, head),
      destination: found.destination, source: head.branch, merge, head: tip };
    return { kind: "merged", pullRequest, files, bring: cwd => bring(cwd, commits) };
  });
}
