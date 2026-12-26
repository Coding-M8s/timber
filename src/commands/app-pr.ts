import { readAppPullRequestComments } from "../app-pr/comments";
import { readAppCheckLog } from "../app-pr/log";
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

type AppPullRequestOptions = { branch?: string; url?: string; json?: boolean };

/** The one value `comments` or `log` works on; throws when the usage is wrong. */
function actionValue(action: "comments" | "log", options: AppPullRequestOptions): string {
  const [name, value, other] = action === "comments"
    ? ["--branch <branch>", options.branch, options.url] : ["--url <check url>", options.url, options.branch];
  if (other !== undefined) throw new Error(`__app-pr ${action} takes only ${name} and --json.`);
  if (value === undefined || value.trim() === "") throw new Error(`__app-pr ${action} needs ${name}.`);
  if (options.json !== true) throw new Error(`__app-pr ${action} needs --json.`);
  return value;
}

/**
 * Experimental read-only pull request transport for app consumers. With no action it
 * reads every worktree's pull request and exits 1 when the repository or any lookup
 * failed; `comments` reads the comments on one branch's open pull request and `log`
 * the end of one failing check's log, each exiting 1 when that failed. Each prints one
 * JSON object to stdout. A usage error throws, so no record is printed.
 */
export async function runAppPullRequestAction(action: string | undefined, options: AppPullRequestOptions,
  context: CommandContext, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (action === undefined) {
    if (options.branch !== undefined || options.url !== undefined || options.json !== undefined) {
      throw new Error("__app-pr takes no options; use __app-pr comments --branch <branch> --json or __app-pr log --url <check url> --json.");
    }
    const record = await readAppPullRequests(context.cwd, services(env));
    context.io.stdout(JSON.stringify(record) + "\n");
    return record.diagnostic === null && record.worktrees.every(entry => entry.outcome !== "failed") ? 0 : 1;
  }
  if (action !== "comments" && action !== "log") throw new Error("Unknown __app-pr action. Use comments, log, or no action.");
  const value = actionValue(action, options);
  const record = action === "comments"
    ? await readAppPullRequestComments(context.cwd, value, services(env))
    : await readAppCheckLog(context.cwd, value, services(env));
  context.io.stdout(JSON.stringify(record) + "\n");
  return record.outcome === "failed" ? 1 : 0;
}
