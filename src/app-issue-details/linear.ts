import { z } from "zod";
import { IssueReadFailure, json, linearCategories, linearLogin, send, throwLinearErrors, unusable } from "../app-issue/trackers";
import { missingIssue } from "../linear/client";
import { isoTime, maxComments, uniqueStatuses } from "./details";
import type { DetailsContext, IssueComment, IssueDetails } from "./details";

const query = `query TimberLinearIssueDetails($id: String!) { issue(id: $id) {
  identifier url title description trashed priority priorityLabel state { name type } assignee { displayName }
  team { states(first: 100) { nodes { name type position } } }
  head: comments(first: ${maxComments}, orderBy: createdAt) { ...TimberComments }
  tail: comments(last: ${maxComments}, orderBy: createdAt) { ...TimberComments }
} }
fragment TimberComments on CommentConnection { pageInfo { hasNextPage hasPreviousPage } nodes { id createdAt body user { id displayName } } }`;

/** Linear's state types in board order; states of one type follow their position. */
const typeOrder = ["triage", "backlog", "unstarted", "started", "completed", "canceled", "duplicate"];

const state = z.object({ name: z.string().min(1), type: z.string() });
const comments = z.object({
  pageInfo: z.object({ hasNextPage: z.boolean(), hasPreviousPage: z.boolean() }),
  nodes: z.array(z.object({ id: z.string().min(1), createdAt: z.string(), body: z.string(),
    // An integration or a deleted account has no user.
    user: z.object({ id: z.string().min(1), displayName: z.string() }).nullable().optional() })),
});
const answer = z.object({ data: z.object({ issue: z.object({
  identifier: z.string().min(1),
  url: z.string().regex(/^https:\/\/linear\.app\//u),
  title: z.string().min(1),
  description: z.string().nullable().optional(),
  trashed: z.boolean().nullable().optional(),
  priority: z.number().optional(),
  priorityLabel: z.string().optional(),
  state,
  assignee: z.object({ displayName: z.string() }).nullable().optional(),
  team: z.object({ states: z.object({ nodes: z.array(state.extend({ position: z.number() })) }) }),
  head: comments,
  tail: comments,
}).nullable() }) });

const missing = "Linear has no issue with this key, or it is hidden from this login.";

/**
 * Reads the issue, its team's workflow states and its latest comments in one
 * query. Linear does not document which way `createdAt` order runs, so both ends
 * are read; together they always hold the latest comments, whichever way it runs.
 */
export async function readLinearDetails(ctx: DetailsContext): Promise<IssueDetails> {
  const token = await linearLogin(ctx.runtime, ctx.signal);
  const response = await send("linear", ctx.runtime, "https://api.linear.app/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: token },
    body: JSON.stringify({ query, variables: { id: ctx.key } }),
  }, ctx.signal);
  // Linear reports a missing issue and some login problems as GraphQL errors with HTTP 400.
  const body = await json("linear", response, status => status === 400);
  if (missingIssue(body)) throw new IssueReadFailure("not-found", missing);
  throwLinearErrors(body, "The Linear login cannot read this issue; check its team access.");
  if (!response.ok) throw unusable("linear");
  const parsed = answer.safeParse(body);
  if (!parsed.success) throw unusable("linear");
  const issue = parsed.data.data.issue;
  if (issue === null) throw new IssueReadFailure("not-found", missing);
  if (issue.trashed) throw new IssueReadFailure("not-found", "The Linear issue was deleted.");
  const category = (type: string) => {
    const known = linearCategories[type];
    if (known === undefined) throw new IssueReadFailure("failed", "The Linear issue's team has a state type Timber does not know.");
    return known;
  };
  const byId = new Map([...issue.head.nodes, ...issue.tail.nodes].map(comment => [comment.id, comment]));
  const all: IssueComment[] = [...byId.values()]
    .map(comment => ({ id: comment.id, createdAt: isoTime(comment.createdAt), body: comment.body,
      author: comment.user ? { id: comment.user.id, name: comment.user.displayName.trim() || comment.user.id } : null }))
    .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  const latest = all.slice(-maxComments);
  const more = all.length > maxComments;
  // Linear's priority 0 is "No priority".
  const priority = issue.priority !== undefined && issue.priority > 0 && issue.priorityLabel?.trim() ? { name: issue.priorityLabel } : null;
  return { tracker: "linear", key: issue.identifier, url: issue.url, title: issue.title,
    status: { name: issue.state.name, category: category(issue.state.type) },
    assignee: issue.assignee?.displayName.trim() || null,
    description: issue.description?.trim() ? issue.description : null, projectStatus: null, priority, milestone: null,
    allowedStatuses: uniqueStatuses([...issue.team.states.nodes]
      .sort((a, b) => typeOrder.indexOf(a.type) - typeOrder.indexOf(b.type) || a.position - b.position)
      .map(entry => ({ name: entry.name, category: category(entry.type) }))),
    comments: latest, moreComments: more };
}
