import { knownSecrets, safeAppDiagnostic } from "../app-config/input";
import { checkIssueKey, pickTracker } from "../app-issue/key";
import { IssueReadFailure } from "../app-issue/trackers";
import type { IssueTrackerRuntime } from "../app-issue/trackers";
import { NotConfigured } from "../app-issues/lists";
import { cleanLine } from "../bots/text";
import type { LinkedTracker } from "../git/issue-link";
import type { GithubRepository } from "../github/repository";
import type { RepositoryConfig, RepositoryContext } from "../types";
import type { DetailsContext, IssueDetailsReason, IssueDetailsRecord } from "./details";
import { readGithubDetails } from "./github";
import { readJiraDetails } from "./jira";
import { readLinearDetails } from "./linear";

/** Local reads are real Git; tracker access is the seam. `timeoutMs` bounds the login read and every request together. */
export interface IssueDetailsServices {
  discoverRepository(cwd: string): Promise<RepositoryContext>;
  loadConfig(repository: RepositoryContext): Promise<RepositoryConfig>;
  githubRepository(repository: RepositoryContext, config: RepositoryConfig): Promise<GithubRepository>;
  trackers: Omit<IssueTrackerRuntime, "secret">;
  timeoutMs: number;
}

/**
 * One read-only answer with an issue's description, latest comments, priority
 * and the statuses it can move to, for an app's details panel. Never prompts,
 * writes, fetches or changes a ref, and never changes the issue.
 */
export async function readIssueDetails(cwd: string, key: string, options: { tracker?: string },
  services: IssueDetailsServices): Promise<IssueDetailsRecord> {
  const record: IssueDetailsRecord = { schemaVersion: 1, key: cleanLine(key.slice(0, 80)), tracker: null, outcome: "failed",
    issue: null, reason: null, diagnostic: null };
  const secrets = knownSecrets(services.trackers.env);
  const fail = (reason: IssueDetailsReason, error: unknown, fallback = "") => Object.assign(record, { outcome: "failed", issue: null, reason,
    diagnostic: safeAppDiagnostic(error, [...secrets].sort((a, b) => b.length - a.length), fallback) });

  let repository: RepositoryContext;
  let config: RepositoryConfig;
  try {
    repository = await services.discoverRepository(cwd);
    config = await services.loadConfig(repository);
  } catch (error) {
    return fail("failed", error, "Cannot read this repository's settings.");
  }
  let tracker: LinkedTracker | null;
  try { tracker = pickTracker(options.tracker, config); } catch (error) { return fail("failed", error); }
  if (tracker === null) {
    return fail("not-configured", new Error("No tracker named and no default tracker configured. Pass --tracker, or set default_tracker."));
  }
  record.tracker = tracker;
  try { record.key = checkIssueKey(key, tracker); } catch (error) { return fail("failed", error); }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = () => new IssueReadFailure("offline", "The issue tracker did not answer in time; check connectivity and try again.");
  // The race keeps the time limit even if a request ignores its abort signal.
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(late()); }, services.timeoutMs);
  });
  let selected: Promise<GithubRepository> | undefined;
  const context: DetailsContext = {
    runtime: { ...services.trackers, secret: value => { if (value) secrets.push(value); } },
    signal: controller.signal,
    jira: config.jira,
    settings: config.issueLists ?? { jira: {}, github: {}, linear: {} },
    githubRepository: async () => {
      try { return await (selected ??= services.githubRepository(repository, config)); }
      catch { throw new IssueReadFailure("failed", "The selected remote is not a github.com repository. Check the remote setting or the origin fetch URL."); }
    },
    key: record.key,
  };
  try {
    const read = { github: readGithubDetails, jira: readJiraDetails, linear: readLinearDetails }[tracker];
    const issue = await Promise.race([read(context), deadline]);
    return Object.assign(record, { outcome: "found", issue });
  } catch (error) {
    if (error instanceof NotConfigured) return fail("not-configured", error);
    if (error instanceof IssueReadFailure) return fail(error.reason, error);
    if (controller.signal.aborted) return fail("offline", late());
    return fail("failed", new Error("Issue lookup failed."));
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
