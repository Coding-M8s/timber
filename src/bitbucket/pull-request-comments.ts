import { z } from "zod";
import type { BitbucketRuntime } from "./client";
import { get, parsed } from "./pull-requests";
import { path } from "./pulls";
import type { BitbucketRepository } from "./repository";
import type { PullRequestComment, PullRequestComments } from "../github/pull-request-comments";

/** Comments per page, Bitbucket's largest, and the pages read at most. */
const commentsPerPage = 100;
const maxPages = 10;

/**
 * Bitbucket leaves `inline.outdated` and `inline.src_rev` out unless they are asked for,
 * and a `+` field is not enough for them, so every field read is named.
 */
const fields = ["next", "values.id", "values.created_on", "values.updated_on", "values.content.raw",
  "values.user.display_name", "values.user.nickname", "values.deleted", "values.pending", "values.parent.id",
  "values.inline.*", "values.resolution.type"].join(",");

// An odd line drops that line, not the whole answer.
const line = z.number().int().nullable().optional().transform(value => value != null && value > 0 ? value : null);
const commentSchema = z.object({
  id: z.number().int().positive(),
  created_on: z.string(),
  updated_on: z.string().nullable().optional(),
  content: z.object({ raw: z.string().nullable().optional() }).nullable().optional(),
  user: z.object({ display_name: z.string().nullable().optional(), nickname: z.string().nullable().optional() }).nullable().optional(),
  deleted: z.boolean().optional(),
  pending: z.boolean().optional(),
  parent: z.object({ id: z.number().int().positive() }).nullable().optional(),
  inline: z.object({ path: z.string(), from: line, to: line, outdated: z.boolean().optional(),
    src_rev: z.string().nullable().optional() }).nullable().optional(),
  // A resolved comment carries an object; its fields are not needed.
  resolution: z.object({}).passthrough().nullable().optional(),
});
type Comment = z.infer<typeof commentSchema>;
const pageSchema = z.object({ values: z.array(commentSchema), next: z.string().nullable().optional() });

/** A commit as Bitbucket abbreviates it; anything else is not reported. */
const revision = (value: string | null | undefined) => typeof value === "string" && /^[0-9a-f]{7,64}$/u.test(value) ? value : null;

const samePrefix = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/** Resolution belongs to a thread's first comment; replies may answer replies. */
function resolvedThreads(values: readonly Comment[]): (comment: Comment) => boolean {
  const byId = new Map(values.map(value => [value.id, value]));
  return comment => {
    const seen = new Set<number>();
    let root = comment;
    while (root.parent && byId.has(root.parent.id) && !seen.has(root.id)) {
      seen.add(root.id);
      root = byId.get(root.parent.id)!;
    }
    return root.resolution != null;
  };
}

type Placement = Pick<PullRequestComment, "path" | "newLine" | "oldLine" | "originalNewLine" | "originalOldLine" | "commit" | "outdated">;

/**
 * Bitbucket anchors an inline comment to `src_rev`. A live comment is moved to the latest
 * source commit (seen in recordings, though Bitbucket does not document when), and an
 * outdated one stays where it was written. So the lines are placed in the current diff
 * only when that commit is the pull request's head and the comment is not outdated.
 * A comment with both lines is placed on the new side.
 */
function placement(inline: Comment["inline"], head: string | null): Placement {
  if (!inline) return { path: null, newLine: null, oldLine: null, originalNewLine: null, originalOldLine: null, commit: null, outdated: false };
  const commit = revision(inline.src_rev), outdated = inline.outdated === true;
  const originalNewLine = inline.to ?? null, originalOldLine = originalNewLine === null ? inline.from ?? null : null;
  const current = !outdated && commit !== null && head !== null && samePrefix(commit, head);
  return { path: inline.path, newLine: current ? originalNewLine : null, oldLine: current ? originalOldLine : null,
    originalNewLine, originalOldLine, commit, outdated };
}

function toComment(value: Comment, head: string | null, resolved: boolean): PullRequestComment {
  const deleted = value.deleted === true;
  return {
    id: String(value.id), replyTo: value.parent ? String(value.parent.id) : null,
    author: value.user?.display_name || value.user?.nickname || null,
    createdAt: value.created_on, updatedAt: value.updated_on ?? value.created_on,
    body: deleted ? "" : value.content?.raw ?? "", deleted,
    ...placement(value.inline, head), resolved,
  };
}

/**
 * Every comment on one bitbucket.org pull request, oldest first. Drafts (`pending`) are
 * left out; deleted comments stay so their replies keep a parent. Pages are asked for by
 * number with a fixed query, so no URL from Bitbucket is followed. The runtime's login
 * must already be read; every request shares the caller's deadline signal.
 */
export async function readBitbucketPullRequestComments(base: BitbucketRepository, id: number, headCommit: string | null,
  runtime: BitbucketRuntime, signal: AbortSignal): Promise<PullRequestComments> {
  const values: Comment[] = [];
  let complete = false;
  for (let page = 1; page <= maxPages; page++) {
    const query = new URLSearchParams({ pagelen: String(commentsPerPage), page: String(page), sort: "created_on", fields });
    const answer = await get(`${path(base)}/pullrequests/${id}/comments?${query}`, runtime, signal, body => parsed(pageSchema, body));
    values.push(...answer.values);
    if (!answer.next) { complete = true; break; }
  }
  const head = revision(headCommit);
  const resolved = resolvedThreads(values);
  return { comments: values.filter(value => value.pending !== true).map(value => toComment(value, head, resolved(value))), complete };
}
