import { readBitbucketLogin } from "../bitbucket/auth";
import { readBitbucketAccount } from "../bitbucket/account";
import type { BitbucketRuntime } from "../bitbucket/client";
import { readGithubToken } from "../github/auth";
import { checkGithubConnection } from "../github/client";
import type { GithubRuntime } from "../github/client";
import { pullRequestRepositoryOfRemote } from "../github/repository";
import type { RepositoryContext } from "../types";
import { ReviewRefused } from "./service";

/** The account a decisions file belongs to: a GitHub login or a Bitbucket account ID, with a display name. */
export interface ReviewLogin { login: string; name?: string }

export type ReviewLoginReader = (repository: RepositoryContext, remote: string) => Promise<ReviewLogin>;

/** Timber's own GitHub or Bitbucket login for the review remote's host. */
export function defaultReviewLogin(env: NodeJS.ProcessEnv, send: typeof fetch = fetch): ReviewLoginReader {
  return async (repository, remote) => {
    let host: "github" | "bitbucket";
    try { host = (await pullRequestRepositoryOfRemote(repository, remote, "review")).host; }
    catch {
      throw new ReviewRefused(`Decisions are named by your GitHub or Bitbucket login, and the remote ${JSON.stringify(remote)} is on neither github.com nor bitbucket.org.`);
    }
    if (host === "github") {
      const runtime: GithubRuntime = { token: signal => readGithubToken(signal, { env }), fetch: (url, init) => send(url, init), timeoutMs: 10_000 };
      return { login: await checkGithubConnection(runtime) };
    }
    const runtime: BitbucketRuntime = { login: signal => readBitbucketLogin(env, undefined, signal), fetch: (url, init) => send(url, init), timeoutMs: 10_000 };
    const account = await readBitbucketAccount(runtime);
    return { login: account.accountId, ...(account.name ? { name: account.name } : {}) };
  };
}
