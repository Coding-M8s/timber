import { createHash } from "node:crypto";
import { knownSecrets, safeAppDiagnostic } from "../app-config/input";
import { readAppIssues, type AppIssuesOptions, type AppIssuesServices, type IssueListReason, type ListedIssue } from "../app-issues/read";
import type { LinkedTracker } from "../git/issue-link";
import { isJiraTicketKey } from "../jira/branch";
import type { RepositoryConfig, RepositoryContext } from "../types";
import { cleanLine } from "./text";
import { botNameError, type BotSettings, type TriggeredBotSettings } from "./file";
import { loadBots } from "./load";

export type BotIssue = { key: string; title: string; url: string };
export type BotSkipReason = "claimed" | "skip-list" | "closed" | "blocked";

export interface BotCheckRecord {
  schemaVersion: 1;
  bot: string;
  /** The bot file's digest, as `__app-bot list` reports it; "" when the bot could not be read. */
  digest: string;
  /** The digest of the workflow settings the bot runs with; "" when they could not be read. */
  workflowDigest: string;
  outcome: "found" | "none" | "failed";
  /** Issues `take` may claim, newest first. Empty for a notify bot. */
  candidates: BotIssue[];
  /** Matching issues of a notify bot, newest first. Empty for every other level. */
  matches: BotIssue[];
  skipped: { key: string; reason: BotSkipReason }[];
  /** True when the tracker had more matching issues than the 100 newest Timber read. */
  truncated: boolean;
  reason: IssueListReason | null;
  diagnostic: string | null;
}

export interface BotCheckOptions {
  /** Repeated `--skip` keys, in the order given. */
  skip?: readonly string[];
}

/** The most issues one check or take reads, newest first. */
export const botListLimit = 100;
/** The most `--skip` keys one check takes. */
export const maxSkipKeys = 100;

export class BotFailure extends Error {}

/** Whether settings watch the tracker: every bot but an answer or watch bot, which has no trigger or level. */
const isTriggered = (settings: BotSettings): settings is TriggeredBotSettings =>
  settings.trigger !== null && settings.level !== null;

/**
 * The bot named, with its settings; throws a BotFailure for a missing or invalid
 * one, for an answer or watch bot, and, when `slack` is set (take --slack), for any bot
 * whose `slack.mode` is not `issue`.
 */
export async function namedBot(repository: RepositoryContext, name: string, slack = false): Promise<{ digest: string; settings: TriggeredBotSettings }> {
  const bot = (await loadBots(repository)).find(value => value.name === name);
  if (bot === undefined) throw new BotFailure(`No bot file .timber/bots/${name}.md.`);
  if (bot.error !== null) throw new BotFailure(`The bot file is invalid: ${bot.error}`);
  if (slack && bot.settings.slack?.mode !== "issue") throw new BotFailure("take --slack needs a bot with slack mode issue.");
  if (bot.settings.slack?.mode === "watch") throw new BotFailure(`${name} is a watch bot; it runs on a schedule and takes no issue.`);
  if (!isTriggered(bot.settings)) throw new BotFailure(`${name} is an answer bot; it answers in Slack and has no trigger.`);
  return { digest: bot.digest, settings: bot.settings };
}

/**
 * SHA-256, in lowercase hex, of what `.timber.toml` adds to a bot when it runs:
 * the workflow's name, the agent it falls back to (the workflow's own, else
 * the configured `[agent]`), the ordinary setup hooks, the workflow's setup hooks, and the `[copy_ignored]` files when copying is on. Throws for a workflow the settings do not define.
 * A watch bot's digest also covers `files`, from `watchFileDigests`; it throws
 * without them, so no digest that leaves out its scripts can be approved.
 */
export function botWorkflowDigest(config: RepositoryConfig, settings: Pick<BotSettings, "workflow" | "watch">,
  files?: readonly (readonly [string, string])[]): string {
  if (settings.watch !== undefined && files === undefined) throw new BotFailure("A watch bot's digest needs its listed files.");
  const name = settings.workflow;
  if (name !== null && (config.workflows === undefined || !Object.hasOwn(config.workflows, name))) {
    throw new BotFailure(`The bot names the workflow ${name}, which .timber.toml does not define.`);
  }
  const workflow = name === null ? null : config.workflows![name]!;
  // Without a workflow agent, `timber open --agent` falls back to the configured [agent].
  const command = workflow?.agent === false ? false : workflow?.agent ?? config.agent ?? null;
  const agent = command === false || command === null ? command : { command: command.command, args: [...command.args] };
  const text = JSON.stringify({ workflow: name, agent, postCreate: [...(config.hooks?.postCreate ?? [])],
    workflowPostCreate: [...(workflow?.postCreate ?? [])],
    // Left out when off, so approvals made before the setting existed stay valid.
    ...(config.copyIgnored === undefined ? {} : { copyIgnored: [...config.copyIgnored] }),
    ...(settings.watch === undefined ? {} : { files }) });
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The tracker a bot reads: its own, or the repository's default; null when neither is set. */
export function botTracker(config: RepositoryConfig, settings: BotSettings): LinkedTracker | null {
  if (settings.tracker !== null) return settings.tracker;
  return config.defaultTracker === undefined || config.defaultTracker === "none" ? null : config.defaultTracker;
}

/** A key as `__app-issue-update` checks it: a GitHub number without `#`, or a Jira or Linear key in upper case. */
export function checkedKey(tracker: LinkedTracker, key: string): string {
  if (tracker === "github") {
    if (!/^#?[1-9][0-9]{0,9}$/u.test(key)) throw new BotFailure("A GitHub issue is its number, such as 12 or #12.");
    return key.replace(/^#/u, "");
  }
  const upper = key.toUpperCase();
  if (!isJiraTicketKey(upper)) throw new BotFailure(`A ${tracker === "jira" ? "Jira" : "Linear"} issue is its key, such as ENG-12.`);
  return upper;
}

/** Person fields are Jira's only, so a bot that reads one must use Jira. */
export function checkBotTracker(tracker: LinkedTracker, settings: TriggeredBotSettings): void {
  if (tracker === "jira") return;
  if (settings.trigger.personField !== null) throw new BotFailure("trigger.field reads a person field, which only Jira has; this bot's tracker is not Jira.");
  if (settings.claim.kind === "field") throw new BotFailure("claim: { field } writes a person field, which only Jira has; this bot's tracker is not Jira.");
}

/**
 * The open list a bot reads: its trigger's label and status, and every person
 * field it compares. With `trigger` false (take --slack) the trigger is left
 * out, so the list is the newest open issues, with the claim field still read.
 */
export function botListOptions(tracker: LinkedTracker, settings: TriggeredBotSettings, trigger = true): AppIssuesOptions {
  const fields = [trigger ? settings.trigger.personField?.name : undefined, settings.claim.kind === "field" ? settings.claim.field : undefined]
    .filter((name): name is string => name !== undefined);
  return { tracker, limit: String(botListLimit),
    ...(!trigger || settings.trigger.label === null ? {} : { label: settings.trigger.label }),
    ...(!trigger || settings.trigger.status === null ? {} : { status: settings.trigger.status }),
    ...(fields.length === 0 ? {} : { personField: [...new Set(fields)] }) };
}

/** Whether a listed issue holds the signed-in account in the trigger's person field; true when the bot has none. */
export function matchesField(issue: ListedIssue, settings: TriggeredBotSettings): boolean {
  const field = settings.trigger.personField;
  return field === null || issue.personFields[field.name]?.me === true;
}

/**
 * Whether an open, matching issue is already someone's: a worktree here holds
 * it, someone else is assigned, or the bot's own claim is set. For the
 * assignee claim any assignee counts, the account itself too, so an issue
 * taken once is never taken again. What cannot be read counts as claimed.
 */
export function isClaimed(issue: ListedIssue, settings: TriggeredBotSettings): boolean {
  if (issue.worktree !== null) return true;
  const claim = settings.claim;
  if (claim.kind === "assignee") return issue.assignee !== null || issue.assignedToMe !== false;
  if (issue.assignee !== null && issue.assignedToMe !== true) return true;
  if (claim.kind === "label") return issue.labels === null || issue.labels.some(label => label.toLowerCase() === claim.label.toLowerCase());
  if (claim.kind === "field") {
    const value = issue.personFields[claim.field];
    return value === null || value === undefined || value.names.length > 0;
  }
  return false;
}

/** Whether a bot must leave an issue alone as blocked: an open issue blocks it, it has the blocked label, or that cannot be told. */
export const botBlocked = (issue: ListedIssue): boolean => issue.blocked !== false;

const shown = (issue: ListedIssue): BotIssue => ({ key: issue.key, title: issue.title, url: issue.url });

/**
 * Which open issues a bot may take, or for a notify bot which ones match. Reads
 * the tracker and changes nothing: no issue, file, or ref.
 */
export async function checkBot(cwd: string, name: string, options: BotCheckOptions, services: AppIssuesServices): Promise<BotCheckRecord> {
  const record: BotCheckRecord = { schemaVersion: 1, bot: cleanLine(name.slice(0, 80)), digest: "", workflowDigest: "", outcome: "failed",
    candidates: [], matches: [], skipped: [], truncated: false, reason: null, diagnostic: null };
  const secrets = knownSecrets(services.trackers.env);
  const failed = (error: unknown, fallback: string, reason: IssueListReason = "failed"): BotCheckRecord => ({ ...record, outcome: "failed",
    candidates: [], matches: [], skipped: [], truncated: false, reason,
    diagnostic: safeAppDiagnostic(error, [...secrets].sort((a, b) => b.length - a.length), fallback) });
  const nameError = botNameError(name);
  if (nameError) return failed(new BotFailure(nameError), "");
  let settings: TriggeredBotSettings;
  let tracker: LinkedTracker | null;
  let skip: Set<string>;
  try {
    const repository = await services.discoverRepository(cwd);
    const bot = await namedBot(repository, name);
    record.digest = bot.digest;
    settings = bot.settings;
    const config = await services.loadConfig(repository);
    record.workflowDigest = botWorkflowDigest(config, settings);
    tracker = botTracker(config, settings);
    if (tracker === null) {
      return failed(new BotFailure("The bot names no tracker and no default tracker is configured. Set tracker in the bot file, or set default_tracker."), "", "not-configured");
    }
    checkBotTracker(tracker, settings);
    const given = options.skip ?? [];
    if (given.length > maxSkipKeys) throw new BotFailure(`At most ${maxSkipKeys} --skip keys are allowed.`);
    skip = new Set(given.map(key => checkedKey(tracker!, key)));
  } catch (error) {
    return failed(error, "Cannot read this repository's bots or settings.");
  }
  const list = await readAppIssues(cwd, "open", undefined, botListOptions(tracker, settings), services);
  // The list's diagnostic is already terminal-safe, with every login value hidden.
  if (list.outcome === "failed") return { ...failed(null, "", list.reason ?? "failed"), diagnostic: list.diagnostic };
  for (const issue of list.issues) {
    if (!matchesField(issue, settings)) continue;
    if (issue.status.category === "closed") { record.skipped.push({ key: issue.key, reason: "closed" }); continue; }
    if (botBlocked(issue)) { record.skipped.push({ key: issue.key, reason: "blocked" }); continue; }
    if (settings.level === "notify") { record.matches.push(shown(issue)); continue; }
    if (isClaimed(issue, settings)) record.skipped.push({ key: issue.key, reason: "claimed" });
    else if (skip.has(issue.key.toUpperCase())) record.skipped.push({ key: issue.key, reason: "skip-list" });
    else record.candidates.push(shown(issue));
  }
  record.truncated = list.truncated;
  return { ...record, outcome: record.candidates.length > 0 || record.matches.length > 0 ? "found" : "none" };
}
