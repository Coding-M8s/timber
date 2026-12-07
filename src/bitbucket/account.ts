import { z } from "zod";
import { isBitbucketAccountId } from "../github/review-requests";
import { bitbucketRequest } from "./client";
import type { BitbucketRuntime } from "./client";

/** The signed-in Bitbucket account: its account ID, and its display name when it has one. */
interface BitbucketAccount { accountId: string; name?: string }

/** Bitbucket refused the account read; `status` is its answer, so callers can tell a missing scope from a bad login. */
export class BitbucketAccountRefused extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

const user = z.object({ account_id: z.string().refine(isBitbucketAccountId), display_name: z.string().nullable().optional() });
/** The diagnostic for an account read that ran out of time. */
export const accountTimeout = "Bitbucket did not answer in time; check connectivity and try again.";
const unreadable = () => new Error("Bitbucket returned an account Timber could not read.");

/**
 * One read-only GET of the signed-in account. Any 403 means the API token lacks the
 * read:user:bitbucket scope; the response body is never echoed.
 */
export async function readBitbucketAccount(runtime: BitbucketRuntime, signal?: AbortSignal): Promise<BitbucketAccount> {
  return bitbucketRequest("/user", runtime, body => {
    const parsed = user.safeParse(body);
    if (!parsed.success) throw unreadable();
    return { accountId: parsed.data.account_id, ...(parsed.data.display_name ? { name: parsed.data.display_name } : {}) };
  }, {
    timeout: accountTimeout,
    malformed: unreadable,
    rejected: code => new BitbucketAccountRefused(code === 403
      ? "The Bitbucket API token cannot read your account; give it the read:user:bitbucket scope."
      : code === 401 ? "Bitbucket did not accept the login; check the Atlassian account email and the API token."
      : "Bitbucket failed while reading your account; try again later.", code),
    ...(signal === undefined ? {} : { signal }),
  });
}
