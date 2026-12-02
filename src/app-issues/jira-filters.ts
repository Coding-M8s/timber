import { z } from "zod";
import { unusable } from "../app-issue/trackers";
import type { MissingWording } from "../app-issue/trackers";
import { filterIdPattern } from "./lists";
import type { SavedFilter } from "./lists";

/** Reads one Jira REST path under `/rest/api/3/filter/`, mapping failures with `wording`. */
type ReadFilters = (path: string, wording: MissingWording) => Promise<unknown>;

const wording: MissingWording = {
  forbidden: "The Jira login cannot read saved filters; check the token's scopes.",
  notFound: "Jira did not answer for saved filters; check [jira].site_url.",
};

// Only the ID and name are needed; the ID must be one `filter <id>` accepts.
const filterEntry = z.object({
  id: z.string().regex(filterIdPattern),
  name: z.string().refine(value => value.trim().length > 0),
  owner: z.object({ displayName: z.string().optional(), accountId: z.string().optional() }).nullable().optional(),
});
type FilterEntry = z.infer<typeof filterEntry>;

/** One list of filters as Jira sent it; neither endpoint pages. */
async function readFilters(read: ReadFilters, path: string): Promise<FilterEntry[]> {
  const parsed = z.array(filterEntry).safeParse(await read(path, wording));
  if (!parsed.success) throw unusable("jira");
  return parsed.data;
}

/**
 * Starred filters first, in the order Jira returns them, then the other filters the account owns,
 * by name without case. Each filter appears once.
 */
function mergeFilters(starred: readonly FilterEntry[], owned: readonly FilterEntry[]): SavedFilter[] {
  const ownedIds = new Set(owned.map(filter => filter.id));
  const byId = new Map<string, SavedFilter>();
  const add = (filter: FilterEntry, isStarred: boolean) => {
    if (byId.has(filter.id)) return;
    // A blank display name still names an owner, so the account ID stands in for it.
    const owner = filter.owner?.displayName?.trim() || filter.owner?.accountId || null;
    byId.set(filter.id, { id: filter.id, name: filter.name, owner, starred: isStarred, ownedByMe: ownedIds.has(filter.id) });
  };
  for (const filter of starred) add(filter, true);
  const rest = owned.filter(filter => !byId.has(filter.id))
    .sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.id.length - b.id.length || (a.id < b.id ? -1 : 1));
  for (const filter of rest) add(filter, false);
  return [...byId.values()];
}

/** The signed-in account's starred filters and the filters it owns, read side by side. */
export async function savedFilters(read: ReadFilters): Promise<SavedFilter[]> {
  const [starred, owned] = await Promise.all([readFilters(read, "favourite"), readFilters(read, "my")]);
  return mergeFilters(starred, owned);
}
