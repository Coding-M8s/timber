import type { IssueReadReason, IssueStatus, IssueSummary, IssueTrackerRuntime } from "../app-issue/trackers";
import type { LinkedTracker } from "../git/issue-link";
import type { GithubRepository } from "../github/repository";
import type { IssueListSettings, JiraConfig, TrackerUser } from "../types";

export type IssueDetailsReason = IssueReadReason | "not-configured";

export interface IssueComment {
  /** The tracker's own comment ID. */
  id: string;
  /** Null when the tracker names no person, such as a deleted account or an integration. */
  author: TrackerUser | null;
  /** ISO 8601 in UTC; null when the tracker sent a time Timber cannot read. */
  createdAt: string | null;
  /** Markdown; Jira's rich text is converted from ADF. */
  body: string;
}

export interface IssueDetails extends IssueSummary {
  /** Markdown; null when the issue has none. */
  description: string | null;
  /** GitHub: the Status option of the issue's item on `[github].project`; null elsewhere, off the project, or with no project. */
  projectStatus: string | null;
  /** Null when the issue has none, or GitHub has no Priority field on `[github].project`. */
  priority: { name: string } | null;
  /** Always null until issues carry milestones. */
  milestone: null;
  /** The statuses the issue can be moved to, in the tracker's order, each name once. */
  allowedStatuses: IssueStatus[];
  /** The latest comments, at most `maxComments`, oldest first. */
  comments: IssueComment[];
  /** True when the issue has older comments than those listed. */
  moreComments: boolean;
}

export interface IssueDetailsRecord {
  schemaVersion: 1;
  /** The key as checked (a GitHub number without `#`, a Jira or Linear key in upper case), or the given text cleaned and cut short. */
  key: string;
  /** Null when no tracker was named and none is configured, or the tracker named is unknown. */
  tracker: LinkedTracker | null;
  outcome: "found" | "failed";
  /** Non-null only when found. */
  issue: IssueDetails | null;
  reason: IssueDetailsReason | null;
  diagnostic: string | null;
}

export interface DetailsContext {
  runtime: IssueTrackerRuntime;
  /** Aborted when the time limit runs out; every request shares it. */
  signal: AbortSignal;
  jira: JiraConfig | undefined;
  settings: IssueListSettings;
  /** The github.com repository of the selected remote; read lazily so other trackers never need one. */
  githubRepository: () => Promise<GithubRepository>;
  /** The checked key. */
  key: string;
}

/** Most comments in one record: the latest ones. */
export const maxComments = 50;
/** A Jira read takes three requests, run together. */
export const defaultDetailsTimeoutMs = 20_000;

/** A tracker time as ISO 8601 in UTC; Jira writes offsets as +0000. Null when unreadable. */
export function isoTime(value: string): string | null {
  const time = new Date(value.replace(/([+-]\d{2})(\d{2})$/u, "$1:$2"));
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}

/** Statuses without repeated names, keeping the first, compared without case. */
export function uniqueStatuses(statuses: readonly IssueStatus[]): IssueStatus[] {
  const seen = new Set<string>();
  return statuses.filter(status => {
    const name = status.name.toLowerCase();
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}
