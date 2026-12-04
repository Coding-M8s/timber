import { z } from "zod";
import { unusable } from "../app-issue/trackers";
import type { MissingWording } from "../app-issue/trackers";
import type { BoardFilter } from "./lists";

/** Reads one Jira REST URL relative to the site's API root, mapping failures with `wording`. */
type ReadBoardFilters = (path: string, wording: MissingWording) => Promise<unknown>;

/** One board custom filter with the JQL it adds to a list. */
export interface QuickFilter extends BoardFilter { jql: string }

const wording: MissingWording = {
  forbidden: "The Jira login cannot read the board's custom filters; check its access to [jira].board.",
  notFound: "Jira has no such board, or it is hidden from this login; check [jira].board.",
};

/** Filters asked for per page; Jira may send fewer. */
const pageSize = 50;
/** Most pages read, so a server that never says it is done cannot hold the list until the time limit. */
const maxPages = 20;

const quickFilter = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  name: z.string().refine(value => value.trim().length > 0),
  jql: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  position: z.number().int().optional(),
});
const page = z.object({
  values: z.array(quickFilter),
  total: z.number().int().nonnegative().optional(),
  isLast: z.boolean().optional(),
});

/**
 * Every custom filter (quick filter) of one Jira board, in board order: by `position`, and in the order
 * Jira sent them where it gives none. Reads `GET /rest/agile/1.0/board/<board>/quickfilter` page by page.
 */
export async function boardQuickFilters(read: ReadBoardFilters, board: number): Promise<QuickFilter[]> {
  return boardOrder(await readPages(read, board));
}

/** Every page of the board's custom filters as Jira sent them. Jira may send fewer than asked, so each page starts where the last ended. */
async function readPages(read: ReadBoardFilters, board: number): Promise<z.infer<typeof quickFilter>[]> {
  const found: z.infer<typeof quickFilter>[] = [];
  for (let pages = 0; pages < maxPages; pages++) {
    const parsed = page.safeParse(await read(`/rest/agile/1.0/board/${board}/quickfilter?startAt=${found.length}&maxResults=${pageSize}`, wording));
    if (!parsed.success) throw unusable("jira");
    const { values, total, isLast } = parsed.data;
    found.push(...values);
    if (values.length === 0 || isLast === true || found.length >= (total ?? Infinity)) break;
  }
  return found;
}

/** Each filter once, by `position`, keeping Jira's order for equal or missing positions. */
function boardOrder(found: readonly z.infer<typeof quickFilter>[]): QuickFilter[] {
  const unique = new Map<string, QuickFilter & { order: [number, number] }>();
  found.forEach((filter, index) => {
    const id = String(filter.id);
    if (unique.has(id)) return;
    unique.set(id, { id, name: filter.name, description: filter.description?.trim() ? filter.description : null, jql: filter.jql ?? "",
      order: [filter.position ?? Number.MAX_SAFE_INTEGER, index] });
  });
  return [...unique.values()].sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1])
    .map(({ order: _order, ...filter }) => filter);
}
