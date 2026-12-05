import { defaultTrackerRuntime } from "../app-issue/read";
import { defaultDetailsTimeoutMs } from "../app-issue-details/details";
import { readIssueDetails } from "../app-issue-details/read";
import { loadRepositoryConfig } from "../config";
import { repositoryOf } from "../credential-selection";
import { resolveGithubRepository } from "../github/repository";
import { discoverRepository } from "../git/repository";
import type { CommandContext } from "../services";

/**
 * Experimental read-only issue details for app consumers: description, latest
 * comments, priority and allowed statuses. Prints one JSON object to stdout and
 * exits 1 only when the outcome is failed.
 */
export async function runAppIssueDetails(key: string, options: { tracker?: string }, context: CommandContext,
  env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const record = await readIssueDetails(context.cwd, key, options, {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository, env),
    githubRepository: (repository, config) => resolveGithubRepository(repository, config),
    trackers: defaultTrackerRuntime(env, repositoryOf(context.cwd)),
    timeoutMs: defaultDetailsTimeoutMs,
  });
  context.io.stdout(JSON.stringify(record) + "\n");
  return record.outcome === "failed" ? 1 : 0;
}
