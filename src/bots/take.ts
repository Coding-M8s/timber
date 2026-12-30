import { knownSecrets, safeAppDiagnostic } from "../app-config/input";
import { readAppIssues, type AppIssuesRecord, type AppIssuesServices, type ListedIssue } from "../app-issues/read";
import { updateIssue, type IssueUpdateOptions, type IssueUpdateRecord, type IssueUpdateServices } from "../app-issue-update/read";
import { decideNewBranchCollision, type NewBranchInspection } from "../git/new-collision";
import type { IssueLink, IssueLinkWrite, LinkedTracker } from "../git/issue-link";
import { githubTicketKey } from "../github/client";
import { planAssignment, type AssignTarget } from "../issue-assignment";
import { generateTicketBranch } from "../jira/branch";
import type { CreateWorktreeRequest, RepositoryConfig, RepositoryContext, TrackerUser, ValidatedBase, Worktree } from "../types";
import { selectWorkflow } from "../workflow";
import { BOT_PLACEHOLDER_PATTERN, botNameError, type TriggeredBotSettings } from "./file";
import { BotFailure, botBlocked, botListOptions, botTracker, botWorkflowDigest, checkBotTracker, checkedKey, isClaimed, matchesField, namedBot } from "./check";
import { cleanLine } from "./text";
import { copyIgnoredFiles, CopyIgnoredFailure } from "../copy-ignored";
import { setupRetryCommand } from "../hooks";

export interface BotTakeRecord {
  schemaVersion: 1;
  bot: string;
  /** The key as checked (a GitHub number without `#`, a Jira or Linear key in upper case), or the given text cleaned and cut short. */
  key: string;
  outcome: "taken" | "already-claimed" | "stale-digest" | "failed";
  /** The worktree this take created; set on `taken`, and on `failed` when the failure came after creation. */
  worktree: { path: string; branch: string } | null;
  /** True when `open --setup` still has work: setup hooks take did not run, or a chosen file it could not copy. */
  setupSkipped: boolean;
  /** The `claimed` event's update; null when the event writes nothing or was not reached. */
  update: IssueUpdateRecord | null;
  /** True when take removed its own claim after a failure. */
  released: boolean;
  diagnostic: string | null;
}

export interface BotTakeOptions {
  digest?: string;
  workflowDigest?: string;
  /** Take an issue that does not match the trigger, as made from a Slack message; only for a bot whose `slack.mode` is `issue`. */
  slack?: boolean;
}

/**
 * Tracker reads and writes go through the list and update services; Git work is
 * real, through the same services `timber new` uses. Assignment is a seam.
 */
export interface BotTakeServices extends AppIssuesServices {
  /** Bounds each tracker write (the claim, the event, a release) on its own. */
  updateTimeoutMs: number;
  /** The issue's assignees, read with the ticket as `timber new` reads them; undefined when the tracker did not say. */
  readAssignees(target: AssignTarget, repository: RepositoryContext): Promise<readonly TrackerUser[] | undefined>;
  readTrackerUser(target: AssignTarget): Promise<TrackerUser>;
  assignIssue(target: AssignTarget, me: TrackerUser, replace: boolean): Promise<void>;
  unassignIssue(target: AssignTarget, me: TrackerUser): Promise<void>;
  resolveBase(repository: RepositoryContext, config: RepositoryConfig): Promise<ValidatedBase>;
  inspectNewBranchCollision(repository: RepositoryContext, name: string, config: RepositoryConfig): Promise<NewBranchInspection>;
  createWorktree(repository: RepositoryContext, request: CreateWorktreeRequest, config: RepositoryConfig): Promise<Worktree>;
  writeBaseAssociation(repository: RepositoryContext, worktree: Worktree, ref: string): Promise<void>;
  writeIssueLink(repository: RepositoryContext, worktree: Worktree, link: IssueLink): Promise<IssueLinkWrite>;
  /** The host name, for `{machine}`. */
  machine(): string;
  /** Human diagnostics; stdout is reserved for the record. */
  stderr(text: string): void;
}

const hex = /^[0-9a-f]{64}$/u;

/** Placeholders filled for the `claimed` event; `{pr.url}` has no value yet. */
export function fillPlaceholders(text: string, values: Record<string, string>): string {
  return text.replace(BOT_PLACEHOLDER_PATTERN, match => values[match] ?? "");
}

/** The `claimed` event as update options; null when it writes nothing. A comment left blank once filled is dropped. */
function claimedEvent(settings: TriggeredBotSettings, tracker: LinkedTracker, values: Record<string, string>): IssueUpdateOptions | null {
  const event = settings.events.claimed;
  const comment = event.comment === null ? null : fillPlaceholders(event.comment, values);
  const fields = Object.entries(event.fields).map(([name, value]) => `${name}=${fillPlaceholders(value, values)}`);
  const options: IssueUpdateOptions = { tracker,
    ...(event.status === null ? {} : { status: event.status }),
    ...(fields.length === 0 ? {} : { field: fields }),
    ...(comment === null || comment.trim() === "" ? {} : { comment }) };
  return options.status === undefined && options.field === undefined && options.comment === undefined ? null : options;
}

function updateServices(services: BotTakeServices): IssueUpdateServices {
  return { discoverRepository: services.discoverRepository, loadConfig: services.loadConfig, githubRepository: services.githubRepository,
    trackers: services.trackers, timeoutMs: services.updateTimeoutMs };
}

/**
 * The issue take read again, while it may go on to the claim check; otherwise
 * why it must not claim it. With `slack` the trigger is not matched.
 */
function takeable(list: AppIssuesRecord, key: string, settings: TriggeredBotSettings, slack: boolean): ListedIssue | BotFailure {
  const issue = list.issues.find(value => value.key.toUpperCase() === key);
  const notOpen = () => new BotFailure(`The issue is not among the open issues the bot's tracker lists${list.truncated ? ", or is not among the newest 100" : ""}; nothing was changed.`);
  const notMatching = () => new BotFailure(`The issue no longer matches the bot's trigger${list.truncated ? ", or is not among the newest 100 matching issues" : ""}; nothing was changed.`);
  if (issue === undefined || issue.status.category === "closed") return slack ? notOpen() : notMatching();
  if (!slack && !matchesField(issue, settings)) return notMatching();
  return botBlocked(issue) ? new BotFailure("The issue is blocked, or Timber could not tell whether it is; nothing was changed.") : issue;
}

/**
 * Claim one issue for a bot and create its worktree, then apply the bot's
 * `claimed` event. Refuses before any request when the approved digests no
 * longer match the files. Re-reads the issue first and takes it only while it
 * still matches, is not blocked, and nobody has it. With `slack`, only for a
 * bot whose `slack.mode` is `issue`, the issue need not match the trigger. A failure after the claim removes the
 * claim again. Runs no setup hook, editor, or agent.
 */
export async function takeBot(cwd: string, name: string, key: string, options: BotTakeOptions,
  services: BotTakeServices): Promise<BotTakeRecord> {
  const record: BotTakeRecord = { schemaVersion: 1, bot: cleanLine(name.slice(0, 80)), key: cleanLine(key.slice(0, 80)), outcome: "failed",
    worktree: null, setupSkipped: false, update: null, released: false, diagnostic: null };
  const secrets = knownSecrets(services.trackers.env);
  const failed = (error: unknown, fallback = ""): BotTakeRecord => Object.assign(record, { outcome: "failed",
    diagnostic: safeAppDiagnostic(error, [...secrets].sort((a, b) => b.length - a.length), fallback) });
  const nameError = botNameError(name);
  if (nameError) return failed(new BotFailure(nameError));
  if (options.digest === undefined || !hex.test(options.digest) || options.workflowDigest === undefined || !hex.test(options.workflowDigest)) {
    return failed(new BotFailure("take needs --digest and --workflow-digest, each 64 lowercase hex characters, from __app-bot list or check."));
  }

  let repository: RepositoryContext;
  let config: RepositoryConfig;
  let settings: TriggeredBotSettings;
  let tracker: LinkedTracker;
  try {
    repository = await services.discoverRepository(cwd);
    const bot = await namedBot(repository, name, options.slack === true);
    config = await services.loadConfig(repository);
    settings = bot.settings;
    const workflowDigest = botWorkflowDigest(config, settings);
    if (bot.digest !== options.digest || workflowDigest !== options.workflowDigest) {
      return Object.assign(record, { outcome: "stale-digest", diagnostic: "The bot file or its workflow settings changed since they were approved; approve them again." });
    }
    if (settings.level === "notify") throw new BotFailure("A notify bot only alerts; it takes no issue.");
    const found = botTracker(config, settings);
    if (found === null) throw new BotFailure("The bot names no tracker and no default tracker is configured. Set tracker in the bot file, or set default_tracker.");
    tracker = found;
    checkBotTracker(tracker, settings);
    record.key = checkedKey(tracker, key);
  } catch (error) {
    return failed(error, "Cannot read this repository's bots or settings.");
  }

  // The same list as check, read again right before the claim; with --slack, without the trigger.
  const slack = options.slack === true;
  const list = await readAppIssues(cwd, "open", undefined, botListOptions(tracker, settings, !slack), services);
  if (list.outcome === "failed") return Object.assign(record, { outcome: "failed", diagnostic: list.diagnostic });
  const issue = takeable(list, record.key, settings, slack);
  if (issue instanceof BotFailure) return failed(issue);
  if (isClaimed(issue, settings)) return Object.assign(record, { outcome: "already-claimed" });

  const update = (changes: IssueUpdateOptions) => updateIssue(cwd, record.key, { tracker, ...changes }, updateServices(services));
  let release: () => Promise<boolean> = async () => false;
  const claim = settings.claim;
  // A write that timed out may have landed, so its claim is removed again rather than left with no worktree.
  const claimFailed = async (claimed: IssueUpdateRecord, undo: () => Promise<boolean>) => {
    Object.assign(record, { outcome: "failed", diagnostic: claimed.diagnostic });
    if (claimed.reason === "offline") record.released = await undo().catch(() => false);
    return record;
  };
  try {
    if (claim.kind === "label") {
      release = async () => (await update({ removeLabel: [claim.label] })).outcome === "updated";
      const claimed = await update({ addLabel: [claim.label] });
      if (claimed.outcome === "failed") return claimFailed(claimed, release);
    } else if (claim.kind === "field") {
      release = async () => (await update({ field: [`${claim.field}=`] })).outcome === "updated";
      const claimed = await update({ field: [`${claim.field}=me`] });
      if (claimed.outcome === "failed") return claimFailed(claimed, release);
    } else if (claim.kind === "assignee") {
      const target = await assignTarget(repository, config, tracker, record.key, services);
      const me = await services.readTrackerUser(target);
      const assignees = await services.readAssignees(target, repository);
      if (assignees === undefined) throw new BotFailure("The tracker did not report who the issue is assigned to; nothing was changed.");
      if (planAssignment(tracker, me, assignees, false).kind !== "assign") return Object.assign(record, { outcome: "already-claimed" });
      release = async () => services.unassignIssue(target, me).then(() => true, () => false);
      try { await services.assignIssue(target, me, false); } catch (error) {
        // An assignment that failed or timed out may still have been made; removing the account is harmless either way.
        failed(error, "The assignment failed.");
        record.released = await release();
        return record;
      }
    }
  } catch (error) {
    return failed(error, "The claim could not be prepared; nothing was changed.");
  }

  const releasing = async (error: unknown, fallback: string) => {
    failed(error, fallback);
    record.released = await release().catch(() => false);
    return record;
  };
  let worktree: Worktree;
  let branch: string;
  try {
    branch = generateTicketBranch(tracker === "github" ? githubTicketKey(record.key) : record.key, issue.title,
      config.maxGeneratedBranchNameLength).name;
    const base = await services.resolveBase(repository, config);
    const decision = decideNewBranchCollision(await services.inspectNewBranchCollision(repository, branch, config), { interactive: false });
    if (decision.kind === "refuse") throw new BotFailure(decision.message);
    if (decision.kind !== "create") throw new BotFailure(`Branch ${branch} already exists on a remote; no worktree was created.`);
    worktree = await services.createWorktree(repository, { kind: "new", branch, base }, config);
    record.worktree = { path: worktree.path, branch };
    await services.writeBaseAssociation(repository, worktree, base.ref);
    await services.writeIssueLink(repository, worktree, { tracker, key: record.key, url: issue.url });
  } catch (error) {
    if (record.worktree === null) return releasing(error, "The worktree could not be created.");
    const reason = error instanceof Error && error.message ? ` ${error.message}` : "";
    return releasing(new Error(`The worktree was created and kept, but its base or issue link could not be saved.${reason}`), "");
  }
  const copied = await copyForTake(repository, worktree, config, settings.workflow, services);
  const workflow = selectWorkflow(config, settings.workflow);
  record.setupSkipped = !copied || Boolean(config.hooks?.postCreate.length || workflow?.postCreate.length);

  const event = claimedEvent(settings, tracker, { "{bot}": settings.name, "{issue.key}": record.key,
    "{worktree.branch}": branch, "{pr.url}": "", "{machine}": services.machine() });
  // A failed event write leaves the work taken; `update` says what was written.
  if (event !== null) record.update = await update(event);
  return Object.assign(record, { outcome: "taken", diagnostic: null });
}

/** False when a file could not be copied: the work stays taken, and `timber open --setup` copies what is missing. */
async function copyForTake(repository: RepositoryContext, worktree: Worktree, config: RepositoryConfig,
  workflow: string | null, services: Pick<BotTakeServices, "stderr">): Promise<boolean> {
  try {
    // stdout carries the record, so the names go nowhere and only problems are reported.
    await copyIgnoredFiles(repository, worktree, config, { stdout: () => {}, stderr: text => services.stderr(text) });
    return true;
  } catch (error) {
    if (!(error instanceof CopyIgnoredFailure)) throw error;
    services.stderr(`${error.message} Run: ${setupRetryCommand(worktree.path, workflow ?? undefined)}\n`);
    return false;
  }
}

async function assignTarget(repository: RepositoryContext, config: RepositoryConfig, tracker: LinkedTracker, key: string,
  services: BotTakeServices): Promise<AssignTarget> {
  if (tracker === "github") return { tracker, repository: await services.githubRepository(repository, config), number: Number(key) };
  if (tracker === "jira") {
    if (config.jira === undefined) throw new BotFailure("Jira site settings are missing or disabled. Configure Jira with timber setup.");
    return { tracker, config: config.jira, key, commonGitDir: repository.commonGitDir };
  }
  return { tracker, key, commonGitDir: repository.commonGitDir };
}
