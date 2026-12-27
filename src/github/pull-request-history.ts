import { z } from "zod";
import type { GithubRuntime } from "./client";
import { githubStatusFailure, post, PullRequestLookupFailure } from "./pull-requests";
import type { ChecksSummary } from "./pull-requests";
import type { GithubRepository } from "./repository";

export interface PullRequestHistory {
  createdAt: string;
  /** Null unless merged. */
  mergedAt: string | null;
  /** The checks of the earliest head that has any; null when GitHub does not say. */
  firstChecks: ChecksSummary | null;
}

/** GitHub deletes checks and statuses by the Actions retention setting, at most 90 days on a public repository. */
const checksKeptMs = 90 * 24 * 60 * 60 * 1000;
/** Activity pages of 100 entries, and pushed heads, read at most. */
const maxPages = 10;
const maxHeads = 100;
const headsPerQuery = 20;

const invalid = () => new PullRequestLookupFailure("failed", "GitHub returned an invalid response.");

const errorsSchema = z.array(z.object({ type: z.string().optional() })).optional();
const pullRequestSchema = z.object({
  data: z.object({ repository: z.object({ pullRequest: z.object({
    createdAt: z.string(), mergedAt: z.string().nullable(), closedAt: z.string().nullable(),
    headRefName: z.string().min(1), headRefOid: z.string(),
    headRepository: z.object({ name: z.string().min(1), owner: z.object({ login: z.string().min(1) }) }).nullable(),
  }) }) }),
});
const rollupsSchema = z.object({
  data: z.object({ repository: z.record(z.string(), z.unknown()).nullable() }).nullable().optional(),
  errors: errorsSchema,
});
const commitSchema = z.object({ statusCheckRollup: z.object({ state: z.string() }).nullable() });
const activitySchema = z.array(z.object({
  after: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u), timestamp: z.string(), activity_type: z.string(),
}));

const pullRequestQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    createdAt mergedAt closedAt headRefName headRefOid headRepository { name owner { login } }
  } }
}`;

/** Commit IDs travel as variables, never as query text. */
function rollupsQuery(count: number): string {
  const variables = Array.from({ length: count }, (_, index) => `$o${index}: GitObjectID!`).join(", ");
  const fields = Array.from({ length: count }, (_, index) =>
    `h${index}: object(oid: $o${index}) { ... on Commit { statusCheckRollup { state } } }`).join("\n    ");
  return `query($owner: String!, $name: String!, ${variables}) {\n  repository(owner: $owner, name: $name) {\n    ${fields}\n  }\n}`;
}

/** A commit the head branch pointed at, and when it was first pushed there. */
interface Head { oid: string; pushedAt: number }

/** The cursor of the next page; only it is taken from GitHub's Link header, never the URL. */
function nextCursor(link: string | null): string | null {
  const next = /<([^>]*)>\s*;\s*rel="next"/u.exec(link ?? "")?.[1];
  if (next === undefined) return null;
  try { return new URL(next).searchParams.get("after"); } catch { return null; }
}

/** One activity page, or null when GitHub does not let this login see it. */
async function activityPage(url: string, token: string, runtime: GithubRuntime, signal: AbortSignal):
  Promise<{ body: unknown; link: string | null } | null> {
  let response: Response;
  try {
    response = await runtime.fetch(url, { method: "GET", redirect: "error", signal,
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "timber" } });
  } catch {
    throw new PullRequestLookupFailure("offline", "Cannot reach GitHub; check connectivity and try again.");
  }
  if (!response.ok || response.redirected) {
    void response.body?.cancel().catch(() => {});
    const limited = response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0";
    // A token without the permission is refused here although it read the pull request.
    if (response.status === 404 || (response.status === 403 && !limited)) return null;
    throw githubStatusFailure(response.status);
  }
  try { return { body: await response.json(), link: response.headers.get("link") }; } catch { throw invalid(); }
}

type Entry = z.infer<typeof activitySchema>[number] & { pushedAt: number };

/**
 * The head branch's activity, oldest first, up to `endedAt`. Null when GitHub does not
 * show it, an entry is unreadable or there is more than Timber reads.
 */
async function activity(repository: GithubRepository, branch: string, endedAt: number, token: string,
  runtime: GithubRuntime, signal: AbortSignal): Promise<Entry[] | null> {
  const route = `https://api.github.com/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/activity`;
  const query = new URLSearchParams({ ref: `refs/heads/${branch}`, direction: "asc", per_page: "100" });
  const read: Entry[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const answer = await activityPage(`${route}?${query}`, token, runtime, signal);
    const entries = activitySchema.safeParse(answer?.body);
    if (answer === null || !entries.success) return null;
    const timed = entries.data.map(entry => ({ ...entry, pushedAt: Date.parse(entry.timestamp) }));
    if (timed.some(entry => Number.isNaN(entry.pushedAt))) return null;
    const kept = timed.filter(entry => entry.pushedAt <= endedAt);
    read.push(...kept);
    const cursor = nextCursor(answer.link);
    if (kept.length < timed.length || cursor === null) return read;
    query.set("after", cursor);
  }
  return null;
}

/**
 * Every commit the head branch pointed at while the pull request was open, oldest first,
 * starting with the one it was opened on; a force push does not remove one. Null when
 * the activity does not reach from the opening to the pull request's head.
 */
function headsWithin(entries: readonly Entry[], openedAt: number, headOid: string): Head[] | null {
  const headOf = (entry: Entry | undefined): Head | null => entry === undefined || entry.activity_type === "branch_deletion"
    ? null : { oid: entry.after, pushedAt: entry.pushedAt };
  // A branch name used before shows its older life first; only the last state at opening counts.
  const opening = headOf(entries.filter(entry => entry.pushedAt <= openedAt).at(-1));
  if (opening === null) return null;
  const later = entries.filter(entry => entry.pushedAt > openedAt).flatMap(entry => headOf(entry) ?? []);
  const heads = [opening, ...later];
  // A renamed branch or a push the log has not recorded leaves its newest entry behind the pull request.
  if (heads.at(-1)!.oid !== headOid) return null;
  return heads.filter((head, index) => heads.findIndex(other => other.oid === head.oid) === index);
}

const summaryOf = (state: string): ChecksSummary => state === "SUCCESS" ? "passing"
  : state === "PENDING" || state === "EXPECTED" ? "pending" : "failing";

/** A head's checks; `none` to go on to the next head, null when they cannot be told. */
function headChecks(value: unknown, errors: readonly { type?: string | undefined }[], head: Head,
  now: number): ChecksSummary | null {
  const commit = commitSchema.safeParse(value);
  const rollup = commit.success ? commit.data.statusCheckRollup : null;
  if (rollup) return summaryOf(rollup.state);
  // Beside errors a null says nothing about the commit.
  if (errors.length > 0) {
    if (errors.every(error => error.type === "NOT_FOUND" || error.type === "FORBIDDEN")) return null;
    throw new PullRequestLookupFailure("failed", "GitHub could not answer the checks query; try again later.");
  }
  // Without a commit, or past the time GitHub keeps checks, "no checks" cannot be told.
  return commit.success && now - head.pushedAt <= checksKeptMs ? "none" : null;
}

/** The checks of the first head that has any, read in order; null where an earlier head cannot be told. */
async function firstRollup(repository: GithubRepository, heads: readonly Head[], now: number, token: string,
  runtime: GithubRuntime, signal: AbortSignal): Promise<ChecksSummary | null> {
  const read = heads.slice(0, maxHeads);
  for (let start = 0; start < read.length; start += headsPerQuery) {
    const chunk = read.slice(start, start + headsPerQuery);
    const variables: Record<string, string> = { owner: repository.owner, name: repository.name };
    chunk.forEach((head, index) => { variables[`o${index}`] = head.oid; });
    const parsed = rollupsSchema.safeParse(await post({ query: rollupsQuery(chunk.length), variables }, token, runtime, signal));
    if (!parsed.success) throw invalid();
    const { data, errors = [] } = parsed.data;
    for (const [index, head] of chunk.entries()) {
      const result = headChecks(data?.repository?.[`h${index}`], errors, head, now);
      if (result !== "none") return result;
    }
  }
  return heads.length > maxHeads ? null : "none";
}

/**
 * When pull request `number` was opened and merged, and how the checks of its earliest
 * head with any ended. GitHub's activity log of the head branch names the heads, those
 * a force push replaced included. Read-only; every request shares the caller's deadline signal.
 */
export async function readGithubPullRequestHistory(repository: GithubRepository, number: number, token: string,
  runtime: GithubRuntime, signal: AbortSignal, now: number): Promise<PullRequestHistory> {
  const variables = { owner: repository.owner, name: repository.name, number };
  const parsed = pullRequestSchema.safeParse(await post({ query: pullRequestQuery, variables }, token, runtime, signal));
  if (!parsed.success) throw invalid();
  const found = parsed.data.data.repository.pullRequest;
  const history = { createdAt: found.createdAt, mergedAt: found.mergedAt };
  const head = found.headRepository;
  const openedAt = Date.parse(found.createdAt);
  if (head === null || Number.isNaN(openedAt)) return { ...history, firstChecks: null };
  const ended = found.mergedAt ?? found.closedAt;
  const entries = await activity({ owner: head.owner.login, name: head.name }, found.headRefName,
    ended === null ? Infinity : Date.parse(ended), token, runtime, signal);
  const heads = entries && headsWithin(entries, openedAt, found.headRefOid);
  return { ...history,
    firstChecks: heads === null ? null : await firstRollup(repository, heads, now, token, runtime, signal) };
}
