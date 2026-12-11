import { z } from "zod";
import type { GithubRuntime } from "./client";
import { post, PullRequestLookupFailure } from "./pull-requests";
import type { GithubRepository } from "./repository";

/**
 * One comment on a pull request, as `__app-pr comments` reports it on either host.
 * A comment with no path is a general comment; a path with no lines is a file comment.
 */
export interface PullRequestComment {
  /** Opaque and unique within the pull request. */
  id: string;
  /** The comment this one answers, which may itself be a reply; null for a thread's first comment. */
  replyTo: string | null;
  /** GitHub login or Bitbucket display name; null when the account is gone. */
  author: string | null;
  createdAt: string;
  updatedAt: string;
  /** The text as the host stores it; empty for a deleted comment. */
  body: string;
  deleted: boolean;
  path: string | null;
  /** Where the comment sits in the pull request's current diff; null when the host does not place it there. */
  newLine: number | null;
  oldLine: number | null;
  /** Where the comment sits in the diff of `commit`. */
  originalNewLine: number | null;
  originalOldLine: number | null;
  /** GitHub: the commit it was written on. Bitbucket: the commit it is anchored to, 12 hex characters. */
  commit: string | null;
  outdated: boolean;
  /** Null where the host has no resolution for this kind of comment. */
  resolved: boolean | null;
}

export interface PullRequestComments { comments: PullRequestComment[]; complete: boolean }

/** Each paged connection is asked for at most this many times, so one huge pull request stays inside the time limit. */
const maxPages = 10;

const author = z.object({ login: z.string() }).nullable();
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable().optional() });
const issueCommentSchema = z.object({ id: z.string(), author, body: z.string(), createdAt: z.string(), updatedAt: z.string() });
const reviewSchema = issueCommentSchema.extend({ state: z.string() });
const reviewCommentSchema = issueCommentSchema.extend({
  state: z.string(), path: z.string(), replyTo: z.object({ id: z.string() }).nullable(),
  originalCommit: z.object({ oid: z.string() }).nullable(),
  line: z.number().int().nullable(), originalLine: z.number().int().nullable(), outdated: z.boolean(),
});
const threadSchema = z.object({
  isResolved: z.boolean(), diffSide: z.string().nullable(), subjectType: z.string().nullable().optional(),
  comments: z.object({ pageInfo, nodes: z.array(reviewCommentSchema.nullable()) }),
});
const connection = <T extends z.ZodType>(node: T) => z.object({ pageInfo, nodes: z.array(node.nullable()) }).optional();
const responseSchema = z.object({
  data: z.object({ repository: z.object({ pullRequest: z.object({
    comments: connection(issueCommentSchema),
    reviews: connection(reviewSchema),
    reviewThreads: connection(threadSchema),
  }).nullable() }).nullable() }).nullable().optional(),
  errors: z.array(z.object({ type: z.string().optional() })).optional(),
});
type Thread = z.infer<typeof threadSchema>;

const fields = "id author { login } body createdAt updatedAt";
const connections = [
  ["comments", `${fields}`],
  ["reviews", `${fields} state`],
  ["reviewThreads", `isResolved diffSide subjectType comments(first: 100) { pageInfo { hasNextPage } nodes {
        ${fields} state path replyTo { id } originalCommit { oid } line originalLine outdated } }`],
] as const;
type Connection = typeof connections[number][0];

/** Only connections with pages left are asked for again; cursors travel as variables. */
const query = `query($owner: String!, $name: String!, $number: Int!, ${connections.map(([name]) =>
  `$${name}After: String, $${name}Wanted: Boolean!`).join(", ")}) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      ${connections.map(([name, nodes]) => `${name}(first: 100, after: $${name}After) @include(if: $${name}Wanted) {
        pageInfo { hasNextPage endCursor } nodes { ${nodes} } }`).join("\n      ")}
    }
  }
}`;

const general = (node: z.infer<typeof issueCommentSchema>): PullRequestComment => ({
  id: node.id, replyTo: null, author: node.author?.login ?? null, createdAt: node.createdAt, updatedAt: node.updatedAt,
  body: node.body, deleted: false, path: null, newLine: null, oldLine: null, originalNewLine: null, originalOldLine: null,
  commit: null, outdated: false, resolved: null,
});

/** GitHub puts removed lines on the LEFT side; added and context lines on the RIGHT. */
function threadComments(thread: Thread): PullRequestComment[] {
  const file = thread.subjectType === "FILE";
  const left = thread.diffSide === "LEFT";
  const side = (line: number | null) => file ? { newLine: null, oldLine: null }
    : left ? { newLine: null, oldLine: line } : { newLine: line, oldLine: null };
  return thread.comments.nodes.flatMap(node => {
    if (node === null || node.state === "PENDING") return [];
    const now = side(node.line), then = side(node.originalLine);
    return [{ ...general(node), replyTo: node.replyTo?.id ?? null, path: node.path, ...now,
      originalNewLine: then.newLine, originalOldLine: then.oldLine, commit: node.originalCommit?.oid ?? null,
      outdated: node.outdated, resolved: thread.isResolved }];
  });
}

type PullRequestPage = NonNullable<NonNullable<NonNullable<z.infer<typeof responseSchema>["data"]>["repository"]>["pullRequest"]>;
interface Section { info: z.infer<typeof pageInfo>; items: PullRequestComment[]; incomplete: boolean }

/**
 * The comments in one answer, per connection. Review summaries count only when
 * submitted with text; a thread over one page leaves the list incomplete.
 */
function pageSections(page: PullRequestPage): Record<Connection, Section | undefined> {
  const { comments: notes, reviews, reviewThreads: threads } = page;
  const notDraft = (node: z.infer<typeof reviewSchema> | null) => node !== null && node.state !== "PENDING" && node.body.trim() !== "";
  return {
    comments: notes && { info: notes.pageInfo, items: notes.nodes.flatMap(node => node ? [general(node)] : []), incomplete: false },
    reviews: reviews && { info: reviews.pageInfo, items: reviews.nodes.filter(notDraft).map(node => general(node!)), incomplete: false },
    reviewThreads: threads && { info: threads.pageInfo, items: threads.nodes.flatMap(thread => thread ? threadComments(thread) : []),
      incomplete: threads.nodes.some(thread => thread?.comments.pageInfo.hasNextPage) },
  };
}

/**
 * Moves one connection to its next page, or drops it when it has none; false when
 * something was left unread: a thread over one page, or more pages without a cursor.
 */
function advance(after: Map<Connection, string | null>, name: Connection, answer: Section): boolean {
  const { hasNextPage, endCursor } = answer.info;
  if (hasNextPage && endCursor) after.set(name, endCursor);
  else after.delete(name);
  return !answer.incomplete && (!hasNextPage || !!endCursor);
}

/** Cursors and which connections to ask for, as GraphQL variables. */
function pageVariables(repository: GithubRepository, number: number, after: Map<Connection, string | null>): Record<string, unknown> {
  const variables: Record<string, unknown> = { owner: repository.owner, name: repository.name, number };
  for (const [name] of connections) {
    variables[`${name}After`] = after.get(name) ?? null;
    variables[`${name}Wanted`] = after.has(name);
  }
  return variables;
}

/**
 * One comments query; a missing pull request or an unreadable answer fails the lookup.
 * `partial` is true when GitHub answered with errors beside the data, so nodes may be missing.
 */
async function ask(repository: GithubRepository, number: number, variables: Record<string, unknown>, token: string,
  runtime: GithubRuntime, signal: AbortSignal): Promise<{ pullRequest: PullRequestPage; partial: boolean }> {
  const parsed = responseSchema.safeParse(await post({ query, variables }, token, runtime, signal));
  if (!parsed.success) throw new PullRequestLookupFailure("failed", "GitHub returned an invalid response.");
  const pullRequest = parsed.data.data?.repository?.pullRequest;
  if (pullRequest === null || pullRequest === undefined) {
    throw new PullRequestLookupFailure("failed", parsed.data.errors?.some(error => error.type === "NOT_FOUND")
      ? `GitHub pull request #${number} in ${repository.owner}/${repository.name} is missing or inaccessible to the selected account.`
      : "GitHub could not answer the pull request comments query.");
  }
  return { pullRequest, partial: (parsed.data.errors?.length ?? 0) > 0 };
}

/**
 * Every submitted comment on one pull request: general comments, review summaries with
 * text, and review comments with their thread's resolution. Read-only GraphQL queries
 * sharing the caller's deadline signal. `complete` is false when a page limit was reached.
 */
export async function readGithubPullRequestComments(repository: GithubRepository, number: number, token: string,
  runtime: GithubRuntime, signal: AbortSignal): Promise<PullRequestComments> {
  const comments: PullRequestComment[] = [];
  let complete = true;
  const after = new Map<Connection, string | null>(connections.map(([name]) => [name, null]));
  for (let page = 0; after.size > 0; page++) {
    if (page === maxPages) { complete = false; break; }
    const answered = await ask(repository, number, pageVariables(repository, number, after), token, runtime, signal);
    if (answered.partial) complete = false;
    const sections = pageSections(answered.pullRequest);
    for (const name of [...after.keys()]) {
      const answer = sections[name];
      if (answer === undefined) throw new PullRequestLookupFailure("failed", "GitHub returned an invalid response.");
      comments.push(...answer.items);
      if (!advance(after, name, answer)) complete = false;
    }
  }
  return { comments, complete };
}
