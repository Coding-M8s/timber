import { readAppBotList, writeAppBotNew, type AppBotServices } from "../app-bot/read";
import { defaultReviewerRuntimes } from "../app-reviewers/read";
import { defaultBotVerifyTimeoutMs, verifyBotPullRequest, type BotVerifyServices } from "../bots/verify";
import { loadRepositoryConfig } from "../config";
import { readBaseAssociation } from "../git/base-metadata";
import { listBranches } from "../git/branches";
import { discoverRepository } from "../git/repository";
import { listWorktreeInventory } from "../git/worktrees";
import type { CommandContext } from "../services";

export type { AppBotServices } from "../app-bot/read";
export type { BotVerifyServices } from "../bots/verify";

export const defaultAppBotServices = (): AppBotServices => ({ discoverRepository: cwd => discoverRepository(cwd) });

export const defaultBotVerifyServices = (env: NodeJS.ProcessEnv = process.env): BotVerifyServices => ({
  discoverRepository: cwd => discoverRepository(cwd),
  loadConfig: repository => loadRepositoryConfig(repository, env),
  listWorktreeInventory: repository => listWorktreeInventory(repository),
  listBranches: repository => listBranches(repository),
  readBase: (repository, tree) => readBaseAssociation(repository, tree),
  env, github: defaultReviewerRuntimes(env).github, timeoutMs: defaultBotVerifyTimeoutMs,
});

/**
 * Experimental bot transport for app consumers. Prints one JSON record to
 * stdout; exits 1 only when the record reports a failure.
 */
export async function runAppBot(
  action: string, operands: string[], context: CommandContext, services: AppBotServices = defaultAppBotServices(),
  verify: () => BotVerifyServices = () => defaultBotVerifyServices(),
): Promise<number> {
  if (action === "list") {
    if (operands.length > 0) throw new Error("__app-bot list takes no arguments.");
    const record = await readAppBotList(context.cwd, services);
    context.io.stdout(JSON.stringify(record) + "\n");
    return record.outcome === "failed" ? 1 : 0;
  }
  if (action === "new") {
    if (operands.length !== 2) throw new Error("Use __app-bot new <template> <name>.");
    const record = await writeAppBotNew(context.cwd, operands[0]!, operands[1]!, services);
    context.io.stdout(JSON.stringify(record) + "\n");
    return record.outcome === "failed" ? 1 : 0;
  }
  if (action === "verify") {
    if (operands.length !== 2) throw new Error("Use __app-bot verify <name> <worktree-path>.");
    const record = await verifyBotPullRequest(context.cwd, operands[0]!, operands[1]!, verify());
    context.io.stdout(JSON.stringify(record) + "\n");
    return record.outcome === "failed" ? 1 : 0;
  }
  throw new Error("Unknown __app-bot action. Use list, new, or verify.");
}
