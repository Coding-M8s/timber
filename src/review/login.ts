import { z } from "zod";
import { readBitbucketLogin } from "../bitbucket/auth";
import { bitbucketRequest } from "../bitbucket/client";
import type { BitbucketRuntime } from "../bitbucket/client";
import { readGithubToken } from "../github/auth";
import { checkGithubConnection } from "../github/client";
import type { GithubRuntime } from "../github/client";
import { pullRequestRepositoryOfRemote } from "../github/repository";
import { isBitbucketAccountId } from "../github/review-requests";
import type { RepositoryContext } from "../types";
import { ReviewRefused } from "./service";

/** The account a decisions file belongs to: a GitHub login or a Bitbucket account ID, with a display name. */
export interface ReviewLogin { login: string; name?: string }

export type ReviewLoginReader = (repository: RepositoryContext, remote: string) => Promise<ReviewLogin>;

const bitbucketUser = z.object({ account_id: z.string().refine(isBitbucketAccountId), display_name: z.string().nullable().optional() });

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
    return bitbucketRequest("/user", runtime, body => {
      const parsed = bitbucketUser.safeParse(body);
      if (!parsed.success) throw new Error("Bitbucket returned an account Timber could not read.");
      return { login: parsed.data.account_id, ...(parsed.data.display_name ? { name: parsed.data.display_name } : {}) };
    }, {
      timeout: "Bitbucket did not answer in time; check connectivity and try again.",
      malformed: () => new Error("Bitbucket returned an account Timber could not read."),
      rejected: code => code === 403
        ? new Error("The Bitbucket API token cannot read your account; give it the read:user:bitbucket scope.")
        : code === 401 ? new Error("Bitbucket did not accept the login; check the Atlassian account email and the API token.")
        : new Error("Bitbucket failed while reading your account; try again later."),
    });
  };
}
