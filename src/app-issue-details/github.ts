import { z } from "zod";
import { githubHeaders, githubLogin, IssueReadFailure, json, send, unusable } from "../app-issue/trackers";
import type { IssueStatus } from "../app-issue/trackers";
import { NotConfigured } from "../app-issues/lists";
import { isoTime, maxComments, uniqueStatuses } from "./details";
import type { DetailsContext, IssueComment, IssueDetails } from "./details";

const api = "https://api.github.com";
const graphqlErrors = z.object({ errors: z.array(z.object({ type: z.string().optional() })).min(1) });

const issueQuery = `query TimberIssueDetails($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) {
    url title body state assignees(first: 1) { nodes { login } }
    comments(last: ${maxComments}) { totalCount nodes { id createdAt body author { login ... on User { name } } } }
  } }
}`;
const issueAnswer = z.object({ data: z.object({ repository: z.object({ issue: z.object({
  url: z.string().regex(/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/[1-9][0-9]*$/u),
  title: z.string().min(1),
  body: z.string().nullable(),
  state: z.enum(["OPEN", "CLOSED"]),
  assignees: z.object({ nodes: z.array(z.object({ login: z.string() }).nullable()) }),
  comments: z.object({ totalCount: z.number().int().nonnegative(), nodes: z.array(z.object({
    id: z.string().min(1),
    createdAt: z.string(),
    body: z.string(),
    // A deleted account answers as null.
    author: z.object({ login: z.string().min(1), name: z.string().nullable().optional() }).nullable(),
  }).nullable()) }),
}).nullable() }).nullable() }) });

const projectQuery = `query TimberIssueProjectDetails($owner: String!, $name: String!, $number: Int!, $projectOwner: String!, $project: Int!) {
  repositoryOwner(login: $projectOwner) { ... on ProjectV2Owner { projectV2(number: $project) { id
    field(name: "Status") { ... on ProjectV2SingleSelectField { options { name } } } } } }
  repository(owner: $owner, name: $name) { issue(number: $number) { projectItems(first: 50) { nodes { project { id }
    status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
    priority: fieldValueByName(name: "Priority") { ... on ProjectV2ItemFieldSingleSelectValue { name } ... on ProjectV2ItemFieldTextValue { text } } } } } }
}`;
// A value of another type, or none, answers as an empty object or null. Shared with the issue lists, so both read Priority alike.
export const optionValue = z.object({ name: z.string().optional(), text: z.string().optional() }).nullable().optional().catch(null);
const projectAnswer = z.object({ data: z.object({
  repositoryOwner: z.object({ projectV2: z.object({ id: z.string().min(1),
    field: z.object({ options: z.array(z.object({ name: z.string().min(1) })).optional() }).nullable().optional(),
  }).nullable().optional() }).nullable(),
  repository: z.object({ issue: z.object({ projectItems: z.object({ nodes: z.array(z.object({
    project: z.object({ id: z.string() }), status: optionValue, priority: optionValue }).nullable()) }) }).nullable() }).nullable(),
}) });

const issueMissing = "GitHub has no issue with this number in the selected remote's repository, or it is hidden from this login.";

async function graphql(ctx: DetailsContext, token: string, query: string, variables: Record<string, unknown>, project: boolean): Promise<unknown> {
  const response = await send("github", ctx.runtime, `${api}/graphql`, {
    method: "POST", headers: { ...githubHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  }, ctx.signal);
  const body = await json("github", response, undefined, {
    forbidden: project ? "The GitHub login cannot read this project; check its access." : "The GitHub login cannot read this issue; check its access to the repository.",
    notFound: project ? "GitHub has no such project, or it is hidden from this login." : issueMissing,
  });
  const errors = graphqlErrors.safeParse(body);
  if (errors.success) {
    const types = errors.data.errors.map(error => error.type);
    // The issue was read first, so a missing node in the project query is the project.
    if (types.includes("NOT_FOUND")) {
      throw new IssueReadFailure("not-found", project ? "GitHub has no project at [github].project, or it is hidden from this login." : issueMissing);
    }
    if (types.includes("INSUFFICIENT_SCOPES")) {
      throw new IssueReadFailure("forbidden", project
        ? "The GitHub login cannot read Projects. Run gh auth refresh -s read:project, or use a token with project read access."
        : "The GitHub login cannot read this issue; check the token's scopes.");
    }
    if (types.includes("FORBIDDEN")) throw new IssueReadFailure("forbidden", project ? "The GitHub login cannot read this project; check its access." : "The GitHub login cannot read this issue; check its access to the repository.");
    if (types.includes("RATE_LIMITED")) throw new IssueReadFailure("failed", "GitHub is rate limiting requests; try again later.");
    throw new IssueReadFailure("failed", "GitHub could not answer the issue query; try again later.");
  }
  return body;
}

/** Status options of a Projects board have no category: the first is open, the last closed, any between in progress. */
function boardStatuses(options: readonly { name: string }[]): IssueStatus[] {
  return uniqueStatuses(options.map((option, index) => ({ name: option.name,
    category: index === 0 ? "open" : index === options.length - 1 ? "closed" : "in-progress" })));
}

export const optionName = (value: z.infer<typeof optionValue>) => {
  const name = value?.name ?? value?.text;
  return name === undefined || name.trim().length === 0 ? null : name;
};

/**
 * Reads the issue and its latest comments from the selected remote's
 * repository, then, with `[github].project`, the board's Status options and the
 * issue's Status and Priority on it. Without a project the statuses are Open
 * and Closed, and there is no priority.
 */
export async function readGithubDetails(ctx: DetailsContext): Promise<IssueDetails> {
  // The repository is local Git state, read before the login so a bad remote never reads one.
  const repo = await ctx.githubRepository();
  const token = await githubLogin(ctx.runtime, ctx.signal);
  const variables = { owner: repo.owner, name: repo.name, number: Number(ctx.key) };
  const read = issueAnswer.safeParse(await graphql(ctx, token, issueQuery, variables, false));
  if (!read.success) throw unusable("github");
  const issue = read.data.data.repository?.issue;
  if (!issue) throw new IssueReadFailure("not-found", issueMissing);
  const open = issue.state === "OPEN";
  const comments: IssueComment[] = issue.comments.nodes.flatMap(comment => comment === null ? [] : [{
    id: comment.id, createdAt: isoTime(comment.createdAt), body: comment.body,
    author: comment.author === null ? null : { id: comment.author.login, name: comment.author.name?.trim() || comment.author.login },
  }]);

  let allowedStatuses: IssueStatus[] = [{ name: "Open", category: "open" }, { name: "Closed", category: "closed" }];
  let projectStatus: string | null = null;
  let priority: IssueDetails["priority"] = null;
  const setting = ctx.settings.github.project;
  if (setting !== undefined) {
    const [projectOwner, number] = setting.split("/") as [string, string];
    const parsed = projectAnswer.safeParse(await graphql(ctx, token, projectQuery, { ...variables, projectOwner, project: Number(number) }, true));
    if (!parsed.success) throw unusable("github");
    const board = parsed.data.data.repositoryOwner?.projectV2;
    if (!board) throw new IssueReadFailure("not-found", "GitHub has no project at [github].project, or it is hidden from this login.");
    // A field of another type named Status answers as an empty object.
    if (board.field?.options === undefined) throw new NotConfigured("The GitHub project at [github].project has no single select field named Status.");
    allowedStatuses = boardStatuses(board.field.options);
    const item = parsed.data.data.repository?.issue?.projectItems.nodes.find(node => node?.project.id === board.id);
    projectStatus = optionName(item?.status);
    const level = optionName(item?.priority);
    priority = level === null ? null : { name: level };
  }

  return { tracker: "github", key: ctx.key, url: issue.url, title: issue.title,
    status: open ? { name: "Open", category: "open" } : { name: "Closed", category: "closed" },
    assignee: issue.assignees.nodes.find(node => node !== null)?.login ?? null,
    description: issue.body?.trim() ? issue.body : null, projectStatus, priority, milestone: null, allowedStatuses,
    comments, moreComments: issue.comments.totalCount > issue.comments.nodes.length };
}
