import { z } from "zod";
import { unusable } from "../app-issue/trackers";
import type { MissingWording } from "../app-issue/trackers";
import { jiraFilterIdPattern } from "./lists";
import type { SavedFilter } from "./lists";

/** Reads one Jira REST URL relative to the site's API root, mapping failures with `wording`. */
type ReadFilters = (path: string, wording: MissingWording) => Promise<unknown>;

/** Why a login cannot read saved filters, for the list and for each `--filter`. */
export const savedFiltersForbidden = "The Jira login cannot read saved filters; check the token's scopes.";

const wording: MissingWording = {
  forbidden: savedFiltersForbidden,
  notFound: "Jira did not answer for saved filters; check [jira].site_url.",
};

/** Most filters listed; more make the list truncated. */
const maxSavedFilters = 200;
/** Filters asked for per search page; Jira may send fewer. */
const pageSize = 50;
/** Most search pages read, counted as sent, so filters already known as starred or owned cannot hold the list until the time limit. */
const maxPages = 8;

// Only the ID, name and owner are needed; the ID must be one `--filter` accepts.
const filterEntry = z.object({
  id: z.string().regex(jiraFilterIdPattern),
  name: z.string().refine(value => value.trim().length > 0),
  owner: z.object({ displayName: z.string().optional(), accountId: z.string().optional() }).nullable().optional(),
});
type FilterEntry = z.infer<typeof filterEntry>;
const searchPage = z.object({
  values: z.array(filterEntry),
  total: z.number().int().nonnegative().optional(),
  isLast: z.boolean().optional(),
});

/** One whole list of filters; neither the starred nor the owned list pages. */
async function readList(read: ReadFilters, path: string): Promise<FilterEntry[]> {
  const parsed = z.array(filterEntry).safeParse(await read(path, wording));
  if (!parsed.success) throw unusable("jira");
  return parsed.data;
}

/**
 * Filters `GET /rest/api/3/filter/search` shows the login, by name, page by page until Jira says it is done,
 * the page limit is reached, or more than `wanted` filters outside `known` are found. `more` is true when
 * Jira had filters past the last one read.
 */
async function searchFilters(read: ReadFilters, known: ReadonlySet<string>, wanted: number): Promise<{ found: FilterEntry[]; more: boolean }> {
  const found: FilterEntry[] = [];
  let sent = 0;
  let more = false;
  for (let pages = 0; pages < maxPages; pages++) {
    const parsed = searchPage.safeParse(await read(`/rest/api/3/filter/search?expand=owner&orderBy=name&startAt=${sent}&maxResults=${pageSize}`, wording));
    if (!parsed.success) throw unusable("jira");
    const { values, total, isLast } = parsed.data;
    // Jira may send fewer than asked, so each page starts where the last ended.
    sent += values.length;
    found.push(...values.filter(filter => !known.has(filter.id)));
    more = !(values.length === 0 || isLast === true || sent >= (total ?? Infinity));
    if (!more || new Set(found.map(filter => filter.id)).size > wanted) break;
  }
  return { found, more };
}

const byName = (a: SavedFilter, b: SavedFilter) => {
  const order = (x: string, y: string) => x < y ? -1 : x > y ? 1 : 0;
  return order(a.name.toLowerCase(), b.name.toLowerCase()) || a.id.length - b.id.length || order(a.id, b.id);
};

/** Starred filters, then the other filters the login owns, then the rest, each group by name without case. */
function filterOrder(filters: Iterable<SavedFilter>): SavedFilter[] {
  const group = (filter: SavedFilter) => filter.starred ? 0 : filter.mine ? 1 : 2;
  return [...filters].sort((a, b) => group(a) - group(b) || byName(a, b));
}

/**
 * Every saved filter the signed-in login can see, up to `maxSavedFilters`: its starred filters
 * (`GET /rest/api/3/filter/favourite`) and owned ones (`GET /rest/api/3/filter/my`) whole, so
 * the cap never drops them, then filters shared with it through a project, a group or every
 * signed-in user, from `GET /rest/api/3/filter/search`. Each filter is listed once.
 */
export async function savedFilters(read: ReadFilters): Promise<{ filters: SavedFilter[]; truncated: boolean }> {
  const [starred, owned] = await Promise.all([readList(read, "/rest/api/3/filter/favourite"), readList(read, "/rest/api/3/filter/my")]);
  const starredIds = new Set(starred.map(filter => filter.id));
  const ownedIds = new Set(owned.map(filter => filter.id));
  const known = new Set([...starredIds, ...ownedIds]);
  const shared = await searchFilters(read, known, maxSavedFilters - known.size);
  const unique = new Map<string, SavedFilter>();
  for (const filter of [...starred, ...owned, ...shared.found]) {
    if (unique.has(filter.id)) continue;
    // A blank display name still names an owner, so the account ID stands in for it.
    const owner = filter.owner?.displayName?.trim() || filter.owner?.accountId || null;
    unique.set(filter.id, { id: filter.id, name: filter.name, owner, mine: ownedIds.has(filter.id), starred: starredIds.has(filter.id) });
  }
  const ordered = filterOrder(unique.values());
  return { filters: ordered.slice(0, maxSavedFilters), truncated: shared.more || ordered.length > maxSavedFilters };
}
