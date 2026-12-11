import { readAppPullRequestComments } from "../app-pr/comments";
import { defaultAppBitbucketRuntime, defaultGithubRuntime, readAppPullRequests } from "../app-pr/read";
import type { AppPullRequestServices } from "../app-pr/read";
import { loadRepositoryConfig } from "../config";
import { listBranches } from "../git/branches";
import { discoverRepository } from "../git/repository";
import { listWorktreeInventory } from "../git/worktrees";
import type { CommandContext } from "../services";

/** The real Git reads an app command makes of a repository and its worktrees. */
export const repositoryReads = (env: NodeJS.ProcessEnv): Pick<AppPullRequestServices,
  "discoverRepository" | "loadConfig" | "listWorktreeInventory" | "listBranches"> => ({
  discoverRepository: cwd => discoverRepository(cwd),
  loadConfig: repository => loadRepositoryConfig(repository, env),
  listWorktreeInventory: repository => listWorktreeInventory(repository),
  listBranches: repository => listBranches(repository),
});

const services = (env: NodeJS.ProcessEnv): AppPullRequestServices => ({
  ...repositoryReads(env), env, github: defaultGithubRuntime(env), bitbucket: defaultAppBitbucketRuntime(env),
});

/**
 * Experimental read-only pull request transport for app consumers. With no action it
 * reads every worktree's pull request and exits 1 when the repository or any lookup
 * failed; `comments` reads the comments on one branch's open pull request and exits 1
 * when that failed. Either prints one JSON object to stdout. A usage error throws, so
 * no record is printed.
 */
export async function runAppPullRequestAction(action: string | undefined, options: { branch?: string; json?: boolean },
  context: CommandContext, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (action === undefined) {
    if (options.branch !== undefined || options.json !== undefined) throw new Error("__app-pr takes no options; use __app-pr comments --branch <branch> --json.");
    const record = await readAppPullRequests(context.cwd, services(env));
    context.io.stdout(JSON.stringify(record) + "\n");
    return record.diagnostic === null && record.worktrees.every(entry => entry.outcome !== "failed") ? 0 : 1;
  }
  if (action !== "comments") throw new Error("Unknown __app-pr action. Use comments, or no action.");
  if (options.branch === undefined || options.branch.trim() === "") throw new Error("__app-pr comments needs --branch <branch>.");
  if (options.json !== true) throw new Error("__app-pr comments needs --json.");
  const record = await readAppPullRequestComments(context.cwd, options.branch, services(env));
  context.io.stdout(JSON.stringify(record) + "\n");
  return record.outcome === "failed" ? 1 : 0;
}
