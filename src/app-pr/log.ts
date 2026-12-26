import { knownSecrets } from "../app-config/input";
import { githubJobOfUrl, openGithubJobLog } from "../github/job-log";
import { readPullRequestToken } from "../github/pull-requests";
import type { PullRequestFailureReason, PullRequestLookupFailure } from "../github/pull-requests";
import type { PullRequestRepository } from "../github/repository";
import { excerptLog } from "./excerpt";
import type { LogExcerpt } from "./excerpt";
import { failRecord, notSupported, selectedPullRequestRepository, withLookupDeadline } from "./read";
import type { AppPullRequestServices } from "./read";

interface AppCheckLogRecord {
  schemaVersion: 1;
  url: string;
  outcome: "found" | "none" | "failed";
  /** Non-null only when failed. */
  reason: PullRequestFailureReason | null;
  diagnostic: string | null;
  /** Non-null only when found. */
  log: string | null;
  truncated: boolean;
}

export type AppCheckLogServices = Pick<AppPullRequestServices, "discoverRepository" | "loadConfig" | "env" | "github">;

/**
 * The end of one failing check's log, for a check of the repository containing `cwd`.
 * Never prompts, writes, fetches or changes a ref. No login is read and no host
 * contacted unless `url` is an Actions job of the selected github.com repository.
 * The login, the request and the whole download share one time limit.
 */
export async function readAppCheckLog(cwd: string, url: string, services: AppCheckLogServices): Promise<AppCheckLogRecord> {
  const record: AppCheckLogRecord = { schemaVersion: 1, url, outcome: "none", reason: null, diagnostic: null,
    log: null, truncated: false };
  const secrets = knownSecrets(services.env);
  const fail = failRecord(record, secrets);
  let selected: PullRequestRepository | null;
  try {
    const repository = await services.discoverRepository(cwd);
    selected = await selectedPullRequestRepository(repository, await services.loadConfig(repository));
  } catch (error) {
    return fail("failed", error, "Cannot read this repository.");
  }
  if (selected === null) return fail("not-github", new Error(notSupported), notSupported);
  if (selected.host !== "github") return record;
  const github = { owner: selected.owner, name: selected.name };
  const job = githubJobOfUrl(url, github);
  if (job === null) return record;
  let excerpt: LogExcerpt | null;
  try {
    excerpt = await withLookupDeadline("GitHub", services.github.timeoutMs, async signal => {
      const token = await readPullRequestToken(services.github, signal);
      // The token is a secret too when it did not come from the environment.
      secrets.unshift(token);
      const download = await openGithubJobLog(github, job, token, services.github, signal);
      return download === null ? null : excerptLog(download, token);
    });
  } catch (error) {
    const failure = error as PullRequestLookupFailure;
    return fail(failure.reason, failure, "Check log lookup failed.");
  }
  if (excerpt === null) return record;
  return Object.assign(record, { outcome: "found", ...excerpt });
}
