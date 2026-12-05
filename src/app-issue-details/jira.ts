import { z } from "zod";
import { IssueReadFailure, jiraCategories, jiraLogin, json, send, unusable } from "../app-issue/trackers";
import type { IssueStatus, MissingWording } from "../app-issue/trackers";
import { adfToMarkdown } from "../jira/adf";
import { isoTime, maxComments, uniqueStatuses } from "./details";
import type { DetailsContext, IssueDetails } from "./details";

const issueWording: MissingWording = {
  forbidden: "The Jira login cannot read this issue; check its access to the project.",
  notFound: "Jira has no issue with this key, or it is hidden from this login.",
};

const category = z.object({ key: z.enum(["new", "indeterminate", "done"]) });
const issue = z.object({
  key: z.string().min(1),
  fields: z.object({
    summary: z.string().min(1),
    status: z.object({ name: z.string().min(1), statusCategory: category }),
    assignee: z.object({ displayName: z.string() }).nullable().optional(),
    // Read apart, so a description Timber cannot convert never hides the issue.
    description: z.unknown().optional(),
    priority: z.object({ name: z.string() }).nullable().optional(),
  }),
});
const transitions = z.object({ transitions: z.array(z.object({
  to: z.object({ name: z.string().min(1), statusCategory: z.object({ key: z.string() }).optional() }),
})) });
const comments = z.object({
  total: z.number().int().nonnegative().optional(),
  comments: z.array(z.object({
    id: z.string().min(1),
    author: z.object({ accountId: z.string().min(1).optional(), displayName: z.string().optional() }).nullable().optional(),
    body: z.unknown().optional(),
    created: z.string(),
  })),
});

/**
 * Reads the issue, the workflow transitions it offers now, and its latest
 * comments, together. Each transition's target status is one allowed status.
 */
export async function readJiraDetails(ctx: DetailsContext): Promise<IssueDetails> {
  const login = await jiraLogin(ctx.jira, ctx.runtime, ctx.signal);
  const key = encodeURIComponent(ctx.key);
  const get = async (path: string, query: Record<string, string> = {}) => {
    const url = new URL(`${login.apiRoot}${path}`);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const response = await send("jira", ctx.runtime, url.href, { method: "GET",
      headers: { Accept: "application/json", Authorization: login.authorization } }, ctx.signal);
    return json("jira", response, undefined, issueWording);
  };
  const [readIssue, readTransitions, readComments] = await Promise.all([
    get(`/rest/api/3/issue/${key}`, { fields: "summary,status,assignee,description,priority" }),
    get(`/rest/api/3/issue/${key}/transitions`),
    // Newest first, so the latest are the ones read; they are listed oldest first.
    get(`/rest/api/3/issue/${key}/comment`, { orderBy: "-created", maxResults: String(maxComments) }),
  ]);
  const parsed = issue.safeParse(readIssue);
  const offered = transitions.safeParse(readTransitions);
  const listed = comments.safeParse(readComments);
  if (!parsed.success || !offered.success || !listed.success) throw unusable("jira");
  const { fields } = parsed.data;
  const description = adfToMarkdown(fields.description);
  const allowedStatuses: IssueStatus[] = uniqueStatuses(offered.data.transitions.map(transition => {
    const group = transition.to.statusCategory?.key;
    return { name: transition.to.name,
      category: group !== undefined && group in jiraCategories ? jiraCategories[group as keyof typeof jiraCategories] : "open" };
  }));
  const latest = listed.data.comments.slice(0, maxComments);
  return { tracker: "jira", key: parsed.data.key, url: `${login.siteOrigin}/browse/${encodeURIComponent(parsed.data.key)}`,
    title: fields.summary, assignee: fields.assignee?.displayName.trim() || null,
    status: { name: fields.status.name, category: jiraCategories[fields.status.statusCategory.key] },
    description: description.length > 0 ? description : null, projectStatus: null,
    priority: fields.priority?.name.trim() ? { name: fields.priority.name } : null, milestone: null, allowedStatuses,
    comments: latest.reverse().map(comment => ({ id: comment.id, createdAt: isoTime(comment.created), body: adfToMarkdown(comment.body),
      author: comment.author?.accountId === undefined ? null
        : { id: comment.author.accountId, name: comment.author.displayName?.trim() || comment.author.accountId } })),
    moreComments: (listed.data.total ?? 0) > latest.length };
}
