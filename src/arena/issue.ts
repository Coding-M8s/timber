import { GithubLookupFailure } from "../github/client";
import { JiraLookupFailure } from "../jira/client";
import { LinearLookupFailure } from "../linear/client";
import type { IssueLink } from "../git/issue-link";
import { resolveIssueInput } from "../issue-input";
import { lookUpIssue, type IssueOptionServices, type RequestedIssue } from "../commands/issue-option";
import type { RepositoryConfig, RepositoryContext } from "../types";

/** The issue an arena's attempts link to; `origin` says whether a selector or the default tracker chose it. */
export interface ArenaIssueRequest { requested: RequestedIssue; origin: "explicit" | "default" }

/**
 * The issue an arena input names. A tracker selector names it outright; a bare uppercase
 * key names one only when the default tracker is Jira or Linear. Anything else links nothing.
 */
export function arenaIssueRequest(
  identity: { ticket?: string; issue?: RequestedIssue }, config: Pick<RepositoryConfig, "defaultTracker" | "jira">,
): ArenaIssueRequest | null {
  if (identity.issue !== undefined) return { requested: identity.issue, origin: "explicit" };
  if (identity.ticket === undefined) return null;
  const input = resolveIssueInput(identity.ticket, config);
  if (input.kind === "jira" || input.kind === "linear") return { requested: { tracker: input.kind, key: input.key }, origin: "default" };
  return null;
}

function notFound(error: unknown): boolean {
  return (error instanceof GithubLookupFailure || error instanceof LinearLookupFailure || error instanceof JiraLookupFailure)
    && error.reason === "not-found";
}

/**
 * Look the issue up once to confirm it and read its URL; closed issues are accepted, as for
 * `open --issue`. A default-tracker key the tracker does not know returns null, as `new`
 * falls back to a literal branch; every other failure is thrown.
 */
export async function resolveArenaIssue(
  services: Omit<IssueOptionServices, "readIssueLink">, repository: RepositoryContext, config: RepositoryConfig,
  request: ArenaIssueRequest,
): Promise<IssueLink | null> {
  try {
    return await lookUpIssue(services, repository, config, request.requested);
  } catch (error) {
    if (request.origin === "default" && notFound(error)) return null;
    throw error;
  }
}
