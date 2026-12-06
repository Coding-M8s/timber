import { z } from "zod";
import { githubHeaders, githubLogin, IssueReadFailure, json, send, unusable } from "../app-issue/trackers";
import type { IssueSummary, MissingWording } from "../app-issue/trackers";
import { optionName, optionValue } from "../app-issue-details/github";
import { jsonDisplay } from "../display";
import type { GithubRepository } from "../github/repository";
import { batches, keyPrefix, maxSprintIssues, milestoneOrder, mine, NotConfigured, peopleOrder, priorityNamed, searchWords } from "./lists";
import type { Blocker, BlockerLinks, IssueList, IssueMilestone, IssuePriority, IssueQuery, LinkedPullRequest, ListContext, ListedSummary, Milestone, Person,
  PriorityLinks, PullRequestLinks } from "./lists";

const api = "https://api.github.com";
const maxPages = 5;
const maxProjectPages = 20;

const restIssue = z.object({
  number: z.number().int().positive(),
  html_url: z.string(),
  title: z.string(),
  state: z.enum(["open", "closed"]),
  assignee: z.object({ login: z.string() }).nullable().optional(),
  assignees: z.array(z.object({ login: z.string() })).optional(),
  pull_request: z.unknown().optional(),
  // Read apart, so an unreadable label list leaves the issue listed with null labels.
  labels: z.unknown().optional(),
  // Read apart too, so an unreadable milestone leaves the issue listed with a null one.
  milestone: z.unknown().optional(),
});
type RestIssue = z.infer<typeof restIssue>;

const issueUrl = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_.-]+\/issues\/[1-9][0-9]*$/u;

/** Assignee logins per listed issue; undefined when GitHub left the list out. */
const assigneeLogins = new WeakMap<IssueSummary, readonly string[] | undefined>();

/** An issue's milestone as GitHub sent it: none, one, or unknown when left out or unreadable. */
type MilestoneRead = { kind: "none" } | { kind: "one"; milestone: IssueMilestone } | { kind: "unknown" };

const milestoneValue = z.object({ number: z.number().int().positive(), title: z.string() });

/** Reads an issue's `milestone`, in the same shape from REST and GraphQL. */
function readMilestone(value: unknown): MilestoneRead {
  if (value === null) return { kind: "none" };
  const parsed = milestoneValue.safeParse(value);
  return parsed.success ? { kind: "one", milestone: { id: String(parsed.data.number), name: parsed.data.title } } : { kind: "unknown" };
}

const issueMilestone = (read: MilestoneRead) => read.kind === "one" ? read.milestone : null;

/**
 * Whether an issue passes `--milestone`. Numbers belong to a repository, so a number matches only an issue of
 * the selected remote's; `none` matches an issue GitHub said has no milestone. An unreadable one matches neither.
 */
function milestoneMatches(ctx: ListContext, read: MilestoneRead, url: string, own: string): boolean {
  const wanted = ctx.milestone;
  if (wanted === null) return true;
  if (wanted === "none") return read.kind === "none";
  return read.kind === "one" && read.milestone.id === wanted.id && url.toLowerCase().startsWith(own);
}

/** The selected remote's issue address prefix, lowercased. */
const ownIssues = (repo: GithubRepository) => `https://github.com/${repo.owner}/${repo.name}/issues/`.toLowerCase();

/** Label names from a REST issue; GitHub sends objects, and strings in some older answers. Null when unreadable. */
function restLabels(value: unknown): string[] | null {
  const parsed = z.array(z.union([z.string(), z.object({ name: z.string() })])).safeParse(value);
  return parsed.success ? parsed.data.map(label => typeof label === "string" ? label : label.name) : null;
}

/** Label names from a GraphQL connection; null when unreadable or cut short. */
function graphqlLabels(value: unknown): string[] | null {
  const parsed = z.object({ totalCount: z.number().optional(), nodes: z.array(z.object({ name: z.string() })) }).safeParse(value);
  if (!parsed.success || (parsed.data.totalCount ?? 0) > parsed.data.nodes.length) return null;
  return parsed.data.nodes.map(label => label.name);
}

/** A project item's Priority value, single select or text, as `--details` reads it; null when none, blank or unreadable. */
const priorityValue = (value: z.infer<typeof optionValue>): IssuePriority | null => priorityNamed(optionName(value));

/** Item fields read on `[github].project`; absent for an issues listing, whose priority the link query reads. */
interface ItemFields { projectStatus: string | null; priority: IssuePriority | null }

function summary(number: number, url: string, title: string, open: boolean, assignee: string | null,
  assignees: readonly string[] | undefined, labels: string[] | null, milestone: IssueMilestone | null, item?: ItemFields): ListedSummary {
  if (!issueUrl.test(url)) throw unusable("github");
  const result: ListedSummary = { tracker: "github", key: String(number), url, title, assignee,
    status: open ? { name: "Open", category: "open" } : { name: "Closed", category: "closed" }, labels, milestone,
    projectStatus: item?.projectStatus ?? null, ...(item === undefined ? {} : { priority: item.priority }) };
  assigneeLogins.set(result, assignees);
  return result;
}

const fromRest = (issue: RestIssue) => summary(issue.number, issue.html_url, issue.title, issue.state === "open", issue.assignee?.login ?? null,
  issue.assignees?.map(user => user.login), restLabels(issue.labels), issueMilestone(readMilestone(issue.milestone)));

const accountWording: MissingWording = {
  forbidden: "The GitHub login cannot read its own account; check the token's access.",
  notFound: "GitHub could not find the signed-in account; check the login.",
};

async function login(ctx: ListContext, token: string): Promise<string> {
  const user = z.object({ login: z.string().min(1) }).safeParse((await get(ctx, token, `${api}/user`, accountWording)).body);
  if (!user.success) throw unusable("github");
  return user.data.login;
}

const repositoryWording: MissingWording = {
  forbidden: "The GitHub login cannot read issues in this repository; check its access.",
  notFound: "GitHub has no repository at the selected remote, or it is hidden from this login.",
};

const repoPath = (repo: GithubRepository) => `${api}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;

async function get(ctx: ListContext, token: string, url: string, wording = repositoryWording): Promise<{ body: unknown; next: string | null }> {
  const response = await send("github", ctx.runtime, url, { method: "GET", headers: githubHeaders(token) }, ctx.signal);
  // GitHub refuses an issues listing for a milestone number the repository does not have; its text is never shown.
  if (response.status === 422 && typeof ctx.milestone === "object" && ctx.milestone !== null && new URL(url).searchParams.has("milestone")) {
    void response.body?.cancel().catch(() => {});
    throw new IssueReadFailure("not-found", "GitHub has no milestone with the --milestone number in this repository; list them with milestones.");
  }
  const body = await json("github", response, undefined, wording);
  const next = /<([^>]+)>;\s*rel="next"/u.exec(response.headers.get("link") ?? "")?.[1] ?? null;
  // Follow only GitHub's own API; a next link elsewhere would send the login to another host.
  return { body, next: next !== null && next.startsWith(`${api}/`) ? next : null };
}

/** Pages through an issues listing, dropping pull requests, until `limit` issues are known to exist. */
async function listIssues(ctx: ListContext, token: string, first: string, limit: number, pages = maxPages): Promise<IssueList> {
  const issues: ListedSummary[] = [];
  let url: string | null = first;
  for (let page = 0; url !== null && page < pages && issues.length <= limit; page++) {
    const result = await get(ctx, token, url);
    const parsed = z.array(restIssue).safeParse(result.body);
    if (!parsed.success) throw unusable("github");
    issues.push(...parsed.data.filter(issue => issue.pull_request === undefined).map(fromRest));
    url = result.next;
  }
  return { sprint: null, issues: issues.slice(0, limit), truncated: issues.length > limit || url !== null };
}

/** The issues API's own `milestone` filter: a number, or `none`. */
function milestoneParameter(ctx: ListContext): Record<string, string> {
  return ctx.milestone === null ? {} : { milestone: ctx.milestone === "none" ? "none" : ctx.milestone.id };
}

async function assigned(ctx: ListContext, token: string, repo: GithubRepository): Promise<IssueList> {
  const url = new URL(`${repoPath(repo)}/issues`);
  for (const [key, value] of Object.entries({ state: "open", assignee: await login(ctx, token), ...milestoneParameter(ctx), sort: "updated",
    direction: "desc", per_page: "100" })) {
    url.searchParams.set(key, value);
  }
  return listIssues(ctx, token, url.href, ctx.limit);
}

async function open(ctx: ListContext, token: string, repo: GithubRepository): Promise<IssueList> {
  const url = new URL(`${repoPath(repo)}/issues`);
  // GitHub matches the label without case and reads a comma as a list of labels, which the input check refuses.
  const label = ctx.label === null ? {} : { labels: ctx.label };
  for (const [key, value] of Object.entries({ state: "open", ...label, ...milestoneParameter(ctx), sort: "created", direction: "desc", per_page: "100" })) {
    url.searchParams.set(key, value);
  }
  return listIssues(ctx, token, url.href, ctx.limit);
}

/** Open issues read for a search; the most recently updated come first. */
const searchPages = 3;

/**
 * Matches the exact issue number in any state, then open issues whose number
 * starts with the typed digits or whose title contains every typed word, in
 * any case and as part of a word. Matching is local, so typing never meets the
 * Search API's rate limit and typed text is never read as query syntax.
 */
async function search(ctx: ListContext, token: string, repo: GithubRepository): Promise<IssueList> {
  const words = searchWords(ctx.text).map(word => word.toLowerCase());
  if (words.length === 0) return { sprint: null, issues: [], truncated: false };
  const prefix = keyPrefix(ctx.text);
  const number = prefix !== null && /^[0-9]+$/u.test(prefix) ? prefix : null;
  const exact = async (): Promise<ListedSummary[]> => {
    if (number === null) return [];
    const response = await send("github", ctx.runtime, `${repoPath(repo)}/issues/${number}`,
      { method: "GET", headers: githubHeaders(token) }, ctx.signal);
    if (response.status === 404 || response.status === 410) { void response.body?.cancel().catch(() => {}); return []; }
    const parsed = restIssue.safeParse(await json("github", response, undefined, repositoryWording));
    if (!parsed.success) throw unusable("github");
    return parsed.data.pull_request === undefined ? [fromRest(parsed.data)] : [];
  };
  const listed = async (): Promise<{ issues: ListedSummary[]; more: boolean }> => {
    const issues: ListedSummary[] = [];
    let url: string | null = `${repoPath(repo)}/issues?state=open&sort=updated&direction=desc&per_page=100`;
    for (let page = 0; url !== null && page < searchPages; page++) {
      const result = await get(ctx, token, url);
      const parsed = z.array(restIssue).safeParse(result.body);
      if (!parsed.success) throw unusable("github");
      issues.push(...parsed.data.filter(issue => issue.pull_request === undefined).map(fromRest));
      url = result.next;
    }
    return { issues, more: url !== null };
  };
  const [first, open] = await Promise.all([exact(), listed()]);
  const byNumber = number === null ? [] : open.issues.filter(issue => issue.key.startsWith(number))
    .sort((a, b) => a.key.length - b.key.length || Number(a.key) - Number(b.key));
  const byTitle = open.issues.filter(issue => words.every(word => issue.title.toLowerCase().includes(word)));
  const seen = new Set<string>();
  const issues = [...first, ...byNumber, ...byTitle].filter(issue => !seen.has(issue.key) && !!seen.add(issue.key));
  return { sprint: null, issues: issues.slice(0, ctx.limit), truncated: issues.length > ctx.limit || open.more };
}

async function milestoneSprint(ctx: ListContext, token: string, repo: GithubRepository, title: string): Promise<IssueList> {
  let url: string | null = `${repoPath(repo)}/milestones?state=open&per_page=100`;
  let number: number | undefined;
  for (let page = 0; url !== null && number === undefined && page < maxPages; page++) {
    const result = await get(ctx, token, url);
    const parsed = z.array(z.object({ number: z.number().int().positive(), title: z.string() })).safeParse(result.body);
    if (!parsed.success) throw unusable("github");
    number = parsed.data.find(milestone => milestone.title === title)?.number;
    url = result.next;
  }
  if (number === undefined) {
    throw new IssueReadFailure("not-found", `GitHub has no open milestone named ${jsonDisplay(title)} in this repository; check [github].milestone.`);
  }
  const sprint = { name: title, source: "github-milestone" } as const;
  // The sprint is one milestone, so any other --milestone, or none, leaves no issue in it.
  if (ctx.milestone !== null && (ctx.milestone === "none" || ctx.milestone.id !== String(number))) return { sprint, issues: [], truncated: false };
  const listing = new URL(`${repoPath(repo)}/issues`);
  // Read only once the milestone is known, so a missing milestone answers as for the whole sprint.
  const assignee = ctx.assignedOnly ? { assignee: await login(ctx, token) } : {};
  for (const [key, value] of Object.entries({ milestone: String(number), state: "open", ...assignee, per_page: "100" })) {
    listing.searchParams.set(key, value);
  }
  const list = await listIssues(ctx, token, listing.href,
    maxSprintIssues, Math.ceil(maxSprintIssues / 100) + 1);
  return { ...list, sprint };
}

const graphqlErrors = z.object({ errors: z.array(z.object({ type: z.string().optional() })).min(1) });

async function graphql(ctx: ListContext, token: string, query: string, variables: Record<string, unknown>): Promise<unknown> {
  const response = await send("github", ctx.runtime, `${api}/graphql`, {
    method: "POST", headers: { ...githubHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  }, ctx.signal);
  const body = await json("github", response, undefined, {
    forbidden: "The GitHub login cannot read this project; check its access.",
    notFound: "GitHub has no such project, or it is hidden from this login.",
  });
  const errors = graphqlErrors.safeParse(body);
  if (errors.success) {
    const types = errors.data.errors.map(error => error.type);
    if (types.includes("NOT_FOUND")) throw new IssueReadFailure("not-found", "GitHub has no project at [github].project, or it is hidden from this login.");
    if (types.includes("INSUFFICIENT_SCOPES")) {
      throw new IssueReadFailure("forbidden", "The GitHub login cannot read Projects. Run gh auth refresh -s read:project, or use a token with project read access.");
    }
    if (types.includes("FORBIDDEN")) throw new IssueReadFailure("forbidden", "The GitHub login cannot read this project; check its access.");
    if (types.includes("RATE_LIMITED")) throw new IssueReadFailure("failed", "GitHub is rate limiting requests; try again later.");
    throw new IssueReadFailure("failed", "GitHub could not answer the project query; try again later.");
  }
  return body;
}

const fieldsQuery = `query TimberProjectIterations($owner: String!, $number: Int!) {
  repositoryOwner(login: $owner) { ... on ProjectV2Owner { projectV2(number: $number) {
    fields(first: 50) { nodes { ... on ProjectV2IterationField { name configuration { iterations { id title startDate duration } } } } }
  } } }
}`;

const itemsQuery = `query TimberProjectItems($owner: String!, $number: Int!, $field: String!, $after: String) {
  repositoryOwner(login: $owner) { ... on ProjectV2Owner { projectV2(number: $number) {
    items(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        fieldValueByName(name: $field) { ... on ProjectV2ItemFieldIterationValue { iterationId } }
        status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
        priority: fieldValueByName(name: "Priority") { ... on ProjectV2ItemFieldSingleSelectValue { name } ... on ProjectV2ItemFieldTextValue { text } }
        content { ... on Issue { number url title state assignees(first: 10) { totalCount nodes { login } } labels(first: 20) { totalCount nodes { name } } milestone { number title } } }
      }
    }
  } } }
}`;

const project = <T extends z.ZodType>(inner: T) => z.object({ data: z.object({
  repositoryOwner: z.object({ projectV2: inner.nullable().optional() }).nullable(),
}) });

const iterationField = z.object({ name: z.string(), configuration: z.object({ iterations: z.array(z.object({
  id: z.string(), title: z.string(), startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u), duration: z.number().int().nonnegative(),
})) }) });

/** A project item's Status option name; null when it has none or GitHub sent no name. */
const statusValue = z.object({ name: z.string().optional() }).nullable().optional().catch(null);
const statusName = (value: z.infer<typeof statusValue>) => value?.name ?? null;

const itemsPage = z.object({ items: z.object({
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
  nodes: z.array(z.object({
    fieldValueByName: z.object({ iterationId: z.string().optional() }).nullable().optional(),
    status: statusValue,
    priority: optionValue,
    content: z.object({ number: z.number().optional(), url: z.string().optional(), title: z.string().optional(),
      state: z.string().optional(), assignees: z.object({ totalCount: z.number().optional(), nodes: z.array(z.object({ login: z.string() })) }).optional(),
      labels: z.unknown().optional(), milestone: z.unknown().optional() }).nullable().optional(),
  }).nullable()),
}) });

/** The iteration whose dates include today in local time: start date inclusive, start plus duration exclusive. */
export function currentIteration<T extends { startDate: string; duration: number }>(iterations: readonly T[], now: Date): T | undefined {
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return iterations.find(iteration => {
    const start = Date.parse(`${iteration.startDate}T00:00:00Z`);
    return start <= today && today < start + iteration.duration * 86_400_000;
  });
}

async function iterationSprint(ctx: ListContext, token: string, setting: string): Promise<IssueList | null> {
  const [owner, numberText] = setting.split("/") as [string, string];
  const variables = { owner, number: Number(numberText) };
  const fields = project(z.object({ fields: z.object({ nodes: z.array(z.unknown()) }) }))
    .safeParse(await graphql(ctx, token, fieldsQuery, variables));
  if (!fields.success) throw unusable("github");
  const board = fields.data.data.repositoryOwner?.projectV2;
  if (!board) throw new IssueReadFailure("not-found", "GitHub has no project at [github].project, or it is hidden from this login.");
  const field = board.fields.nodes.map(node => iterationField.safeParse(node)).find(result => result.success)?.data;
  if (!field) throw new NotConfigured("The GitHub project at [github].project has no iteration field.");
  const iteration = currentIteration(field.configuration.iterations, ctx.now());
  if (!iteration) return null;
  // Read only once a current iteration is known, so none and not-configured answer as for the whole sprint.
  const me = ctx.assignedOnly ? (await login(ctx, token)).toLowerCase() : null;
  // A milestone number names one in the selected remote's repository; `none` needs no repository.
  const own = typeof ctx.milestone === "object" && ctx.milestone !== null ? ownIssues(await ctx.githubRepository()) : "";

  const issues: ListedSummary[] = [];
  let after: string | null = null;
  let more = true;
  for (let page = 0; more && page < maxProjectPages && issues.length <= maxSprintIssues; page++) {
    const parsed = project(itemsPage).safeParse(await graphql(ctx, token, itemsQuery, { ...variables, field: field.name, after }));
    if (!parsed.success || !parsed.data.data.repositoryOwner?.projectV2) throw unusable("github");
    const { items } = parsed.data.data.repositoryOwner.projectV2;
    for (const node of items.nodes) {
      const content = node?.content;
      // Pull requests and draft items have no issue number; they are not issues.
      if (node?.fieldValueByName?.iterationId !== iteration.id || content?.number === undefined) continue;
      if (content.url === undefined || content.title === undefined || content.state === undefined) throw unusable("github");
      const assignees = content.assignees;
      // GitHub allows at most 10 assignees and the query reads 10, so the list is never cut short in practice.
      if (me !== null && !assignees?.nodes.some(user => user.login.toLowerCase() === me)) continue;
      const milestone = readMilestone(content.milestone);
      if (!milestoneMatches(ctx, milestone, content.url, own)) continue;
      // A list cut short could leave the login out, so it counts as unknown.
      const complete = assignees !== undefined && (assignees.totalCount === undefined || assignees.totalCount <= assignees.nodes.length);
      issues.push(summary(content.number, content.url, content.title, content.state === "OPEN", assignees?.nodes[0]?.login ?? null,
        complete ? assignees.nodes.map(user => user.login) : undefined, graphqlLabels(content.labels), issueMilestone(milestone),
        { projectStatus: statusName(node.status), priority: priorityValue(node.priority) }));
    }
    more = items.pageInfo.hasNextPage;
    after = items.pageInfo.endCursor;
  }
  return { sprint: { name: iteration.title, source: "github-iteration" },
    issues: issues.slice(0, maxSprintIssues), truncated: issues.length > maxSprintIssues || more };
}

// The Status field is read with every page, so a project without one is known from the first answer.
const statusItemsQuery = `query TimberProjectStatus($owner: String!, $number: Int!, $after: String) {
  repositoryOwner(login: $owner) { ... on ProjectV2Owner { projectV2(number: $number) {
    field(name: "Status") { ... on ProjectV2SingleSelectField { name options { name } } }
    items(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
        priority: fieldValueByName(name: "Priority") { ... on ProjectV2ItemFieldSingleSelectValue { name } ... on ProjectV2ItemFieldTextValue { text } }
        content { ... on Issue { number url title state assignees(first: 10) { totalCount nodes { login } } labels(first: 100) { totalCount nodes { name } } milestone { number title } } }
      }
    }
  } } }
}`;

const statusItemsPage = itemsPage.extend({
  field: z.object({ name: z.string().optional(), options: z.array(z.object({ name: z.string() })).optional() }).nullable().optional(),
});

/**
 * Open issues of the selected remote's repository whose item on `[github].project`
 * has the Status option `ctx.status`, compared without case, and with `--label`
 * also that label. Timber reads up to 2000 items and filters them itself rather
 * than pass the name into the items search syntax; the newest (highest number) come first.
 */
async function statusList(ctx: ListContext, token: string, setting: string, repo: GithubRepository): Promise<IssueList> {
  const [owner, numberText] = setting.split("/") as [string, string];
  const variables = { owner, number: Number(numberText) };
  const wanted = ctx.status!.toLowerCase();
  const label = ctx.label?.toLowerCase() ?? null;
  const own = ownIssues(repo);
  const issues: ListedSummary[] = [];
  let after: string | null = null;
  let more = true;
  for (let page = 0; more && page < maxProjectPages; page++) {
    const parsed = project(statusItemsPage).safeParse(await graphql(ctx, token, statusItemsQuery, { ...variables, after }));
    if (!parsed.success) throw unusable("github");
    const board = parsed.data.data.repositoryOwner?.projectV2;
    if (!board) throw new IssueReadFailure("not-found", "GitHub has no project at [github].project, or it is hidden from this login.");
    if (page === 0) {
      // A field of another type named Status answers as an empty object.
      if (board.field?.options === undefined) throw new NotConfigured("The GitHub project at [github].project has no single select field named Status.");
      if (!board.field.options.some(option => option.name.toLowerCase() === wanted)) {
        throw new IssueReadFailure("not-found", "The Status field of the GitHub project at [github].project has no option with the --status name; check its spelling.");
      }
    }
    for (const node of board.items.nodes) {
      const content = node?.content;
      // Pull requests and draft items have no issue number; they are not issues.
      if (content?.number === undefined || statusName(node!.status)?.toLowerCase() !== wanted) continue;
      if (content.url === undefined || content.title === undefined || content.state === undefined) throw unusable("github");
      // `open` lists the selected remote's repository; a project can hold issues from others.
      if (content.state !== "OPEN" || !content.url.toLowerCase().startsWith(own)) continue;
      const labels = graphqlLabels(content.labels);
      // An issue whose labels could not all be read cannot be shown to carry the label.
      if (label !== null && !labels?.some(name => name.toLowerCase() === label)) continue;
      const milestone = readMilestone(content.milestone);
      if (!milestoneMatches(ctx, milestone, content.url, own)) continue;
      const assignees = content.assignees;
      const complete = assignees !== undefined && (assignees.totalCount === undefined || assignees.totalCount <= assignees.nodes.length);
      issues.push(summary(content.number, content.url, content.title, true, assignees?.nodes[0]?.login ?? null,
        complete ? assignees.nodes.map(user => user.login) : undefined, labels, issueMilestone(milestone),
        { projectStatus: statusName(node!.status), priority: priorityValue(node!.priority) }));
    }
    more = board.items.pageInfo.hasNextPage;
    after = board.items.pageInfo.endCursor;
  }
  issues.sort((a, b) => Number(b.key) - Number(a.key));
  return { sprint: null, issues: issues.slice(0, ctx.limit), truncated: more || issues.length > ctx.limit };
}

/** A github.com pull request address. */
export const pullUrl = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/u;
const pullRequestsPerIssue = 20;
const linkedPullRequest = z.object({
  number: z.number().int().positive(),
  url: z.string().regex(pullUrl),
  state: z.string(),
  isDraft: z.boolean(),
  isCrossRepository: z.boolean(),
  headRefName: z.string().min(1),
});
const closingReferences = z.object({ closedByPullRequestsReferences: z.object({
  totalCount: z.number().int().nonnegative(), nodes: z.array(linkedPullRequest) }) });

/** Open pull requests linked to one issue; null when the answer is missing, unreadable or cut short. */
function openPullRequests(node: unknown): LinkedPullRequest[] | null {
  const parsed = closingReferences.safeParse(node);
  if (!parsed.success) return null;
  const { totalCount, nodes } = parsed.data.closedByPullRequestsReferences;
  if (totalCount > nodes.length) return null;
  // includeClosedPrs: false still returns merged pull requests.
  return nodes.filter(pull => pull.state === "OPEN").map(pull => ({ number: pull.number, url: pull.url,
    branch: pull.headRefName, fromFork: pull.isCrossRepository, draft: pull.isDraft }));
}

/** GitHub allows at most 50 blocked-by issues per issue, so one page holds them all. */
const blockersPerIssue = 50;
const blockedByReferences = z.object({ blockedBy: z.object({ totalCount: z.number().int().nonnegative(),
  nodes: z.array(z.object({ number: z.number().int().positive(), title: z.string(), url: z.string().regex(issueUrl), state: z.string() })) }) });

/** Open issues blocking one issue, from any repository; null when the answer is missing, unreadable or cut short. */
function openBlockers(node: unknown): Blocker[] | null {
  const parsed = blockedByReferences.safeParse(node);
  if (!parsed.success) return null;
  const { totalCount, nodes } = parsed.data.blockedBy;
  if (totalCount > nodes.length) return null;
  return nodes.filter(issue => issue.state === "OPEN").map(issue => ({ key: String(issue.number), title: issue.title, url: issue.url }));
}

/** Project items read per issue for its priority; an issue on more projects than this may miss its priority. */
const projectItemsPerIssue = 50;
const projectItemsPart = ` projectItems(first: ${projectItemsPerIssue}) { nodes { project { number owner { ... on Organization { login } ... on User { login } } } priority: fieldValueByName(name: "Priority") { ... on ProjectV2ItemFieldSingleSelectValue { name } ... on ProjectV2ItemFieldTextValue { text } } } }`;
const projectItems = z.object({ projectItems: z.object({ nodes: z.array(z.object({
  project: z.object({ number: z.number(), owner: z.object({ login: z.string().optional() }) }), priority: optionValue }).nullable()) }) });

/** `[github].project` as the link query matches an item's project: by owner login without case and number. */
interface ProjectRef { owner: string; number: number }

/** The Priority value of the issue's item on `project`; null when it is not on it, has none, or the answer is unreadable. */
function projectPriority(node: unknown, project: ProjectRef): IssuePriority | null {
  const parsed = projectItems.safeParse(node);
  if (!parsed.success) return null;
  const item = parsed.data.projectItems.nodes.find(entry => entry !== null && entry.project.number === project.number
    && entry.project.owner.login?.toLowerCase() === project.owner);
  return item ? priorityValue(item.priority) : null;
}

/**
 * Reads the pull requests GitHub links to each issue: those that close it or
 * were linked in its Development section, and in the same query the issues
 * that block it and, with `[github].project`, the Priority of each issue whose
 * list did not read one. One GraphQL query per batch of issues, grouped by
 * repository; an issue GitHub does not answer for is null in every map. A login
 * that cannot read Projects reads the batch again without priorities.
 */
async function githubPullRequests(ctx: ListContext, token: string, issues: readonly IssueSummary[], links: PullRequestLinks,
  blockers: BlockerLinks, priorities: PriorityLinks, project: ProjectRef | null): Promise<void> {
  const unique = [...new Map(issues.map(issue => [issue.url, issue])).values()];
  const wantsPriority = (issue: IssueSummary) => project !== null && (issue as ListedSummary).priority === undefined;
  await Promise.all(batches(unique).map(async batch => {
    const repositories = new Map<string, { owner: string; name: string; issues: IssueSummary[] }>();
    for (const issue of batch) {
      const [, owner, name] = new URL(issue.url).pathname.split("/") as [string, string, string];
      const key = `${owner}/${name}`.toLowerCase();
      const repository = repositories.get(key) ?? { owner, name, issues: [] };
      repository.issues.push(issue);
      repositories.set(key, repository);
    }
    const grouped = [...repositories.values()];
    const read = async (withPriority: boolean): Promise<unknown> => {
      const variables: Record<string, string> = {};
      const parts = grouped.map((repository, index) => {
        variables[`o${index}`] = repository.owner;
        variables[`n${index}`] = repository.name;
        // Issue numbers come from validated issue URLs, so they are plain digits.
        const fields = repository.issues.map(issue => `i${issue.key}: issue(number: ${issue.key}) { closedByPullRequestsReferences(first: ${pullRequestsPerIssue}, includeClosedPrs: false) { totalCount nodes { number url state isDraft isCrossRepository headRefName } } blockedBy(first: ${blockersPerIssue}) { totalCount nodes { number title url state } }${withPriority && wantsPriority(issue) ? projectItemsPart : ""} }`);
        return `r${index}: repository(owner: $o${index}, name: $n${index}) { ${fields.join(" ")} }`;
      });
      const declarations = Object.keys(variables).map(name => `$${name}: String!`).join(", ");
      const response = await send("github", ctx.runtime, `${api}/graphql`, {
        method: "POST", headers: { ...githubHeaders(token), "Content-Type": "application/json" },
        body: JSON.stringify({ query: `query TimberIssuePullRequests(${declarations}) { ${parts.join(" ")} }`, variables }),
      }, ctx.signal);
      return json("github", response, undefined, repositoryWording);
    };
    const withPriority = batch.some(wantsPriority);
    let body = await read(withPriority);
    let priorityRead = withPriority;
    // GitHub refuses the whole query when the login lacks the read:project scope; any refusal of the
    // whole query with the project part is read again without it, so priorities never cost the links.
    const refused = graphqlErrors.safeParse(body).success && z.object({ data: z.object({}) }).safeParse(body).success === false;
    if (withPriority && refused) {
      body = await read(false);
      priorityRead = false;
    }
    // GitHub answers what it can; a missing repository or issue is null beside an error.
    const parsed = z.object({ data: z.record(z.string(), z.record(z.string(), z.unknown()).nullable()) }).safeParse(body);
    if (!parsed.success) throw unusable("github");
    grouped.forEach((repository, index) => {
      const answered = parsed.data.data[`r${index}`];
      for (const issue of repository.issues) {
        const node = answered?.[`i${issue.key}`];
        links.set(issue.url, node === undefined ? null : openPullRequests(node));
        blockers.set(issue.url, node === undefined ? null : openBlockers(node));
        if (priorityRead && wantsPriority(issue)) priorities.set(issue.url, node === undefined ? null : projectPriority(node, project!));
      }
    });
  }));
}

/** One read-only GitHub list. Returns null when a sprint is configured but none is current. */
const assigneeWording: MissingWording = {
  forbidden: "The GitHub login cannot list this repository's assignees; check its access.",
  notFound: repositoryWording.notFound,
};

/**
 * The repository's assignees from `GET /repos/<owner>/<repo>/assignees`, page by page up to
 * `maxPages` of 100. GitHub gives logins only, so each name is the login.
 */
async function people(ctx: ListContext, token: string, repo: GithubRepository): Promise<IssueList> {
  const found = new Map<string, Person>();
  let url: string | null = `${repoPath(repo)}/assignees?per_page=100`;
  for (let page = 0; url !== null && page < maxPages; page++) {
    const result = await get(ctx, token, url, assigneeWording);
    const parsed = z.array(z.object({ login: z.string().min(1) })).safeParse(result.body);
    if (!parsed.success) throw unusable("github");
    for (const { login: id } of parsed.data) found.set(id.toLowerCase(), { id, name: id, me: null });
    url = result.next;
  }
  // The account is read after the list, so a login that cannot read it still lists everyone.
  const account = found.size === 0 ? null : await login(ctx, token).catch(error => { if (ctx.signal.aborted) throw error; return null; });
  const marked = [...found.values()].map(person => ({ ...person, me: account === null ? null : person.id.toLowerCase() === account.toLowerCase() }));
  return { sprint: null, issues: [], truncated: url !== null, people: peopleOrder(marked) };
}

const milestoneWording: MissingWording = {
  forbidden: "The GitHub login cannot list this repository's milestones; check its access.",
  notFound: repositoryWording.notFound,
};

const listedMilestone = z.object({ number: z.number().int().positive(), title: z.string(),
  due_on: z.string().regex(/^\d{4}-\d{2}-\d{2}T/u).nullable().optional(), open_issues: z.number().int().nonnegative() });

/**
 * The selected remote's open milestones from `GET /repos/<owner>/<repo>/milestones`, page by page up to
 * `maxPages` of 100. The due date is the UTC date of `due_on`; the open count is GitHub's own, which
 * counts open pull requests in the milestone too.
 */
async function milestones(ctx: ListContext, token: string, repo: GithubRepository): Promise<IssueList> {
  const found = new Map<string, Milestone>();
  let url: string | null = `${repoPath(repo)}/milestones?state=open&per_page=100`;
  for (let page = 0; url !== null && page < maxPages; page++) {
    const result = await get(ctx, token, url, milestoneWording);
    const parsed = z.array(listedMilestone).safeParse(result.body);
    if (!parsed.success) throw unusable("github");
    for (const one of parsed.data) {
      found.set(String(one.number), { id: String(one.number), name: one.title, dueOn: one.due_on?.slice(0, 10) ?? null, openIssues: one.open_issues });
    }
    url = result.next;
  }
  return { sprint: null, issues: [], truncated: url !== null, milestones: milestoneOrder(found.values()) };
}

export async function listGithub(query: IssueQuery, ctx: ListContext): Promise<IssueList | null> {
  const { project: projectSetting, milestone } = ctx.settings.github;
  if (query === "sprint" && projectSetting === undefined && milestone === undefined) {
    throw new NotConfigured("No GitHub sprint is configured. Set [github].project to a Projects board with an iteration field, or [github].milestone.");
  }
  if (query === "open" && ctx.status !== null && projectSetting === undefined) {
    throw new NotConfigured("--status on GitHub reads the Status field of a Projects board. Set [github].project to one.");
  }
  // The repository is local Git state, read before the login so a bad remote never reads one. A project
  // sprint needs it only to match a milestone number, which belongs to the selected remote's repository.
  const byNumber = typeof ctx.milestone === "object" && ctx.milestone !== null;
  const repo = query === "sprint" && projectSetting !== undefined && !byNumber ? null : await ctx.githubRepository();
  const token = await githubLogin(ctx.runtime, ctx.signal);
  if (query === "people") return people(ctx, token, repo!);
  if (query === "milestones") return milestones(ctx, token, repo!);
  const read = (): Promise<IssueList | null> => {
    if (query === "sprint") {
      return projectSetting !== undefined ? iterationSprint(ctx, token, projectSetting) : milestoneSprint(ctx, token, repo!, milestone!);
    }
    if (query === "assigned") return assigned(ctx, token, repo!);
    if (query === "open") return ctx.status !== null ? statusList(ctx, token, projectSetting!, repo!) : open(ctx, token, repo!);
    return search(ctx, token, repo!);
  };
  const list = await read();
  // The account is read only when an issue has an assignee to compare; every issue in an assigned list is the login's.
  const allMine = query === "assigned" || ctx.assignedOnly;
  const account = list === null || allMine
    || !list.issues.some(issue => (assigneeLogins.get(issue)?.length ?? 0) > 0) ? null
    : await login(ctx, token).catch(error => { if (ctx.signal.aborted) throw error; return null; });
  const [projectOwner, projectNumber] = projectSetting?.split("/") ?? [];
  const project = projectOwner === undefined ? null : { owner: projectOwner.toLowerCase(), number: Number(projectNumber) };
  return list && { ...list, pullRequests: (issues, links, blockers, priorities) => githubPullRequests(ctx, token, issues, links, blockers, priorities, project),
    assignedToMe: issue => allMine ? true
      : mine(assigneeLogins.get(issue), account, (a, b) => a.toLowerCase() === b.toLowerCase()) };
}
