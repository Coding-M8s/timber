import { z } from "zod";
import { apiRoute, type BitbucketRuntime } from "./client";
import { path } from "./pulls";
import { get, parsed } from "./pull-requests";
import type { BitbucketRepository } from "./repository";
import { PullRequestLookupFailure } from "../github/pull-requests";
import type { PullRequestFile } from "../github/pulls";

/** Diffstat pages read at most; Bitbucket's pages hold hundreds of files each. */
const diffstatPages = 100;

const side = z.object({ path: z.string().min(1) }).nullable().optional();
const diffstatSchema = z.object({
  values: z.array(z.object({ status: z.string(), old: side, new: side })),
  next: z.string().nullable().optional(),
});

const invalid = () => new PullRequestLookupFailure("failed", "Bitbucket returned an invalid response.");

/** A diffstat entry as a changed file: the new path, and the old one when it differs. */
function fileOf(entry: z.infer<typeof diffstatSchema>["values"][number]): PullRequestFile {
  const now = entry.new?.path ?? entry.old?.path;
  if (now === undefined) throw invalid();
  const before = entry.old?.path;
  return { path: now, previousPath: before !== undefined && before !== now ? before : null };
}

/** The route of the next page; null on the last page. */
function nextRoute(next: string | null | undefined): string | null {
  if (typeof next !== "string" || next === "") return null;
  const route = apiRoute(next);
  if (route === null) throw invalid();
  return route;
}

/**
 * Every file one pull request changed, from its diffstat, every page. Bitbucket answers
 * the pull request's diffstat with a redirect to the repository's, which is followed once
 * per page. `added`, `removed`, `modified` and `renamed` all map to a path and, for a
 * rename, the old path; no status needs more, so any status with a path is kept.
 */
export async function listBitbucketPullRequestFiles(base: BitbucketRepository, id: number, runtime: BitbucketRuntime,
  signal: AbortSignal): Promise<PullRequestFile[]> {
  const files: PullRequestFile[] = [];
  let route: string | null = `${path(base)}/pullrequests/${id}/diffstat`;
  for (let page = 0; route !== null; page++) {
    if (page === diffstatPages) {
      throw new PullRequestLookupFailure("failed", `The pull request's diffstat ran past ${diffstatPages} pages, more than Timber reads; check it by hand.`);
    }
    const body = await get(route, runtime, signal, value => parsed(diffstatSchema, value), true);
    files.push(...body.values.map(fileOf));
    route = nextRoute(body.next);
  }
  return files;
}
