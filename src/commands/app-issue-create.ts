import { defaultTrackerRuntime } from "../app-issue/read";
import { createIssue, defaultCreateTimeoutMs } from "../app-issue-create/read";
import type { IssueCreateOptions } from "../app-issue-create/read";
import { loadRepositoryConfig } from "../config";
import { repositoryOf } from "../credential-selection";
import { resolveGithubRepository } from "../github/repository";
import { readIssueLink } from "../git/issue-link";
import { discoverRepository } from "../git/repository";
import { listWorktreeInventory } from "../git/worktrees";
import type { CommandContext } from "../services";

/**
 * Experimental issue create for app consumers. Prints one JSON object to
 * stdout and exits 1 only when the outcome is failed: once the issue exists
 * the outcome is created, even when a later part was not set.
 */
export async function runAppIssueCreate(options: IssueCreateOptions, context: CommandContext,
  env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const record = await createIssue(context.cwd, options, {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository, env),
    listWorktreeInventory: repository => listWorktreeInventory(repository),
    readIssueLink: (repository, tree) => readIssueLink(repository, tree),
    githubRepository: (repository, config) => resolveGithubRepository(repository, config),
    trackers: defaultTrackerRuntime(env, repositoryOf(context.cwd)),
    timeoutMs: defaultCreateTimeoutMs,
    now: () => new Date(),
  });
  context.io.stdout(JSON.stringify(record) + "\n");
  return record.outcome === "failed" ? 1 : 0;
}
