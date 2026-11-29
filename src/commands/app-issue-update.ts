import { defaultTrackerRuntime } from "../app-issue/read";
import { defaultUpdateTimeoutMs, updateIssue } from "../app-issue-update/read";
import type { IssueUpdateOptions } from "../app-issue-update/read";
import { loadRepositoryConfig } from "../config";
import { repositoryOf } from "../credential-selection";
import { resolveGithubRepository } from "../github/repository";
import { discoverRepository } from "../git/repository";
import type { CommandContext } from "../services";

/**
 * Experimental issue update for app consumers: moves, labels, fields and a
 * comment on one tracker issue. Prints one JSON object to stdout and exits 1
 * only when the outcome is failed.
 */
export async function runAppIssueUpdate(key: string, options: IssueUpdateOptions, context: CommandContext,
  env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const record = await updateIssue(context.cwd, key, options, {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository, env),
    githubRepository: (repository, config) => resolveGithubRepository(repository, config),
    trackers: defaultTrackerRuntime(env, repositoryOf(context.cwd)),
    timeoutMs: defaultUpdateTimeoutMs,
  });
  context.io.stdout(JSON.stringify(record) + "\n");
  return record.outcome === "failed" ? 1 : 0;
}
