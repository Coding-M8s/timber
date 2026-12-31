import type { GithubRepository } from "../github/repository";
import type { IssueSummary, IssueTrackerRuntime } from "../app-issue/trackers";
import type { IssueListSettings, JiraConfig } from "../types";

export type IssueQuery = "sprint" | "assigned" | "open" | "search" | "board-filters" | "filters" | "people" | "milestones";

export type SprintSource = "jira-board" | "jira-jql" | "github-iteration" | "github-milestone" | "linear-cycle";

/** The current sprint a list came from. `name` is null for a saved Jira query, which has no sprint name. */
export interface SprintInfo { name: string | null; source: SprintSource }

/** A Jira board custom filter (quick filter) or saved filter ID as `--board-filter` and `--filter` take it: a positive whole number. */
export const jiraFilterIdPattern = /^[1-9][0-9]{0,17}$/u;

/** One custom filter (quick filter) of `[jira].board`. */
export interface BoardFilter {
  id: string;
  name: string;
  /** Null when the filter has none or it is blank. */
  description: string | null;
}

/** A saved Jira filter a list was narrowed by with `--filter`. */
export interface AppliedFilter { id: string; name: string }

/** A saved Jira filter the signed-in login can see. */
export interface SavedFilter extends AppliedFilter {
  /** The owner's display name, or account ID where the name is blank; null when Jira did not say. */
  owner: string | null;
  /** Whether the signed-in login owns it. */
  mine: boolean;
  /** Whether the signed-in login starred it. */
  starred: boolean;
}

/** Someone an issue can be assigned to. */
export interface Person {
  /** What the tracker assigns by: a GitHub login, a Jira account ID or a Linear user ID. */
  id: string;
  /** The display name; the GitHub login, or the ID where the tracker gives a blank name. */
  name: string;
  /** Whether this is the signed-in account; null when the account could not be read. */
  me: boolean | null;
}

/** The milestone an issue belongs to: a GitHub milestone, a Jira fix version or a Linear project. */
export interface IssueMilestone {
  /** What `--milestone` takes: a GitHub milestone number, a Jira version ID or a Linear project ID. */
  id: string;
  name: string;
}

/** An open milestone as `milestones` lists it. */
export interface Milestone extends IssueMilestone {
  /** The due date as YYYY-MM-DD; null when none is set. */
  dueOn: string | null;
  /** Open issues in it as the tracker counts them; null when that could not be read. */
  openIssues: number | null;
}

/** A `--milestone` value: one milestone's ID, or `none` for issues without one. */
export type MilestoneFilter = { id: string } | "none";

/** Milestones by due date (none last), then by name without case, then by ID, so the order never depends on the tracker's. */
export function milestoneOrder(milestones: Iterable<Milestone>): Milestone[] {
  const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return [...milestones].sort((a, b) => (a.dueOn === null ? 1 : 0) - (b.dueOn === null ? 1 : 0) || order(a.dueOn ?? "", b.dueOn ?? "")
    || order(a.name.toLowerCase(), b.name.toLowerCase()) || order(a.id, b.id));
}

/** People by name without case, then by ID, so the order never depends on the tracker's. */
export function peopleOrder(people: Iterable<Person>): Person[] {
  const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return [...people].sort((a, b) => order(a.name.toLowerCase(), b.name.toLowerCase()) || order(a.id, b.id));
}

/**
 * A person field's value on one issue. `me` is null when the signed-in account
 * or a listed person's account cannot be read; false when the field is empty.
 */
export interface PersonField { me: boolean | null; names: string[] }

/** Person fields by the name asked for; null for a field the tracker does not know on that issue's project. */
export type PersonFields = Record<string, PersonField | null>;

/**
 * A listed issue with the tracker's label names; null when they could not be read.
 * `projectStatus` and `personFields` are set only by lists that read them;
 * the record fills in null for the rest.
 */
export type ListedSummary = IssueSummary & { labels: string[] | null; projectStatus?: string | null; personFields?: PersonFields;
  /** The issue's milestone; null when it has none or it could not be read. */
  milestone: IssueMilestone | null;
  /** Open blockers read with the list itself (Jira); absent when a `blockers` reader fills them in, or none does. */
  blockedBy?: Blocker[] | null;
  /**
   * The priority read with the list itself; absent when the `pullRequests` reader fills it in (GitHub issues lists,
   * which then fills `projectStatus` too), or none does.
   */
  priority?: IssuePriority | null };

/** An issue's priority, with the same meaning as `__app-issue --details`. */
export interface IssuePriority { name: string }

/** The Status and Priority of an issue's item on a GitHub project; each null when it has none or it could not be read. */
export interface ProjectFields { projectStatus: string | null; priority: IssuePriority | null }

/** Project fields by issue URL; absent for an issue the link query did not read them for. */
export type ProjectFieldLinks = Map<string, ProjectFields>;

/** A priority from its name; null when the name is missing, not text, or blank. */
export function priorityNamed(name: unknown): IssuePriority | null {
  return typeof name === "string" && name.trim().length > 0 ? { name } : null;
}

/** An open issue that blocks a listed one. On GitHub `key` is the number, and `url` says which repository holds it. */
export interface Blocker { key: string; title: string; url: string }

/** Open blockers by issue URL; null for an issue whose blockers could not be read. */
export type BlockerLinks = Map<string, Blocker[] | null>;

export interface IssueList {
  /** Non-null only for the sprint query. */
  sprint: SprintInfo | null;
  issues: ListedSummary[];
  /** For board-filters, the board's custom filters; for a list read with `--board-filter`, the ones applied. Absent otherwise. */
  boardFilters?: BoardFilter[];
  /** For filters, the saved filters the login can see; for a list read with `--filter`, the ones applied. Absent otherwise. */
  filters?: SavedFilter[] | AppliedFilter[];
  /** For people, everyone the tracker allows as an assignee. Absent otherwise. */
  people?: Person[];
  /** For milestones, the open ones. Absent otherwise. */
  milestones?: Milestone[];
  /** True when the tracker had more matching issues, people or saved filters than the record holds. */
  truncated: boolean;
  /**
   * Reads the open pull requests the tracker links to these issues into `links`
   * as each answer arrives, so a read cut short keeps what it found. Absent when
   * the tracker has no reader. GitHub reads each issue's open blockers in the
   * same query, into `blockers`, and with `[github].project` the Status and
   * Priority of each issue whose list did not carry them, into `fields`.
   */
  pullRequests?: (issues: readonly IssueSummary[], links: PullRequestLinks, blockers: BlockerLinks, fields: ProjectFieldLinks) => Promise<void>;
  /**
   * Reads each issue's open blockers into `links` as each answer arrives, in a
   * request of its own. Absent when the tracker reads them with the list, or
   * when the pull request read fills them in too (GitHub).
   */
  blockers?: (issues: readonly IssueSummary[], links: BlockerLinks) => Promise<void>;
  /** Whether a listed issue is assigned to the signed-in account; null when that is unknown. Absent means unknown for every issue. */
  assignedToMe?: (issue: IssueSummary) => boolean | null;
}

/**
 * Whether the signed-in account is among `assignees`. An unassigned issue is
 * false even when the account is unknown; otherwise unknown assignees or an
 * unknown account give null.
 */
export function mine(assignees: readonly string[] | undefined, me: string | null, same: (a: string, b: string) => boolean): boolean | null {
  if (assignees === undefined) return null;
  if (assignees.length === 0) return false;
  return me === null ? null : assignees.some(id => same(id, me));
}

/** An open pull request the tracker itself links to an issue. Null fields mean the tracker cannot tell. */
export interface LinkedPullRequest {
  number: number;
  url: string;
  /** The pull request's head branch. */
  branch: string;
  /** True when the head is in another repository. */
  fromFork: boolean | null;
  draft: boolean | null;
}

/** Linked pull requests by issue URL; null for an issue whose links could not be read. */
export type PullRequestLinks = Map<string, LinkedPullRequest[] | null>;

/** Issues read per pull request lookup, so a whole sprint needs only a few requests. */
export const pullRequestBatch = 100;

export function batches<T>(items: readonly T[], size = pullRequestBatch): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

/** The list cannot be read because a setting it needs is missing. Nothing was contacted. */
export class NotConfigured extends Error {}

export interface ListContext {
  runtime: IssueTrackerRuntime;
  signal: AbortSignal;
  settings: IssueListSettings;
  jira: JiraConfig | undefined;
  /** The github.com repository of the selected remote; read lazily so other trackers never need one. */
  githubRepository: () => Promise<GithubRepository>;
  /** Most issues to return for assigned, open and search. */
  limit: number;
  /** Search text; empty for the other queries. */
  text: string;
  /** For sprint: keep only issues assigned to the signed-in account. */
  assignedOnly: boolean;
  /** For sprint, assigned and open on Jira: board custom filter IDs whose queries must all match; empty when none were asked for. */
  boardFilters: readonly string[];
  /** For sprint, assigned and open on Jira: saved filter IDs that must all match, in the order given; empty when none were asked for. */
  savedFilters: readonly string[];
  /** For open: keep only issues carrying this label; null for every other list. */
  label: string | null;
  /** For open: keep only issues in this status (a GitHub Project Status option); null for every other list. */
  status: string | null;
  /** For sprint, assigned and open: keep only issues in this milestone, or without one; null for no filter. */
  milestone: MilestoneFilter | null;
  /** Person fields to read on every issue, by name; empty when none were asked for. */
  personFields: readonly string[];
  /** Today, for choosing a GitHub project's current iteration. */
  now: () => Date;
}

/**
 * Largest sprint the record carries. A longer sprint is cut and marked truncated.
 */
export const maxSprintIssues = 500;

/**
 * Search words with tracker query syntax removed, so typed text can never add
 * a qualifier such as another repository.
 */
export function searchWords(text: string): string[] {
  return text.split(/\s+/u).map(word => word.replace(/["'\\:()[\]{}#]/gu, "")).filter(word => word.length > 0).slice(0, 8);
}

/** A tracker list query: `ENG-4`, `eng-4` or `ENG-` names a key; `#12` or `12` a GitHub number. */
export function keyPrefix(text: string): string | null {
  const trimmed = text.trim();
  if (/^#?[1-9][0-9]{0,9}$/u.test(trimmed)) return trimmed.replace(/^#/u, "");
  if (/^[A-Za-z][A-Za-z0-9_]{0,254}-[0-9]{0,10}$/u.test(trimmed)) return trimmed.toUpperCase();
  return null;
}
