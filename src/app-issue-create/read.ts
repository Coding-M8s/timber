import { open } from "node:fs/promises";
import { knownSecrets, safeAppDiagnostic } from "../app-config/input";
import { InvalidIssueInput, pickTracker } from "../app-issue/key";
import { IssueReadFailure } from "../app-issue/trackers";
import type { IssueTrackerRuntime } from "../app-issue/trackers";
import { NotConfigured } from "../app-issues/lists";
import { checkName, milestoneIdPatterns, readAppIssues } from "../app-issues/read";
import type { AppIssuesServices } from "../app-issues/read";
import { pickName } from "../app-issue-update/plan";
import { checkChanges, updateIssue } from "../app-issue-update/read";
import type { IssueUpdateOptions, IssueUpdateReason, IssueUpdateRecord } from "../app-issue-update/read";
import type { LinkedTracker } from "../git/issue-link";
import type { GithubRepository } from "../github/repository";
import type { RepositoryConfig, RepositoryContext } from "../types";
import { createGithub, createJira, createLinear } from "./trackers";
import type { CreateContext, CreatedIssue, CreateInput } from "./trackers";

export interface IssueCreateRecord {
  schemaVersion: 1;
  /** Null when no tracker was named and none is configured, or the tracker named is unknown. */
  tracker: LinkedTracker | null;
  /** `created` whenever the issue exists, even when a later part was not set. */
  outcome: "created" | "failed";
  /** The new issue's key as `__app-issue-update` takes it; null unless created. */
  key: string | null;
  url: string | null;
  /** The title as sent, after the title rules; null when there was none to send. */
  title: string | null;
  /** The Jira issue type the issue was created with; null on GitHub and Linear, and before the create. */
  type: string | null;
  /** Whether the body was cut to the longest Timber sends. */
  bodyCut: boolean;
  /** Labels the tracker accepted. */
  labels: string[];
  assignee: IssueUpdateRecord["assignee"];
  priority: IssueUpdateRecord["priority"];
  sprint: IssueUpdateRecord["sprint"];
  milestone: IssueUpdateRecord["milestone"];
  reason: IssueUpdateReason | null;
  diagnostic: string | null;
}

export interface IssueCreateOptions {
  tracker?: string; title: string; body?: string; bodyFile?: string; type?: string;
  /** Repeated `--label`, in the order given. */
  label?: readonly string[];
  assignee?: string; priority?: string; sprint?: string; milestone?: string;
}

/** Local reads are real Git; tracker access is the seam. `timeoutMs` bounds each of the create, the milestone lookup and the update. */
export interface IssueCreateServices extends AppIssuesServices {
  trackers: Omit<IssueTrackerRuntime, "secret">;
  githubRepository(repository: RepositoryContext, config: RepositoryConfig): Promise<GithubRepository>;
}

export const defaultCreateTimeoutMs = 30_000;
/** Longest title in code points, the "…" included; Jira's summary takes no more. */
export const maxTitleLength = 255;
/** Longest body in code points, the closing line of a cut body included. */
export const maxBodyLength = 30_000;
export const cutLine = "(cut: the message was longer)";
/** Bytes read from `--body-file`: far more than `maxBodyLength` code points need, so a larger file is always cut. */
const bodyFileBytes = 256 * 1024;

/** Every character a line drops: controls (C0, DEL, C1), line and paragraph separators, and invisible format characters except the emoji joiner. */
const dropped = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]|(?!\u200d)\p{Cf}/gu;

/**
 * The title rules: the first line with visible text, tabs made spaces, control and
 * invisible format characters removed, ends trimmed, and cut to `maxTitleLength`
 * code points with "…". Throws when nothing is left.
 */
export function cleanTitle(given: string): string {
  const line = given.toWellFormed().split(/\r\n|[\n\r\u2028\u2029]/u)
    .map(text => text.replace(/\t/gu, " ").replace(dropped, "").trim())
    .find(text => text.length > 0);
  if (line === undefined) throw new InvalidIssueInput("The title is empty: --title needs a line with visible text. Nothing was sent.");
  const points = [...line];
  return points.length <= maxTitleLength ? line : `${points.slice(0, maxTitleLength - 1).join("").trimEnd()}…`;
}

/**
 * The body rules: line endings made `\n`, control and invisible format characters
 * other than tabs, line breaks and the emoji joiner removed, and a body over
 * `maxBodyLength` code points cut to end with `cutLine`. Null when blank.
 */
export function cleanBody(given: string): { body: string | null; cut: boolean } {
  const text = given.toWellFormed().replace(/\r\n?/gu, "\n").replace(/[\u2028\u2029]/gu, "\n").replace(dropped, "").trimEnd();
  if (text.trim().length === 0) return { body: null, cut: false };
  const points = [...text];
  if (points.length <= maxBodyLength) return { body: text, cut: false };
  const room = maxBodyLength - [...cutLine].length - 2;
  return { body: `${points.slice(0, room).join("").trimEnd()}\n\n${cutLine}`, cut: true };
}

async function readBodyFile(path: string): Promise<string> {
  let handle;
  try { handle = await open(path, "r"); } catch { throw new InvalidIssueInput("Cannot read --body-file; check the path and its permissions."); }
  try {
    const buffer = Buffer.alloc(bodyFileBytes);
    const { bytesRead } = await handle.read(buffer, 0, bodyFileBytes, 0);
    return new TextDecoder("utf-8").decode(buffer.subarray(0, bytesRead));
  } catch {
    throw new InvalidIssueInput("Cannot read --body-file; check the path and its permissions.");
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Creates one tracker issue for app consumers: the title and body first, then
 * the labels, assignee, priority, sprint and milestone through
 * `__app-issue-update`'s writers on the new issue. Input, settings and a
 * milestone given by name are checked before the issue is made; a part that
 * fails after that is reported, and the issue is kept.
 * Never prompts, fetches or changes a ref, and writes no file.
 */
export async function createIssue(cwd: string, options: IssueCreateOptions, services: IssueCreateServices): Promise<IssueCreateRecord> {
  const asked = (value: unknown) => value === undefined ? "not-asked" as const : "not-attempted" as const;
  const record: IssueCreateRecord = { schemaVersion: 1, tracker: null, outcome: "failed", key: null, url: null, title: null, type: null,
    bodyCut: false, labels: [],
    assignee: { outcome: asked(options.assignee), id: null }, priority: { outcome: asked(options.priority), name: null },
    sprint: { outcome: asked(options.sprint), name: null }, milestone: { outcome: asked(options.milestone), id: null, name: null },
    reason: null, diagnostic: null };
  const secrets = knownSecrets(services.trackers.env);
  const fail = (reason: IssueUpdateReason, error: unknown, fallback = "") => Object.assign(record, { outcome: "failed", reason,
    diagnostic: safeAppDiagnostic(error, [...secrets].sort((a, b) => b.length - a.length), fallback) });

  let repository: RepositoryContext;
  let config: RepositoryConfig;
  try {
    repository = await services.discoverRepository(cwd);
    config = await services.loadConfig(repository);
  } catch (error) {
    return fail("failed", error, "Cannot read this repository's settings.");
  }
  let tracker: LinkedTracker | null;
  try { tracker = pickTracker(options.tracker, config); } catch (error) { return fail("failed", error); }
  if (tracker === null) {
    return fail("not-configured", new Error("No tracker named and no default tracker configured. Pass --tracker, or set default_tracker."));
  }
  record.tracker = tracker;
  const settings = config.issueLists ?? { jira: {}, github: {}, linear: {} };

  // Everything that does not need the new issue is checked before any login is read.
  let input: CreateInput;
  let parts: IssueUpdateOptions;
  let milestoneName: string | null = null;
  try {
    const wrap = (check: () => void) => { try { check(); } catch (error) { throw new InvalidIssueInput((error as Error).message); } };
    record.title = cleanTitle(options.title);
    if (options.body !== undefined && options.bodyFile !== undefined) throw new InvalidIssueInput("Pass --body or --body-file, not both.");
    if (options.type !== undefined) {
      if (tracker !== "jira") throw new InvalidIssueInput("--type applies only to Jira.");
      wrap(() => checkName("--type", options.type!, "an issue type name"));
    }
    if (options.assignee === "none") throw new InvalidIssueInput("--assignee takes me or a person ID from people; a new issue has nobody to unassign.");
    if (options.sprint !== undefined && options.sprint !== "current") throw new InvalidIssueInput("--sprint takes current.");
    if (options.milestone !== undefined && (options.milestone === "none" || !milestoneIdPatterns[tracker].test(options.milestone))) {
      if (options.milestone === "none") throw new InvalidIssueInput("--milestone takes a milestone ID or name from milestones.");
      wrap(() => checkName("--milestone", options.milestone!, "a milestone ID or name"));
      milestoneName = options.milestone;
    }
    parts = { tracker, ...(options.label?.length ? { addLabel: options.label } : {}),
      ...(options.assignee === undefined ? {} : { assignee: options.assignee }),
      ...(options.priority === undefined ? {} : { priority: options.priority }),
      ...(options.sprint === undefined ? {} : { sprint: options.sprint }),
      ...(options.milestone === undefined || milestoneName !== null ? {} : { milestone: options.milestone }) };
    const changes = checkChanges(parts, tracker);
    if (changes.assignee !== null) record.assignee.id = changes.assignee;
    if (changes.priority !== null) record.priority.name = changes.priority;
    if (changes.milestone !== null) record.milestone.id = changes.milestone;
    const body = options.bodyFile !== undefined ? cleanBody(await readBodyFile(options.bodyFile))
      : options.body !== undefined ? cleanBody(options.body) : { body: null, cut: false };
    record.bodyCut = body.cut;
    input = { title: record.title, body: body.body, type: options.type ?? null };
  } catch (error) { return fail("failed", error); }
  if (tracker === "github" && settings.github.project === undefined && (options.priority !== undefined || options.sprint !== undefined)) {
    return fail("not-configured", new NotConfigured(`${options.priority !== undefined ? "--priority" : "--sprint"} on GitHub sets a field of a Projects board. Set [github].project to one.`));
  }
  if (tracker === "jira" && settings.jira.board === undefined && options.sprint !== undefined) {
    return fail("not-configured", new NotConfigured("--sprint on Jira uses the active sprint of [jira].board. Set [jira].board to a Scrum board."));
  }

  if (milestoneName !== null) {
    // A name is looked up in the same open milestones `__app-issues milestones` lists, before anything is made.
    const list = await readAppIssues(cwd, "milestones", undefined, { tracker }, services);
    if (list.outcome === "failed") return Object.assign(record, { reason: list.reason, diagnostic: list.diagnostic });
    const found = pickName(list.milestones, milestoneName, milestone => milestone.name);
    if (found === undefined) {
      record.milestone = { outcome: "unknown-milestone", id: null, name: null };
      return fail("failed", new Error("No open milestone has the --milestone name, as milestones lists them; nothing was created."));
    }
    record.milestone = { outcome: "not-attempted", id: found.id, name: found.name };
    parts.milestone = found.id;
  }

  const created = await createOnly(tracker, input, repository, config, settings, services, secrets);
  if ("failure" in created) return fail(created.failure.reason, created.failure.error);
  Object.assign(record, { outcome: "created", key: created.issue.key, url: created.issue.url, type: created.issue.type });

  const { tracker: _named, ...wanted } = parts;
  if (Object.keys(wanted).length === 0) return record;
  const updated = await updateIssue(cwd, created.issue.key, parts, services);
  Object.assign(record, { labels: updated.labels.added, assignee: updated.assignee, priority: updated.priority, sprint: updated.sprint,
    milestone: { ...updated.milestone, ...(milestoneName !== null && updated.milestone.name === null ? { name: record.milestone.name } : {}) } });
  if (updated.outcome === "failed") {
    Object.assign(record, { reason: updated.reason,
      diagnostic: `The issue was created, but not every part was set: ${updated.diagnostic ?? "the update failed."}` });
  }
  return record;
}

type Failure = { failure: { reason: IssueUpdateReason; error: unknown } };

/** Makes the issue with its title and body only, within the time limit. */
async function createOnly(tracker: LinkedTracker, input: CreateInput, repository: RepositoryContext, config: RepositoryConfig,
  settings: CreateContext["settings"], services: IssueCreateServices, secrets: string[]): Promise<{ issue: CreatedIssue } | Failure> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let creating = false;
  const late = () => new IssueReadFailure("offline", creating
    ? "The issue tracker did not answer in time; the issue may or may not have been created. Check the tracker before trying again."
    : "The issue tracker did not answer in time; nothing was created. Check connectivity and try again.");
  // The race keeps the time limit even if a request ignores its abort signal.
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(late()); }, services.timeoutMs);
  });
  let selected: Promise<GithubRepository> | undefined;
  const context: CreateContext = {
    runtime: { ...services.trackers, secret: value => { if (value) secrets.push(value); } },
    signal: controller.signal,
    jira: config.jira,
    settings,
    githubRepository: async () => {
      try { return await (selected ??= services.githubRepository(repository, config)); }
      catch { throw new IssueReadFailure("failed", "The selected remote is not a github.com repository. Check the remote setting or the origin fetch URL."); }
    },
    input,
    creating: () => { creating = true; },
  };
  try {
    return { issue: await Promise.race([({ github: createGithub, jira: createJira, linear: createLinear })[tracker](context), deadline]) };
  } catch (error) {
    if (error instanceof NotConfigured) return { failure: { reason: "not-configured", error } };
    if (controller.signal.aborted) return { failure: { reason: "offline", error: late() } };
    // A lost connection or a server error after the create was sent may still have made the issue.
    if (creating && error instanceof IssueReadFailure && (error.reason === "offline" || / HTTP 5\d\d;/u.test(error.message))) {
      return { failure: { reason: error.reason, error: new IssueReadFailure(error.reason,
        "The issue tracker did not answer the create; the issue may or may not have been created. Check the tracker before trying again.") } };
    }
    if (error instanceof IssueReadFailure) return { failure: { reason: error.reason, error } };
    return { failure: { reason: "failed", error: new Error(creating
      ? "Creating the issue failed; the issue may or may not have been created."
      : "Creating the issue failed; nothing was created.") } };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
