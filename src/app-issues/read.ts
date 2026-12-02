import { realpath } from "node:fs/promises";
import { knownSecrets, safeAppDiagnostic } from "../app-config/input";
import { IssueReadFailure, names } from "../app-issue/trackers";
import type { IssueReadReason, IssueSummary, IssueTrackerRuntime } from "../app-issue/trackers";
import type { IssueLinkRead, LinkedTracker } from "../git/issue-link";
import { githubTicketKey } from "../github/client";
import type { GithubRepository } from "../github/repository";
import { predictTicketBranch } from "../jira/branch";
import type { RepositoryConfig, RepositoryContext, Worktree, WorktreeInventory } from "../types";
import { listGithub } from "./github";
import { listJira } from "./jira";
import { listLinear } from "./linear";
import { filterIdPattern, NotConfigured } from "./lists";
import type { Blocker, BlockerLinks, FilterInfo, IssueList, IssueQuery, LinkedPullRequest, ListContext, ListedSummary, PersonFields, PullRequestLinks,
  SavedFilter, SprintInfo } from "./lists";

export type IssueListReason = IssueReadReason | "not-configured";

export interface ListedIssue extends IssueSummary {
  /** The registered worktree whose saved issue link names this issue; null when none does. */
  worktree: { path: string; branch: string | null } | null;
  /** Open pull requests the tracker links to this issue; null when the links could not be read. */
  pullRequests: LinkedPullRequest[] | null;
  /** Whether the issue is assigned to the signed-in account; false when unassigned, null when unknown. */
  assignedToMe: boolean | null;
  /**
   * The branch `timber new <tracker>:<key>` would generate for this issue with the
   * current settings and title; null when `new` could not use a generated name
   * without asking, or when the issue is not the one `new` would look up.
   */
  branch: string | null;
  /** The tracker's label names on this issue; empty when it has none, null when they could not be read. */
  labels: string[] | null;
  /**
   * On GitHub, the Status option of this issue's item on `[github].project`, for lists read from
   * the project; null otherwise, and always null on Jira and Linear, whose `status.name` is the column.
   */
  projectStatus: string | null;
  /** Each `--person-field` by name; null when the tracker does not know the field on this issue's project. */
  personFields: PersonFields;
  /** Open issues the tracker links as blocking this one; empty when none does, null when the links could not be read. */
  blockedBy: Blocker[] | null;
  /**
   * True when an open issue blocks this one or it has a label named `blocked`
   * in any case; false when neither; null when the links or labels could not be read and nothing else shows a block.
   */
  blocked: boolean | null;
}

export interface AppIssuesRecord {
  schemaVersion: 1;
  repository: { commonGitDir: string; primaryWorktreeRoot: string; currentWorktreeRoot: string } | null;
  /** Null only when the query argument was not one Timber knows. */
  query: IssueQuery | null;
  /** Null when no tracker was named and none is configured, or the input was invalid. */
  tracker: LinkedTracker | null;
  outcome: "found" | "none" | "failed";
  /** Non-null only for a found sprint, and a found filter list narrowed to the current sprint. */
  sprint: SprintInfo | null;
  /** Non-null only for a found filter list: the saved filter it came from. */
  filter: FilterInfo | null;
  /** The saved filters a found filters list holds; empty for every other list. */
  filters: SavedFilter[];
  issues: ListedIssue[];
  truncated: boolean;
  /** True when `--unblocked` kept issues whose `blocked` is null, so some kept issues may be blocked. */
  unblockedPartial: boolean;
  reason: IssueListReason | null;
  diagnostic: string | null;
}

export interface AppIssuesOptions {
  tracker?: string; limit?: string; assigned?: boolean; label?: string; status?: string;
  /** For filter: keep only issues in the current sprint. */
  sprint?: boolean;
  /** Leave out issues whose `blocked` is true. */
  unblocked?: boolean;
  /** Repeated `--person-field` values, in the order given. */
  personField?: readonly string[];
}

/** Local reads are real Git; tracker access is the seam. `timeoutMs` bounds the login read and every request together. */
export interface AppIssuesServices {
  discoverRepository(cwd: string): Promise<RepositoryContext>;
  loadConfig(repository: RepositoryContext): Promise<RepositoryConfig>;
  listWorktreeInventory(repository: RepositoryContext): Promise<readonly WorktreeInventory[]>;
  readIssueLink(repository: RepositoryContext, worktree: Worktree): Promise<IssueLinkRead>;
  githubRepository(repository: RepositoryContext, config: RepositoryConfig): Promise<GithubRepository>;
  trackers: Omit<IssueTrackerRuntime, "secret">;
  timeoutMs: number;
  now: () => Date;
}

const queries: readonly IssueQuery[] = ["sprint", "assigned", "open", "search", "filters", "filter"];
const trackers: readonly LinkedTracker[] = ["github", "jira", "linear"];
export const defaultListLimit = 50;
export const defaultSearchLimit = 10;
export const maxListLimit = 100;
/** Longest `--label`, `--status` or `--person-field`, in characters (code points). */
export const maxLabelLength = 100;
/** Most `--person-field` options in one call, counted as given. */
export const maxPersonFields = 5;

class InvalidInput extends Error {}

/** One identity per tracker issue, so a list item and a saved link compare equal across URL spellings. */
export function issueIdentity(issue: { tracker: LinkedTracker; key: string; url: string }): string | null {
  let url: URL;
  try { url = new URL(issue.url); } catch { return null; }
  if (issue.tracker === "github") {
    const [, owner, name, kind, number] = url.pathname.split("/");
    if (!owner || !name || kind !== "issues" || number !== issue.key) return null;
    return `github:${owner.toLowerCase()}/${name.toLowerCase()}#${issue.key}`;
  }
  if (issue.tracker === "jira") return `jira:${url.origin}:${issue.key.toUpperCase()}`;
  return `linear:${issue.key.toUpperCase()}`;
}

/** A tracker name from the command line: never echoed and never trimmed, since trackers compare it as given. */
export function checkName(option: string, value: string, what: string): void {
  if (value.trim().length === 0 || [...value].length > maxLabelLength || /[\p{Cc}\u2028\u2029]/u.test(value)) {
    throw new InvalidInput(`${option} needs ${what} of 1 to ${maxLabelLength} characters, not only spaces, without control characters or line breaks.`);
  }
}

interface ParsedInput {
  query: IssueQuery; tracker: LinkedTracker | null; limit: number; text: string; assignedOnly: boolean; sprintOnly: boolean;
  label: string | null; status: string | null; personFields: string[]; unblocked: boolean;
}

/** Only search and filter take text, filter's being a saved filter ID. */
function checkText(known: IssueQuery, text: string | undefined): void {
  if (known !== "search" && known !== "filter" && text !== undefined) throw new InvalidInput("Only search and filter take text.");
  if (known === "filter" && (text === undefined || !filterIdPattern.test(text))) {
    throw new InvalidInput("filter needs a saved Jira filter ID, a whole number such as 10042.");
  }
}

/** filters lists saved filters, not issues, so the options of every issue list do not apply. */
function checkFiltersOptions(known: IssueQuery, options: AppIssuesOptions): void {
  if (known === "filters" && (options.unblocked === true || (options.personField ?? []).length > 0)) {
    throw new InvalidInput("filters lists saved filters, not issues, so --person-field and --unblocked do not apply.");
  }
}

/** The options that only some lists take. */
function checkListOptions(known: IssueQuery, options: AppIssuesOptions): void {
  if (options.assigned === true && known !== "sprint" && known !== "filter") throw new InvalidInput("--assigned applies only to sprint and filter.");
  if (options.sprint === true && known !== "filter") throw new InvalidInput("--sprint applies only to filter.");
}

function parseInput(query: string, text: string | undefined, options: AppIssuesOptions, config: RepositoryConfig): ParsedInput {
  if (!queries.includes(query as IssueQuery)) throw new InvalidInput("Unknown list. Use sprint, assigned, open, search, filters or filter.");
  const known = query as IssueQuery;
  if (options.tracker !== undefined && !trackers.includes(options.tracker as LinkedTracker)) {
    throw new InvalidInput("Unknown tracker. Use github, jira or linear.");
  }
  if (known === "search" && options.tracker === undefined) throw new InvalidInput("A search needs --tracker github, jira or linear.");
  checkText(known, text);
  checkListOptions(known, options);
  checkFiltersOptions(known, options);
  if (options.label !== undefined) {
    if (known !== "open") throw new InvalidInput("--label applies only to open.");
    checkName("--label", options.label, "a label name");
  }
  if (options.status !== undefined) {
    if (known !== "open") throw new InvalidInput("--status applies only to open.");
    checkName("--status", options.status, "a status name");
  }
  const personFields = options.personField ?? [];
  if (personFields.length > maxPersonFields) throw new InvalidInput(`At most ${maxPersonFields} --person-field options are allowed.`);
  for (const name of personFields) checkName("--person-field", name, "a field name");
  if (known === "search" && (text === undefined || text.length > 200)) throw new InvalidInput("A search needs text of at most 200 characters after --.");
  let limit = known === "search" ? defaultSearchLimit : defaultListLimit;
  if (options.limit !== undefined) {
    if (known === "sprint" || known === "filters") {
      throw new InvalidInput(`${known === "sprint" ? "A sprint is" : "Saved filters are"} listed whole; --limit applies to assigned, open, search and filter.`);
    }
    if (!/^[1-9][0-9]{0,2}$/u.test(options.limit) || Number(options.limit) > maxListLimit) {
      throw new InvalidInput(`--limit must be a whole number from 1 to ${maxListLimit}.`);
    }
    limit = Number(options.limit);
  }
  const fallback = config.defaultTracker === undefined || config.defaultTracker === "none" ? null : config.defaultTracker;
  const tracker = (options.tracker as LinkedTracker | undefined) ?? fallback;
  if (tracker === "github" && options.label?.includes(",")) {
    throw new InvalidInput("GitHub reads a comma in a label filter as a list of labels, so --label cannot hold one on GitHub.");
  }
  return { query: known, tracker, limit, text: text ?? "", assignedOnly: options.assigned === true, sprintOnly: options.sprint === true,
    label: options.label ?? null,
    status: options.status ?? null, personFields: [...new Set(personFields)], unblocked: options.unblocked === true };
}

async function linkedWorktrees(repository: RepositoryContext, trees: readonly WorktreeInventory[],
  services: AppIssuesServices): Promise<Map<string, ListedIssue["worktree"]>> {
  const linked = new Map<string, ListedIssue["worktree"]>();
  const links = await Promise.all(trees.map(tree => services.readIssueLink(repository,
    { ...tree, pathExists: true, status: { kind: "unknown", reason: "not inspected" } }).catch(() => ({ kind: "none" }) as const)));
  trees.forEach((tree, index) => {
    const link = links[index]!;
    if (link.kind !== "linked") return;
    const identity = issueIdentity(link);
    if (identity !== null && !linked.has(identity)) linked.set(identity, { path: tree.path, branch: tree.branch });
  });
  return linked;
}

/** The label that marks an issue blocked, compared without case. */
const blockedLabel = "blocked";

/** Whether an issue is blocked, by its open blockers and its labels; null when neither can show it and one is unread. */
function isBlocked(blockedBy: readonly Blocker[] | null, labels: readonly string[] | null): boolean | null {
  if ((blockedBy?.length ?? 0) > 0 || labels?.some(label => label.toLowerCase() === blockedLabel)) return true;
  return blockedBy === null || labels === null ? null : false;
}

/** An issue's open blockers, read with the list or after it, and whether that makes it blocked. */
function blockState(issue: ListedSummary, blockers: BlockerLinks): Pick<ListedIssue, "blockedBy" | "blocked"> {
  const blockedBy = issue.blockedBy ?? blockers.get(issue.url) ?? null;
  return { blockedBy, blocked: isBlocked(blockedBy, issue.labels) };
}

/**
 * Reads pull requests and blockers side by side, within the list's time limit. A failure keeps the
 * links already read and leaves the rest null; reading links never fails the list.
 */
async function readLinks(list: IssueList, deadline: Promise<never>, pullRequests: PullRequestLinks, blockers: BlockerLinks): Promise<void> {
  const reads = [list.pullRequests?.(list.issues, pullRequests, blockers), list.blockers?.(list.issues, blockers)];
  await Promise.all(reads.map(read => read && Promise.race([read, deadline]).catch(() => {})));
}

/**
 * The issues `--unblocked` keeps: every one whose `blocked` is not true, filtered after reading on
 * every tracker so the rule is the same everywhere, which can leave fewer than `--limit`.
 */
function unblockedOnly(issues: ListedIssue[], unblocked: boolean): Pick<AppIssuesRecord, "issues" | "unblockedPartial"> {
  if (!unblocked) return { issues, unblockedPartial: false };
  const kept = issues.filter(issue => issue.blocked !== true);
  return { issues: kept, unblockedPartial: kept.some(issue => issue.blocked === null) };
}

/** The tracker to read; throws NotConfigured, before any login is read, when there is none for this list. */
function listTracker(query: IssueQuery, tracker: LinkedTracker | null): LinkedTracker {
  if (tracker === null) throw new NotConfigured("No tracker named and no default tracker configured. Pass --tracker, or set default_tracker.");
  if ((query === "filters" || query === "filter") && tracker !== "jira") {
    throw new NotConfigured(`Saved filters are a Jira feature for now; Timber reads none from ${names[tracker]}.`);
  }
  return tracker;
}

/** The record fields a found list sets as the tracker read them. */
function listFields(result: IssueList): Pick<AppIssuesRecord, "sprint" | "filter" | "filters" | "truncated"> {
  return { sprint: result.sprint, filter: result.filter ?? null, filters: result.filters ?? [], truncated: result.truncated };
}

/**
 * One read-only issue list for app consumers. Never prompts, writes, fetches
 * or changes a ref, and never changes an issue. No login is read and nothing is
 * contacted when the input or the list's settings are missing.
 */
export async function readAppIssues(cwd: string, query: string, text: string | undefined, options: AppIssuesOptions,
  services: AppIssuesServices): Promise<AppIssuesRecord> {
  const record: AppIssuesRecord = { schemaVersion: 1, repository: null, query: null, tracker: null, outcome: "failed",
    sprint: null, filter: null, filters: [], issues: [], truncated: false, unblockedPartial: false, reason: null, diagnostic: null };
  const secrets = knownSecrets(services.trackers.env);
  const fail = (reason: IssueListReason, error: unknown, fallback: string) => {
    Object.assign(record, { outcome: "failed", sprint: null, filter: null, filters: [], issues: [], truncated: false, unblockedPartial: false, reason,
      diagnostic: safeAppDiagnostic(error, [...secrets].sort((a, b) => b.length - a.length), fallback) });
    return record;
  };
  if (queries.includes(query as IssueQuery)) record.query = query as IssueQuery;
  let repository: RepositoryContext;
  let config: RepositoryConfig;
  let trees: readonly WorktreeInventory[];
  try {
    repository = await services.discoverRepository(cwd);
    record.repository = { commonGitDir: await realpath(repository.commonGitDir),
      primaryWorktreeRoot: repository.primaryWorktreeRoot, currentWorktreeRoot: repository.currentWorktreeRoot };
    config = await services.loadConfig(repository);
    trees = await services.listWorktreeInventory(repository);
  } catch (error) {
    return fail("failed", error, "Cannot read this repository's settings or worktrees.");
  }
  let input;
  try { input = parseInput(query, text, options, config); } catch (error) { return fail("failed", error, ""); }
  record.tracker = input.tracker;
  let tracker: LinkedTracker;
  try { tracker = listTracker(input.query, input.tracker); } catch (error) { return fail("not-configured", error, ""); }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = () => new IssueReadFailure("offline", "The issue tracker did not answer in time; check connectivity and try again.");
  // The race keeps the time limit even if a request ignores its abort signal.
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(late()); }, services.timeoutMs);
  });
  // Read once: GitHub lists and the branch prediction both need the selected repository.
  let selected: Promise<GithubRepository> | undefined;
  const githubRepository = () => selected ??= services.githubRepository(repository, config);
  const context: ListContext = {
    runtime: { ...services.trackers, secret: value => { if (value) secrets.push(value); } },
    signal: controller.signal,
    settings: config.issueLists ?? { jira: {}, github: {}, linear: {} },
    jira: config.jira,
    githubRepository: async () => {
      try { return await githubRepository(); }
      catch { throw new IssueReadFailure("failed", "The selected remote is not a github.com repository. Check the remote setting or the origin fetch URL."); }
    },
    limit: input.limit,
    text: input.text,
    assignedOnly: input.assignedOnly,
    sprintOnly: input.sprintOnly,
    label: input.label,
    status: input.status,
    personFields: input.personFields,
    now: services.now,
  };
  const list = { github: listGithub, jira: listJira, linear: listLinear }[tracker];
  let result: IssueList | null;
  const pullRequests: PullRequestLinks = new Map();
  const blockers: BlockerLinks = new Map();
  try {
    try {
      result = await Promise.race([list(input.query, context), deadline]);
    } catch (error) {
      if (error instanceof NotConfigured) return fail("not-configured", error, "");
      if (error instanceof IssueReadFailure) return fail(error.reason, error, "");
      if (controller.signal.aborted) return fail("offline", late(), "");
      return fail("failed", new Error("Issue list failed."), "");
    }
    if (result !== null && result.issues.length > 0) await readLinks(result, deadline, pullRequests, blockers);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  // A labelled or status list with no issue is none, whether the label is unknown or just unused; a
  // list cut short (GitHub pages can hold only pull requests) does not know that, so it stays found.
  if (result === null || ((input.label !== null || input.status !== null) && result.issues.length === 0 && !result.truncated)) {
    return Object.assign(record, { outcome: "none" });
  }
  const linked = result.issues.length === 0 ? new Map<string, ListedIssue["worktree"]>()
    : await linkedWorktrees(repository, trees, services);
  // `timber new github:<n>` looks the number up in the selected remote's repository, so an issue
  // from another repository (a project iteration can hold them) has no prediction.
  let ownGithub: string | null = null;
  if (tracker === "github" && result.issues.length > 0) {
    const own = await githubRepository().catch(() => null);
    if (own !== null) ownGithub = `github:${own.owner.toLowerCase()}/${own.name.toLowerCase()}#`;
  }
  const maximum = config.maxGeneratedBranchNameLength;
  const branch = (issue: IssueSummary, identity: string | null): string | null => {
    if (issue.tracker !== "github") return predictTicketBranch(issue.key, issue.title, maximum);
    if (ownGithub === null || identity !== `${ownGithub}${issue.key}`) return null;
    return predictTicketBranch(githubTicketKey(issue.key), issue.title, maximum);
  };
  // Built from entries, so a field named like an Object property, such as __proto__, stays a plain key.
  const unknownFields = (): PersonFields => Object.fromEntries(input.personFields.map(name => [name, null]));
  const issues = result.issues.map((issue): ListedIssue => {
    const identity = issueIdentity(issue);
    return { ...issue, worktree: identity === null ? null : linked.get(identity) ?? null,
      pullRequests: pullRequests.get(issue.url) ?? null, assignedToMe: result.assignedToMe?.(issue) ?? null,
      branch: branch(issue, identity), projectStatus: issue.projectStatus ?? null, personFields: issue.personFields ?? unknownFields(),
      ...blockState(issue, blockers) };
  });
  return Object.assign(record, { outcome: "found", ...listFields(result), ...unblockedOnly(issues, input.unblocked) });
}
