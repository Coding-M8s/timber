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
import { jiraFilterIdPattern, NotConfigured } from "./lists";
import type { AppliedFilter, Blocker, BlockerLinks, BoardFilter, IssueList, IssueMilestone, IssuePriority, IssueQuery, LinkedPullRequest, ListContext, ListedSummary, Milestone,
  MilestoneFilter, Person, PersonFields, ProjectFieldLinks, PullRequestLinks, SavedFilter, SprintInfo } from "./lists";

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
   * On GitHub, the Status option of this issue's item on `[github].project`; null without a project, off it,
   * with no Status or when unreadable, and always null on Jira and Linear, whose `status.name` is the column.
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
  /** The GitHub milestone, Jira fix version or Linear project the issue is in; null when none, or when it could not be read. */
  milestone: IssueMilestone | null;
  /**
   * As `__app-issue --details` gives it: the Jira priority, the Linear priority label (null for No priority), or the
   * GitHub Priority field value on `[github].project` (null without a project). Null too when it could not be read.
   */
  priority: IssuePriority | null;
}

export interface AppIssuesRecord {
  schemaVersion: 1;
  repository: { commonGitDir: string; primaryWorktreeRoot: string; currentWorktreeRoot: string } | null;
  /** Null only when the query argument was not one Timber knows. */
  query: IssueQuery | null;
  /** Null when no tracker was named and none is configured, or the input was invalid. */
  tracker: LinkedTracker | null;
  outcome: "found" | "none" | "failed";
  /** Non-null only for a found sprint. */
  sprint: SprintInfo | null;
  /** For a found board-filters list, the board's custom filters; for a found list read with `--board-filter`, the ones applied; else empty. */
  boardFilters: BoardFilter[];
  /** For a found filters list, the saved filters the login can see; for a found list read with `--filter`, the ones applied; else empty. */
  filters: SavedFilter[] | AppliedFilter[];
  /** For a found people list, everyone the tracker allows as an assignee; else empty. */
  people: Person[];
  /** For a found milestones list, the open milestones; else empty. */
  milestones: Milestone[];
  issues: ListedIssue[];
  truncated: boolean;
  /** True when `--unblocked` kept issues whose `blocked` is null, so some kept issues may be blocked. */
  unblockedPartial: boolean;
  reason: IssueListReason | null;
  diagnostic: string | null;
}

export interface AppIssuesOptions {
  tracker?: string; limit?: string; assigned?: boolean; label?: string; status?: string;
  /** Repeated `--board-filter` values, in the order given. */
  boardFilter?: readonly string[];
  /** Repeated `--filter` values (saved Jira filter IDs), in the order given. */
  filter?: readonly string[];
  /** Leave out issues whose `blocked` is true. */
  unblocked?: boolean;
  /** Repeated `--person-field` values, in the order given. */
  personField?: readonly string[];
  /** A milestone ID from `milestones`, or `none`. */
  milestone?: string;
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

const queries: readonly IssueQuery[] = ["sprint", "assigned", "open", "search", "board-filters", "filters", "people", "milestones"];
const trackers: readonly LinkedTracker[] = ["github", "jira", "linear"];
export const defaultListLimit = 50;
export const defaultSearchLimit = 10;
export const maxListLimit = 100;
/** Longest `--label`, `--status` or `--person-field`, in characters (code points). */
export const maxLabelLength = 100;
/** Most `--person-field` options in one call, counted as given. */
export const maxPersonFields = 5;
/** Most `--board-filter` options, and most `--filter` options, in one call, counted as given. */
const maxFilterOptions = 20;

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
  query: IssueQuery; tracker: LinkedTracker | null; limit: number; text: string; assignedOnly: boolean; boardFilters: string[]; savedFilters: string[];
  label: string | null; status: string | null; personFields: string[]; unblocked: boolean; milestone: MilestoneFilter | null;
}

/** What board-filters, filters, people and milestones list instead of issues. */
const notIssues: Partial<Record<IssueQuery, string>> = { "board-filters": "the board's custom filters", filters: "saved Jira filters",
  people: "the people an issue can be assigned to", milestones: "the open milestones" };

/** board-filters, filters, people and milestones list filters, people and milestones, not issues, so no issue list option applies. */
function checkNotIssuesOptions(known: IssueQuery, options: AppIssuesOptions): void {
  const what = notIssues[known];
  if (what === undefined) return;
  const given: [string, unknown][] = [["--limit", options.limit], ["--assigned", options.assigned], ["--label", options.label],
    ["--status", options.status], ["--unblocked", options.unblocked], ["--person-field", options.personField?.length],
    ["--board-filter", options.boardFilter?.length], ["--filter", options.filter?.length], ["--milestone", options.milestone]];
  const option = given.find(([, value]) => value !== undefined && value !== false && value !== 0)?.[0];
  if (option === undefined) return;
  throw new InvalidInput(`${known} lists ${what}, not issues, so ${option} does not apply.`);
}

/** A milestone ID as each tracker spells it: a GitHub milestone number, a Jira version ID or a Linear project ID (a UUID). */
export const milestoneIdPatterns: Record<LinkedTracker, RegExp> = {
  github: /^[1-9][0-9]{0,9}$/u,
  jira: /^[1-9][0-9]{0,17}$/u,
  linear: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
};

/** The `--milestone` filter; only sprint, assigned and open take it, and the ID must have its tracker's shape. */
function milestoneFilter(known: IssueQuery, value: string | undefined, tracker: LinkedTracker | null): MilestoneFilter | null {
  if (value === undefined) return null;
  if (known !== "sprint" && known !== "assigned" && known !== "open") throw new InvalidInput("--milestone applies only to sprint, assigned and open.");
  if (value === "none") return "none";
  // Without a tracker the list is not-configured, which is reported next.
  if (tracker !== null && !milestoneIdPatterns[tracker].test(value)) {
    throw new InvalidInput(`--milestone needs none or a milestone ID from milestones: ${{ github: "a GitHub milestone number such as 3",
      jira: "a Jira version ID such as 10042", linear: "a Linear project ID" }[tracker]}.`);
  }
  return { id: value };
}

/** The text and options that only some lists take. */
function checkListOptions(known: IssueQuery, text: string | undefined, options: AppIssuesOptions): void {
  if (known !== "search" && text !== undefined) throw new InvalidInput("Only search takes text.");
  checkNotIssuesOptions(known, options);
  if (options.assigned === true && known !== "sprint") throw new InvalidInput("--assigned applies only to sprint.");
}

/** The `--board-filter` or `--filter` IDs, once each in the order given; only sprint, assigned and open take them. */
function filterIds(known: IssueQuery, option: "--board-filter" | "--filter", given: readonly string[] | undefined): string[] {
  const ids = given ?? [];
  if (ids.length === 0) return [];
  if (known !== "sprint" && known !== "assigned" && known !== "open") throw new InvalidInput(`${option} applies only to sprint, assigned and open.`);
  if (ids.length > maxFilterOptions) throw new InvalidInput(`At most ${maxFilterOptions} ${option} options are allowed.`);
  const what = option === "--filter" ? "a saved filter ID from filters" : "a board custom filter ID";
  if (!ids.every(id => jiraFilterIdPattern.test(id))) throw new InvalidInput(`${option} needs ${what}, a whole number such as 10042.`);
  return [...new Set(ids)];
}

function parseInput(query: string, text: string | undefined, options: AppIssuesOptions, config: RepositoryConfig): ParsedInput {
  if (!queries.includes(query as IssueQuery)) throw new InvalidInput("Unknown list. Use sprint, assigned, open, search, board-filters, filters, people or milestones.");
  const known = query as IssueQuery;
  if (options.tracker !== undefined && !trackers.includes(options.tracker as LinkedTracker)) {
    throw new InvalidInput("Unknown tracker. Use github, jira or linear.");
  }
  if (known === "search" && options.tracker === undefined) throw new InvalidInput("A search needs --tracker github, jira or linear.");
  checkListOptions(known, text, options);
  const boardFilters = filterIds(known, "--board-filter", options.boardFilter);
  const savedFilters = filterIds(known, "--filter", options.filter);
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
    if (known === "sprint") throw new InvalidInput("A sprint is listed whole; --limit applies to assigned, open and search.");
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
  return { query: known, tracker, limit, text: text ?? "", assignedOnly: options.assigned === true, boardFilters, savedFilters,
    label: options.label ?? null,
    status: options.status ?? null, personFields: [...new Set(personFields)], unblocked: options.unblocked === true,
    milestone: milestoneFilter(known, options.milestone, tracker) };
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
async function readLinks(list: IssueList, deadline: Promise<never>, pullRequests: PullRequestLinks, blockers: BlockerLinks,
  fields: ProjectFieldLinks): Promise<void> {
  const reads = [list.pullRequests?.(list.issues, pullRequests, blockers, fields), list.blockers?.(list.issues, blockers)];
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

/** The tracker to read; throws NotConfigured, before any login is read, when there is none for this list. Board filters are named first. */
function listTracker(input: ParsedInput): LinkedTracker {
  const { query, tracker } = input;
  if (tracker === null) throw new NotConfigured("No tracker named and no default tracker configured. Pass --tracker, or set default_tracker.");
  if (tracker === "jira") return tracker;
  if (query === "board-filters" || input.boardFilters.length > 0) {
    throw new NotConfigured(`Board custom filters are a Jira feature; Timber reads none from ${names[tracker]}.`);
  }
  if (query === "filters" || input.savedFilters.length > 0) throw new NotConfigured(`Saved filters are a Jira feature; Timber reads none from ${names[tracker]}.`);
  return tracker;
}

/** The record fields a found list sets as the tracker read them. */
function listFields(result: IssueList): Pick<AppIssuesRecord, "sprint" | "boardFilters" | "filters" | "people" | "milestones" | "truncated"> {
  return { sprint: result.sprint, boardFilters: result.boardFilters ?? [], filters: result.filters ?? [], people: result.people ?? [], milestones: result.milestones ?? [],
    truncated: result.truncated };
}

/**
 * One read-only issue list for app consumers. Never prompts, writes, fetches
 * or changes a ref, and never changes an issue. No login is read and nothing is
 * contacted when the input or the list's settings are missing.
 */
export async function readAppIssues(cwd: string, query: string, text: string | undefined, options: AppIssuesOptions,
  services: AppIssuesServices): Promise<AppIssuesRecord> {
  const record: AppIssuesRecord = { schemaVersion: 1, repository: null, query: null, tracker: null, outcome: "failed",
    sprint: null, boardFilters: [], filters: [], people: [], milestones: [], issues: [], truncated: false, unblockedPartial: false, reason: null, diagnostic: null };
  const secrets = knownSecrets(services.trackers.env);
  const fail = (reason: IssueListReason, error: unknown, fallback: string) => {
    Object.assign(record, { outcome: "failed", sprint: null, boardFilters: [], filters: [], people: [], milestones: [], issues: [], truncated: false, unblockedPartial: false, reason,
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
  try { tracker = listTracker(input); } catch (error) { return fail("not-configured", error, ""); }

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
    boardFilters: input.boardFilters,
    savedFilters: input.savedFilters,
    label: input.label,
    status: input.status,
    personFields: input.personFields,
    milestone: input.milestone,
    now: services.now,
  };
  const list = { github: listGithub, jira: listJira, linear: listLinear }[tracker];
  let result: IssueList | null;
  const pullRequests: PullRequestLinks = new Map();
  const blockers: BlockerLinks = new Map();
  const fields: ProjectFieldLinks = new Map();
  try {
    try {
      result = await Promise.race([list(input.query, context), deadline]);
    } catch (error) {
      if (error instanceof NotConfigured) return fail("not-configured", error, "");
      if (error instanceof IssueReadFailure) return fail(error.reason, error, "");
      if (controller.signal.aborted) return fail("offline", late(), "");
      return fail("failed", new Error("Issue list failed."), "");
    }
    if (result !== null && result.issues.length > 0) await readLinks(result, deadline, pullRequests, blockers, fields);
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
    // A list that read no priority read no Status either; the link query read both.
    const item = issue.priority !== undefined ? issue : fields.get(issue.url);
    return { ...issue, worktree: identity === null ? null : linked.get(identity) ?? null,
      pullRequests: pullRequests.get(issue.url) ?? null, assignedToMe: result.assignedToMe?.(issue) ?? null,
      branch: branch(issue, identity), projectStatus: item?.projectStatus ?? null,
      personFields: issue.personFields ?? unknownFields(), priority: item?.priority ?? null, ...blockState(issue, blockers) };
  });
  return Object.assign(record, { outcome: "found", ...listFields(result), ...unblockedOnly(issues, input.unblocked) });
}
