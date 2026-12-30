import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { safeDiagnostic } from "../display";
import { botNameError } from "../bots/file";
import { BOT_FILE_LIMIT, BotDirectoryError, botsDirectory, botsDirectoryExists, listBotFileNames, loadBots, type LoadedBot } from "../bots/load";
import { botWorkflowDigest } from "../bots/check";
import { BOT_TEMPLATES, botTemplateText, isBotTemplate } from "../bots/templates";
import { cleanLine } from "../bots/text";
import { watchFileDigests } from "../bots/watch-files";
import type { RepositoryConfig, RepositoryContext } from "../types";

export interface AppBotServices {
  discoverRepository(cwd: string): Promise<RepositoryContext>;
  /** Settings for each bot's workflow digest; optional so `new`, which needs none, can be called without it. */
  loadConfig?(repository: RepositoryContext): Promise<RepositoryConfig>;
}

/** A listed bot with the digest of the workflow settings it runs with; "" when they cannot be read. */
export type AppBotEntry = LoadedBot & { workflowDigest: string };

/** Bot file features this Timber reads, so an app can tell what it supports. */
const BOT_FEATURES = ["slack", "watch"] as const;

interface AppBotListOptions {
  /** List answer bots, which have no trigger or level; left out by default for readers that require both. */
  withAnswerBots?: boolean;
  /** List watch bots, left out by default for the same reason. */
  withWatchBots?: boolean;
}

export interface AppBotListRecord {
  schemaVersion: 1;
  outcome: "found" | "failed";
  features: string[];
  bots: AppBotEntry[];
  diagnostic: string | null;
}

export interface AppBotNewRecord {
  schemaVersion: 1;
  outcome: "created" | "failed";
  template: string;
  name: string;
  path: string | null;
  diagnostic: string | null;
}

const message = (error: unknown, fallback: string) =>
  safeDiagnostic(error instanceof BotDirectoryError ? error.message : fallback);

/** A bot's workflow digest, or "" when something it covers cannot be read. */
async function workflowDigestOf(repository: RepositoryContext, config: RepositoryConfig, bot: LoadedBot): Promise<string> {
  if (bot.settings === null) return "";
  const watch = bot.settings.watch;
  try {
    const files = watch === undefined ? undefined : await watchFileDigests(repository.primaryWorktreeRoot, watch.files);
    return botWorkflowDigest(config, bot.settings, files);
  } catch { return ""; }
}

/** Every bot file in the primary checkout with its settings or its error, answer and watch bots only when asked. Read-only. */
export async function readAppBotList(cwd: string, services: AppBotServices, options: AppBotListOptions = {}): Promise<AppBotListRecord> {
  const record: AppBotListRecord = { schemaVersion: 1, outcome: "found", features: [...BOT_FEATURES], bots: [], diagnostic: null };
  let repository: RepositoryContext;
  try { repository = await services.discoverRepository(cwd); }
  catch (error) { return { ...record, outcome: "failed", diagnostic: safeDiagnostic(error instanceof Error ? error.message : "Cannot read the repository.") }; }
  let bots: LoadedBot[];
  try {
    const listed = { answer: options.withAnswerBots === true, watch: options.withWatchBots === true };
    bots = (await loadBots(repository)).filter(bot => {
      const mode = bot.settings?.slack?.mode;
      return mode === undefined || mode === "issue" || listed[mode];
    });
  } catch (error) {
    return { ...record, outcome: "failed", diagnostic: message(error, "Cannot read .timber/bots in the primary checkout.") };
  }
  // Settings that cannot be read leave every workflow digest "", so check and take fail with the reason; the list still lists.
  const config = bots.some(bot => bot.settings !== null) && services.loadConfig !== undefined
    ? await services.loadConfig(repository).catch(() => null) : null;
  // One bot at a time, so the listed files of many watch bots are never all in memory.
  for (const bot of bots) record.bots.push({ ...bot, workflowDigest: config === null ? "" : await workflowDigestOf(repository, config, bot) });
  return record;
}

/** Make `.timber/bots` in the primary checkout, one real folder at a time. */
async function ensureBotsDirectory(repository: RepositoryContext): Promise<void> {
  if (await botsDirectoryExists(repository)) return;
  await mkdir(join(repository.primaryWorktreeRoot, ".timber")).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  await mkdir(botsDirectory(repository)).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  // Checked again: a link put in place meanwhile is refused, never written through.
  if (!(await botsDirectoryExists(repository))) throw new BotDirectoryError("Cannot create .timber/bots in the primary checkout.");
}

/**
 * Write `.timber/bots/<name>.md` in the primary checkout from a template.
 * Refuses a name another bot has, ignoring case, and never overwrites a file.
 */
export async function writeAppBotNew(cwd: string, template: string, name: string, services: AppBotServices): Promise<AppBotNewRecord> {
  const record: AppBotNewRecord = { schemaVersion: 1, outcome: "failed", template: cleanLine(template.slice(0, 80)),
    name: cleanLine(name.slice(0, 80)), path: null, diagnostic: null };
  const failed = (diagnostic: string): AppBotNewRecord => ({ ...record, diagnostic: safeDiagnostic(diagnostic) });
  if (!isBotTemplate(template)) return failed(`Unknown bot template. Use ${BOT_TEMPLATES.join(", ")}.`);
  const nameError = botNameError(name);
  if (nameError) return failed(nameError);
  let repository: RepositoryContext;
  try { repository = await services.discoverRepository(cwd); }
  catch (error) { return failed(error instanceof Error ? error.message : "Cannot read the repository."); }
  const path = join(botsDirectory(repository), `${name}.md`);
  try {
    await ensureBotsDirectory(repository);
    const existing = (await listBotFileNames(repository)).find(other => other.toLowerCase() === name.toLowerCase());
    if (existing !== undefined) return failed(`A bot named ${existing} already exists in .timber/bots.`);
    // One more file would make the whole list fail, disabling every bot.
    const count = (await listBotFileNames(repository)).length;
    if (count >= BOT_FILE_LIMIT) return failed(`.timber/bots already holds ${BOT_FILE_LIMIT} bot files, the most a repository may have.`);
    const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644);
    try { await handle.writeFile(botTemplateText(template)); }
    finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return failed(`A bot named ${name} already exists in .timber/bots.`);
    return failed(message(error, "Cannot write the bot file in .timber/bots."));
  }
  return { ...record, outcome: "created", path, diagnostic: null };
}
