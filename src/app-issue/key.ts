import type { LinkedTracker } from "../git/issue-link";
import { isJiraTicketKey } from "../jira/branch";
import type { RepositoryConfig } from "../types";

const trackers: readonly LinkedTracker[] = ["github", "jira", "linear"];

/** Refused input to an issue command; its message is Timber's own wording. */
export class InvalidIssueInput extends Error {}

/**
 * The tracker an issue command uses: the one named, else the repository's
 * `default_tracker`. Null when none is named or configured; throws for an unknown name.
 */
export function pickTracker(named: string | undefined, config: RepositoryConfig): LinkedTracker | null {
  if (named !== undefined && !trackers.includes(named as LinkedTracker)) throw new InvalidIssueInput("Unknown tracker. Use github, jira or linear.");
  const fallback = config.defaultTracker === undefined || config.defaultTracker === "none" ? null : config.defaultTracker;
  return (named as LinkedTracker | undefined) ?? fallback;
}

/** The key as a tracker request takes it: a GitHub number without `#`, or a Jira or Linear key in upper case. */
export function checkIssueKey(key: string, tracker: LinkedTracker): string {
  if (tracker === "github") {
    if (!/^#?[1-9][0-9]{0,9}$/u.test(key)) throw new InvalidIssueInput("A GitHub issue is its number, such as 12 or #12.");
    return key.replace(/^#/u, "");
  }
  const checked = key.toUpperCase();
  if (!isJiraTicketKey(checked)) throw new InvalidIssueInput(`A ${tracker === "jira" ? "Jira" : "Linear"} issue is its key, such as ENG-12.`);
  return checked;
}
