import { z } from "zod";
import { apiRoute, type BitbucketRuntime } from "./client";
import { commitHash, get, parsed, rejected } from "./pull-requests";
import { path } from "./pulls";
import type { BitbucketRepository } from "./repository";
import type { PullRequestHistory } from "../github/pull-request-history";
import { PullRequestLookupFailure } from "../github/pull-requests";
import type { ChecksSummary, PullRequestSummary } from "../github/pull-requests";

/** Activity pages of 50 entries, and pushed heads, read at most. */
const maxPages = 10;
const maxHeads = 20;
/**
 * How long an empty status list is believed. Bitbucket documents no retention; statuses
 * of heads replaced 23 months earlier still answered in December 2026.
 */
const statusesKeptMs = 365 * 24 * 60 * 60 * 1000;

const pullRequestSchema = z.object({
  state: z.string(),
  draft: z.boolean().optional(),
  created_on: z.string(),
  closed_on: z.string().nullable().optional(),
  source: z.object({ commit: z.object({ hash: z.unknown() }).nullable().optional() }),
});
const activitySchema = z.object({ values: z.array(z.unknown()), next: z.string().nullable().optional() });
const entrySchema = z.record(z.string(), z.unknown());
const updateSchema = z.object({ date: z.string(), source: z.object({
  commit: z.object({ hash: z.unknown() }),
  repository: z.object({ full_name: z.string() }),
}) });
const statusPageSchema = z.object({ values: z.array(z.unknown()), next: z.string().nullable().optional() });
const statusSchema = z.object({ state: z.string(), links: z.unknown().optional() });
const commitLinkSchema = z.object({ commit: z.object({ href: z.string() }) });

/** A commit the source branch pointed at, in the repository that holds it, and when it was first recorded. */
interface Head { hash: string; repository: BitbucketRepository; pushedAt: number }

const samePrefix = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/** A repository named `workspace/slug`; null for anything that would change the request path. */
function repositoryNamed(fullName: string): BitbucketRepository | null {
  const [owner, name, more] = fullName.split("/");
  const plain = (part: string | undefined): part is string => !!part && part !== "." && part !== "..";
  return more === undefined && plain(owner) && plain(name) ? { owner, name } : null;
}

/** The head an activity entry records: undefined for comments, approvals and the like, null when unreadable. */
function headOf(value: unknown): Head | null | undefined {
  const entry = entrySchema.safeParse(value);
  if (!entry.success) return null;
  if (!("update" in entry.data)) return undefined;
  const update = updateSchema.safeParse(entry.data.update);
  if (!update.success) return null;
  const hash = commitHash(update.data.source.commit.hash);
  const repository = repositoryNamed(update.data.source.repository.full_name);
  const pushedAt = Date.parse(update.data.date);
  return hash && repository && !Number.isNaN(pushedAt) ? { hash, repository, pushedAt } : null;
}

/** The heads one activity page records, as listed; null when an entry is unreadable. */
function headsOn(values: readonly unknown[]): Head[] | null {
  const heads = values.map(headOf);
  return heads.includes(null) ? null : heads.filter((head): head is Head => !!head);
}

/** Only a next page of this pull request's own activity is followed, so the login goes nowhere else. */
function nextRoute(next: string, route: string): string | null {
  const target = apiRoute(next);
  const pathOf = (value: string) => value.split("?")[0]!.toLowerCase();
  return target !== null && pathOf(target) === pathOf(route) ? target : null;
}

/**
 * Every head the pull request's activity records, oldest first; null when an update
 * entry is unreadable, none is recorded, or the activity cannot be read whole.
 */
async function recordedHeads(base: BitbucketRepository, id: number, runtime: BitbucketRuntime,
  signal: AbortSignal): Promise<Head[] | null> {
  const first = `${path(base)}/pullrequests/${id}/activity?pagelen=50`;
  const newestFirst: Head[] = [];
  let route: string | null = first;
  for (let page = 1; route !== null; page++) {
    if (page > maxPages) return null;
    const answer: z.infer<typeof activitySchema> = await get(route, runtime, signal, body => parsed(activitySchema, body));
    const listed = headsOn(answer.values);
    route = answer.next ? nextRoute(answer.next, first) : null;
    if (listed === null || (answer.next && route === null)) return null;
    newestFirst.push(...listed);
  }
  const heads = newestFirst.reverse();
  if (heads.length === 0) return null;
  return heads.filter((head, index) => heads.findIndex(other => samePrefix(other.hash, head.hash)) === index);
}

/** A status Bitbucket refused for one commit alone, which leaves the rest of the answer standing. */
class Unanswered extends PullRequestLookupFailure {
  constructor(readonly status: 403 | 404) { super("failed", "Bitbucket did not answer for this commit."); }
}

/**
 * The combined result of one status list: a failing status settles it; otherwise null
 * when more statuses remain or one is unreadable, so passing is never claimed on part of
 * a list. `none` when the list is empty.
 */
function combined(values: readonly unknown[], more: boolean): ChecksSummary | null {
  const states = values.map(value => statusSchema.safeParse(value));
  if (states.some(status => status.success && (status.data.state === "FAILED" || status.data.state === "STOPPED"))) return "failing";
  if (more || states.some(status => !status.success)) return null;
  if (states.length === 0) return "none";
  return states.every(status => status.data!.state === "SUCCESSFUL") ? "passing" : "pending";
}

const statusPage = (route: string, runtime: BitbucketRuntime, signal: AbortSignal) =>
  get(`${route}/statuses?pagelen=100`, runtime, signal, body => parsed(statusPageSchema, body), false,
    code => code === 403 || code === 404 ? new Unanswered(code) : rejected(code));

/**
 * The head's statuses from the pull request's own list, for a token without
 * read:repository:bitbucket. That list is not limited to the head, so each entry counts
 * only when its commit link names it; an entry without one leaves the answer unknown.
 */
async function pullRequestStatuses(base: BitbucketRepository, id: number, head: Head, runtime: BitbucketRuntime,
  signal: AbortSignal): Promise<ChecksSummary | null> {
  const page = await statusPage(`${path(base)}/pullrequests/${id}`, runtime, signal);
  const own: unknown[] = [];
  for (const value of page.values) {
    const status = statusSchema.safeParse(value);
    const link = status.success ? commitLinkSchema.safeParse(status.data.links) : null;
    const hash = commitHash(link?.success ? /\/commit\/([^/?#]+)$/u.exec(link.data.commit.href)?.[1] : null);
    if (!hash) return null;
    if (samePrefix(hash, head.hash)) own.push(value);
  }
  return combined(own, !!page.next);
}

/** One head's result; null when Bitbucket refuses or no longer has the commit. */
async function headChecks(base: BitbucketRepository, id: number, head: Head, current: boolean, runtime: BitbucketRuntime,
  signal: AbortSignal): Promise<ChecksSummary | null> {
  try {
    const page = await statusPage(`${path(head.repository)}/commit/${head.hash}`, runtime, signal);
    return combined(page.values, !!page.next);
  } catch (error) {
    if (!(error instanceof Unanswered)) throw error;
    if (error.status === 404 || !current) return null;
  }
  try { return await pullRequestStatuses(base, id, head, runtime, signal); }
  catch (error) {
    if (error instanceof Unanswered) return null;
    throw error;
  }
}

/**
 * The checks of the first head that has any, read in order; null where an earlier head
 * cannot be told, or where no head has any and the current one was not among them.
 */
async function firstChecks(base: BitbucketRepository, id: number, current: string | null, runtime: BitbucketRuntime,
  signal: AbortSignal, now: number): Promise<ChecksSummary | null> {
  const heads = await recordedHeads(base, id, runtime, signal);
  if (heads === null) return null;
  const isCurrent = (head: Head) => current !== null && samePrefix(head.hash, current);
  for (const head of heads.slice(0, maxHeads)) {
    const result = await headChecks(base, id, head, isCurrent(head), runtime, signal);
    if (result !== "none") return result;
    if (now - head.pushedAt > statusesKeptMs) return null;
  }
  // An activity behind the pull request has not named every head.
  return heads.length > maxHeads || !heads.some(isCurrent) ? null : "none";
}

/**
 * When pull request `id` was opened and merged, and how the checks of its earliest head
 * with any ended. Its activity names the heads, those a force push replaced included.
 * Read-only; the runtime's login must already be read and every request shares the
 * caller's deadline signal.
 */
export async function readBitbucketPullRequestHistory(base: BitbucketRepository, id: number, runtime: BitbucketRuntime,
  signal: AbortSignal, now: number): Promise<PullRequestHistory & { state: PullRequestSummary["state"] }> {
  const query = new URLSearchParams({ fields: "state,draft,created_on,closed_on,source.commit.hash" });
  const found = await get(`${path(base)}/pullrequests/${id}?${query}`, runtime, signal, body => parsed(pullRequestSchema, body));
  const state = found.state === "OPEN" ? (found.draft === true ? "draft" : "open") : found.state === "MERGED" ? "merged" : "closed";
  return { state, createdAt: found.created_on, mergedAt: state === "merged" ? found.closed_on ?? null : null,
    firstChecks: await firstChecks(base, id, commitHash(found.source.commit?.hash), runtime, signal, now) };
}
