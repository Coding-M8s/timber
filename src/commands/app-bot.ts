import { hostname } from "node:os";
import { readAppBotList, writeAppBotNew, type AppBotServices } from "../app-bot/read";
import { defaultIssueTimeoutMs, defaultTrackerRuntime } from "../app-issue/read";
import { defaultUpdateTimeoutMs } from "../app-issue-update/read";
import type { AppIssuesServices } from "../app-issues/read";
import { defaultReviewerRuntimes } from "../app-reviewers/read";
import { checkBot } from "../bots/check";
import { takeBot, type BotTakeServices } from "../bots/take";
import { defaultBotVerifyTimeoutMs, verifyBotPullRequest, type BotVerifyServices } from "../bots/verify";
import { loadRepositoryConfig } from "../config";
import { repositoryOf } from "../credential-selection";
import { readBaseAssociation, writeBaseAssociation } from "../git/base-metadata";
import { listBranches, resolveBase } from "../git/branches";
import { createWorktree } from "../git/create-worktree";
import { readIssueLink, writeIssueLink } from "../git/issue-link";
import { inspectNewBranchCollision } from "../git/new-collision";
import { discoverRepository } from "../git/repository";
import { listWorktreeInventory } from "../git/worktrees";
import { resolveGithubRepository } from "../github/repository";
import { resolveGithubTicket } from "../github/client";
import { assignIssue, readTrackerUser, unassignIssue } from "../issue-assignment";
import { jiraRuntime, resolveJiraTicket } from "../jira/client";
import { linearRuntime, resolveLinearTicket } from "../linear/client";
import type { CommandContext } from "../services";

export type { AppBotServices } from "../app-bot/read";
export type { BotVerifyServices } from "../bots/verify";
export type { BotTakeServices } from "../bots/take";

/** Options of `__app-bot`; each applies to one action only. */
export interface AppBotOptions { skip?: string[]; digest?: string; workflowDigest?: string; withAnswerBots?: boolean; slack?: boolean }

export const defaultAppBotServices = (env: NodeJS.ProcessEnv = process.env): AppBotServices => ({
  discoverRepository: cwd => discoverRepository(cwd),
  loadConfig: repository => loadRepositoryConfig(repository, env),
});

export const defaultBotVerifyServices = (env: NodeJS.ProcessEnv = process.env): BotVerifyServices => ({
  discoverRepository: cwd => discoverRepository(cwd),
  loadConfig: repository => loadRepositoryConfig(repository, env),
  listWorktreeInventory: repository => listWorktreeInventory(repository),
  listBranches: repository => listBranches(repository),
  readBase: (repository, tree) => readBaseAssociation(repository, tree),
  env, github: defaultReviewerRuntimes(env).github, timeoutMs: defaultBotVerifyTimeoutMs,
});

export const defaultBotIssueServices = (cwd: string, env: NodeJS.ProcessEnv = process.env): AppIssuesServices => ({
  discoverRepository: at => discoverRepository(at),
  loadConfig: repository => loadRepositoryConfig(repository, env),
  listWorktreeInventory: repository => listWorktreeInventory(repository),
  readIssueLink: (repository, tree) => readIssueLink(repository, tree),
  githubRepository: (repository, config) => resolveGithubRepository(repository, config),
  trackers: defaultTrackerRuntime(env, repositoryOf(cwd)),
  timeoutMs: defaultIssueTimeoutMs,
  now: () => new Date(),
});

export const defaultBotTakeServices = (cwd: string, env: NodeJS.ProcessEnv = process.env): BotTakeServices => ({
  ...defaultBotIssueServices(cwd, env),
  updateTimeoutMs: defaultUpdateTimeoutMs,
  readAssignees: async (target, repository) => {
    if (target.tracker === "github") return (await resolveGithubTicket(target.repository, target.number, false)).assignees;
    if (target.tracker === "jira") return (await resolveJiraTicket(target.config, target.key, jiraRuntime(repository.commonGitDir), false)).assignees;
    return (await resolveLinearTicket(target.key, linearRuntime(repository.commonGitDir), false)).assignees;
  },
  readTrackerUser, assignIssue, unassignIssue,
  resolveBase: (repository, config) => resolveBase(repository, config),
  inspectNewBranchCollision, createWorktree, writeBaseAssociation,
  writeIssueLink: (repository, worktree, link) => writeIssueLink(repository, worktree, link),
  machine: () => hostname(),
});

export interface AppBotExtras {
  options?: AppBotOptions;
  check?: () => AppIssuesServices;
  take?: () => BotTakeServices;
}

/**
 * Experimental bot transport for app consumers. Prints one JSON record to
 * stdout; exits 1 only when the record reports a failure.
 */
export async function runAppBot(
  action: string, operands: string[], context: CommandContext, services: AppBotServices = defaultAppBotServices(),
  verify: () => BotVerifyServices = () => defaultBotVerifyServices(), extras: AppBotExtras = {},
): Promise<number> {
  const options = extras.options ?? {};
  const allowed: Record<string, (keyof AppBotOptions)[]> = { list: ["withAnswerBots"], check: ["skip"], take: ["digest", "workflowDigest", "slack"] };
  const flags: Partial<Record<keyof AppBotOptions, string>> = { workflowDigest: "workflow-digest", withAnswerBots: "with-answer-bots" };
  const given = (Object.keys(options) as (keyof AppBotOptions)[]).filter(key => options[key] !== undefined);
  const stray = given.find(key => !(allowed[action] ?? []).includes(key));
  if (stray !== undefined) {
    throw new Error(`__app-bot ${action} does not take --${flags[stray] ?? stray}.`);
  }
  const print = (record: { outcome: string }) => {
    context.io.stdout(JSON.stringify(record) + "\n");
    return record.outcome === "failed" ? 1 : 0;
  };
  if (action === "list") {
    if (operands.length > 0) throw new Error("__app-bot list takes no arguments.");
    return print(await readAppBotList(context.cwd, services, { withAnswerBots: options.withAnswerBots === true }));
  }
  if (action === "new") {
    if (operands.length !== 2) throw new Error("Use __app-bot new <template> <name>.");
    return print(await writeAppBotNew(context.cwd, operands[0]!, operands[1]!, services));
  }
  if (action === "verify") {
    if (operands.length !== 2) throw new Error("Use __app-bot verify <name> <worktree-path>.");
    return print(await verifyBotPullRequest(context.cwd, operands[0]!, operands[1]!, verify()));
  }
  if (action === "check") {
    if (operands.length !== 1) throw new Error("Use __app-bot check <name> [--skip <key>]....");
    const issues = extras.check?.() ?? defaultBotIssueServices(context.cwd);
    return print(await checkBot(context.cwd, operands[0]!, { skip: options.skip ?? [] }, issues));
  }
  if (action === "take") {
    if (operands.length !== 2) throw new Error("Use __app-bot take <name> <key> --digest <hex> --workflow-digest <hex> [--slack].");
    const take = extras.take?.() ?? defaultBotTakeServices(context.cwd);
    return print(await takeBot(context.cwd, operands[0]!, operands[1]!,
      { ...(options.digest === undefined ? {} : { digest: options.digest }),
        ...(options.workflowDigest === undefined ? {} : { workflowDigest: options.workflowDigest }),
        slack: options.slack === true }, take));
  }
  throw new Error("Unknown __app-bot action. Use list, new, verify, check, or take.");
}
