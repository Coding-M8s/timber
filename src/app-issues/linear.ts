import { z } from "zod";
import { IssueReadFailure, json, linearCategories, linearLogin, send, throwLinearErrors, unusable } from "../app-issue/trackers";
import type { IssueSummary } from "../app-issue/trackers";
import { isJiraTicketKey } from "../jira/branch";
import { missingIssue } from "../linear/client";
import { pullUrl } from "./github";
import { batches, keyPrefix, maxSprintIssues, milestoneOrder, NotConfigured, peopleOrder, priorityNamed } from "./lists";
import type { Blocker, BlockerLinks, IssueList, IssueQuery, LinkedPullRequest, ListContext, ListedSummary, Milestone, Person, PullRequestLinks } from "./lists";

// Linear counts query cost by page size, so a few labels are read; an issue with more has null labels.
const issueFields = "id identifier url title state { name type } assignee { displayName isMe } labels(first: 20) { pageInfo { hasNextPage } nodes { name } } project { id name } priority priorityLabel";
const closedTypes = ["completed", "canceled", "duplicate"];

const node = z.object({
  id: z.string().min(1),
  identifier: z.string().refine(isJiraTicketKey),
  url: z.string().refine(value => { try { return new URL(value).hostname === "linear.app"; } catch { return false; } }),
  title: z.string(),
  state: z.object({ name: z.string(), type: z.string() }),
  assignee: z.object({ displayName: z.string(), isMe: z.boolean().optional() }).nullable().optional(),
  // Read apart, so an unreadable label list leaves the issue listed with null labels.
  labels: z.unknown().optional(),
  // Read apart too, so an unreadable project leaves the issue listed with a null milestone.
  project: z.unknown().optional(),
  // And the priority, so an unreadable one leaves the issue listed with a null priority.
  priority: z.unknown().optional(),
  priorityLabel: z.unknown().optional(),
});
const connection = z.object({ pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable().optional() }).optional(),
  nodes: z.array(node) });

type Node = z.infer<typeof node>;
/** Turns a listed node into a summary, remembering its Linear id for the pull request read. */
type Summarize = (issue: Node) => ListedSummary;

const labelConnection = z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }), nodes: z.array(z.object({ name: z.string() })) });

/** Label names; null when unreadable or cut short. */
function labelNames(value: unknown): string[] | null {
  const parsed = labelConnection.safeParse(value);
  return parsed.success && !parsed.data.pageInfo.hasNextPage ? parsed.data.nodes.map(label => label.name) : null;
}

const project = z.object({ id: z.string().min(1), name: z.string() });

/** The issue's project, which stands for its milestone; null when it has none or it is unreadable. */
function projectOf(value: unknown): { id: string; name: string } | null {
  const parsed = project.safeParse(value);
  return parsed.success ? { id: parsed.data.id, name: parsed.data.name } : null;
}

/** The `--milestone` filter: the project by ID, or no project; sent as a variable, never as query text. */
function projectFilter(ctx: ListContext): Record<string, unknown> {
  if (ctx.milestone === null) return {};
  return { project: ctx.milestone === "none" ? { null: true } : { id: { eq: ctx.milestone.id } } };
}

const toSummary = (issue: Node): ListedSummary => ({
  tracker: "linear", key: issue.identifier, url: issue.url, title: issue.title,
  assignee: issue.assignee?.displayName.trim() || null,
  status: { name: issue.state.name, category: linearCategories[issue.state.type] ?? "open" },
  labels: labelNames(issue.labels),
  milestone: projectOf(issue.project),
  // Linear's priority 0 is "No priority".
  priority: typeof issue.priority === "number" && issue.priority > 0 ? priorityNamed(issue.priorityLabel) : null,
});

async function graphql(ctx: ListContext, token: string, query: string, variables: Record<string, unknown>,
  allowMissing = false): Promise<unknown> {
  const response = await send("linear", ctx.runtime, "https://api.linear.app/graphql", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: token },
    body: JSON.stringify({ query, variables }),
  }, ctx.signal);
  // Linear reports a missing issue and some login problems as GraphQL errors with HTTP 400.
  const body = await json("linear", response, status => status === 400);
  if (allowMissing && missingIssue(body)) return null;
  throwLinearErrors(body, "The Linear login cannot read these issues; check its team access.");
  if (!response.ok) throw unusable("linear");
  return body;
}

const data = <T extends z.ZodType>(inner: T) => z.object({ data: inner });

function teamFilter(team: string | undefined): Record<string, unknown> {
  return team === undefined ? {} : { team: { key: { eq: team } } };
}

async function cycle(ctx: ListContext, token: string, team: string, summary: Summarize): Promise<IssueList | null> {
  const query = `query TimberLinearCycle($team: String!, $after: String, $filter: IssueFilter) {
    teams(first: 1, filter: { key: { eq: $team } }) { nodes { activeCycle { name number
      issues(first: 100, after: $after, filter: $filter) { pageInfo { hasNextPage endCursor } nodes { ${issueFields} } } } } } }`;
  const narrowed = { ...(ctx.assignedOnly ? { assignee: { isMe: { eq: true } } } : {}), ...projectFilter(ctx) };
  // Left out when empty, so the plain cycle request is the same as before the filter existed.
  const filter = Object.keys(narrowed).length === 0 ? undefined : narrowed;
  const issues: ListedSummary[] = [];
  let after: string | null = null;
  let more = true;
  let name: string | null = null;
  for (let page = 0; more && issues.length <= maxSprintIssues && page < 10; page++) {
    const parsed = data(z.object({ teams: z.object({ nodes: z.array(z.object({ activeCycle: z.object({
      name: z.string().nullable().optional(), number: z.number(), issues: connection }).nullable() })) }) }))
      .safeParse(await graphql(ctx, token, query, { team, after, filter }));
    if (!parsed.success) throw unusable("linear");
    const found = parsed.data.data.teams.nodes[0];
    if (!found) throw new IssueReadFailure("not-found", "Linear has no team with the key in [linear].team, or it is hidden from this login.");
    if (!found.activeCycle) return null;
    name = found.activeCycle.name?.trim() || `Cycle ${found.activeCycle.number}`;
    issues.push(...found.activeCycle.issues.nodes.map(summary));
    more = found.activeCycle.issues.pageInfo?.hasNextPage ?? false;
    after = found.activeCycle.issues.pageInfo?.endCursor ?? null;
  }
  return { sprint: { name, source: "linear-cycle" }, issues: issues.slice(0, maxSprintIssues), truncated: more || issues.length > maxSprintIssues };
}

async function listed(ctx: ListContext, token: string, kind: "assigned" | "open", team: string | undefined, summary: Summarize): Promise<IssueList> {
  // The label travels as a variable, so it is never read as query syntax. Linear matches it without case.
  const label = kind === "open" && ctx.label !== null ? { labels: { name: { eqIgnoreCase: ctx.label } } } : {};
  // The status travels as a variable too. The same request asks whether the team has a state of that
  // name, so a misspelled status fails instead of looking like no work.
  const status = kind === "open" ? ctx.status : null;
  const filter = { state: { type: { nin: closedTypes }, ...(status === null ? {} : { name: { eqIgnoreCase: status } }) }, ...teamFilter(team), ...label,
    ...projectFilter(ctx) };
  const query = kind === "assigned"
    ? `query TimberLinearAssigned($first: Int!, $filter: IssueFilter) { viewer { assignedIssues(first: $first, orderBy: updatedAt, filter: $filter) { pageInfo { hasNextPage } nodes { ${issueFields} } } } }`
    : status === null
      ? `query TimberLinearOpen($first: Int!, $filter: IssueFilter) { issues(first: $first, orderBy: createdAt, filter: $filter) { pageInfo { hasNextPage } nodes { ${issueFields} } } }`
      : `query TimberLinearOpenStatus($first: Int!, $filter: IssueFilter, $team: String!, $status: String!) {
      states: workflowStates(first: 1, filter: { team: { key: { eq: $team } }, name: { eqIgnoreCase: $status } }) { nodes { id } }
      issues(first: $first, orderBy: createdAt, filter: $filter) { pageInfo { hasNextPage } nodes { ${issueFields} } } }`;
  const body = await graphql(ctx, token, query, status === null ? { first: ctx.limit, filter } : { first: ctx.limit, filter, team, status });
  if (status !== null) {
    const states = data(z.object({ states: z.object({ nodes: z.array(z.unknown()) }) })).safeParse(body);
    if (!states.success) throw unusable("linear");
    if (states.data.data.states.nodes.length === 0) {
      throw new IssueReadFailure("not-found", "Linear has no workflow state with the --status name in [linear].team; check its spelling.");
    }
  }
  const parsed = kind === "assigned"
    ? data(z.object({ viewer: z.object({ assignedIssues: connection }) })).safeParse(body)
    : data(z.object({ issues: connection })).safeParse(body);
  if (!parsed.success) throw unusable("linear");
  const result = "viewer" in parsed.data.data ? parsed.data.data.viewer.assignedIssues : parsed.data.data.issues;
  return { sprint: null, issues: result.nodes.map(summary).slice(0, ctx.limit), truncated: result.pageInfo?.hasNextPage ?? false };
}

async function search(ctx: ListContext, token: string, team: string | undefined, summary: Summarize): Promise<IssueList> {
  const text = ctx.text.trim();
  if (text.length === 0) return { sprint: null, issues: [], truncated: false };
  const key = keyPrefix(text);
  const exact = async (): Promise<ListedSummary[]> => {
    if (key === null || !isJiraTicketKey(key)) return [];
    const body = await graphql(ctx, token, `query TimberLinearKey($id: String!) { issue(id: $id) { ${issueFields} } }`, { id: key }, true);
    if (body === null) return [];
    const parsed = data(z.object({ issue: node.nullable() })).safeParse(body);
    if (!parsed.success) throw unusable("linear");
    return parsed.data.data.issue ? [summary(parsed.data.data.issue)] : [];
  };
  const terms = async (): Promise<{ issues: ListedSummary[]; more: boolean }> => {
    const body = await graphql(ctx, token, `query TimberLinearSearch($term: String!, $first: Int!, $filter: IssueFilter) {
      searchIssues(term: $term, first: $first, filter: $filter) { pageInfo { hasNextPage } nodes { ${issueFields} } } }`,
    { term: text, first: ctx.limit, filter: teamFilter(team) });
    const parsed = data(z.object({ searchIssues: connection })).safeParse(body);
    if (!parsed.success) throw unusable("linear");
    return { issues: parsed.data.data.searchIssues.nodes.map(summary), more: parsed.data.data.searchIssues.pageInfo?.hasNextPage ?? false };
  };
  const [first, rest] = await Promise.all([exact(), terms()]);
  const issues = [...first, ...rest.issues.filter(issue => !first.some(found => found.key === issue.key))];
  return { sprint: null, issues: issues.slice(0, ctx.limit), truncated: rest.more || issues.length > ctx.limit };
}

const pullRequestsPerIssue = 20;
const pullMetadata = z.object({
  number: z.number().int().positive(),
  branch: z.string().min(1),
  draft: z.boolean().optional(),
  status: z.string().optional(),
  closedAt: z.string().nullable(),
  mergedAt: z.string().nullable(),
});
const attachments = data(z.object({ issues: z.object({ nodes: z.array(z.object({
  id: z.string(),
  attachments: z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }),
    nodes: z.array(z.object({ url: z.string(), metadata: z.unknown() })) }),
})) }) }));

/** Open pull requests among one issue's GitHub attachments; null when one cannot be read or some were left out. */
function openPullRequests(found: z.infer<typeof attachments>["data"]["issues"]["nodes"][number]): LinkedPullRequest[] | null {
  if (found.attachments.pageInfo.hasNextPage) return null;
  const links: LinkedPullRequest[] = [];
  for (const attachment of found.attachments.nodes) {
    // The GitHub integration also attaches issues and commits; only pull requests count.
    if (!pullUrl.test(attachment.url)) continue;
    const pull = pullMetadata.safeParse(attachment.metadata);
    if (!pull.success) return null;
    const { number, branch, draft, status, closedAt, mergedAt } = pull.data;
    if (closedAt !== null || mergedAt !== null || status === "closed" || status === "merged") continue;
    // Linear does not record the head repository, so a fork cannot be told apart.
    links.push({ number, url: attachment.url, branch, fromFork: null, draft: draft ?? null });
  }
  return links;
}

/** Sets each batch issue's links from Linear's answer, by id; an issue Linear did not return is null. */
function setById<Found extends { id: string }, T>(nodes: readonly Found[], batch: readonly (readonly [string, string])[],
  links: Map<string, T | null>, read: (found: Found) => T | null): void {
  const answered = new Map(nodes.map(found => [found.id, found]));
  for (const [id, url] of batch) {
    const found = answered.get(id);
    links.set(url, found === undefined ? null : read(found));
  }
}

/** Each listed issue's Linear id with its URL, once per id; issues Timber did not list are left out. */
function linearIds(ids: ReadonlyMap<string, string>, issues: readonly IssueSummary[]): (readonly [string, string])[] {
  return [...new Map(issues.flatMap(issue => {
    const id = ids.get(issue.url);
    return id === undefined ? [] : [[id, issue.url] as const];
  })).entries()];
}

/**
 * Reads the pull requests Linear's GitHub integration attached to each issue.
 * One query per 100 issues; an issue Linear does not return is null.
 */
async function linearPullRequests(ctx: ListContext, token: string, ids: ReadonlyMap<string, string>,
  issues: readonly IssueSummary[], links: PullRequestLinks): Promise<void> {
  const wanted = linearIds(ids, issues);
  await Promise.all(batches(wanted).map(async batch => {
    const body = await graphql(ctx, token, `query TimberLinearPullRequests($ids: [ID!], $first: Int!) {
      issues(first: $first, filter: { id: { in: $ids } }) { nodes { id
        attachments(first: ${pullRequestsPerIssue}, filter: { sourceType: { eq: "github" } }) { pageInfo { hasNextPage } nodes { url metadata } } } } }`,
    { ids: batch.map(([id]) => id), first: batch.length });
    const parsed = attachments.safeParse(body);
    if (!parsed.success) throw unusable("linear");
    setById(parsed.data.data.issues.nodes, batch, links, openPullRequests);
  }));
}

/** Relations read per issue; an issue with more has null blockers. */
const relationsPerIssue = 50;
/** Issues per blockers query. Linear counts query cost by page size, so 25 issues of 50 relations stay well under its limit. */
const blockerBatch = 25;
const relations = data(z.object({ issues: z.object({ nodes: z.array(z.object({
  id: z.string(),
  inverseRelations: z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }), nodes: z.array(z.object({
    type: z.string(), issue: z.object({ identifier: z.string(), title: z.string(), url: z.string(), state: z.object({ type: z.string() }) }) })) }),
})) }) }));

/** Open issues with a `blocks` relation to one issue; null when some relations were left out. */
function openBlockers(found: z.infer<typeof relations>["data"]["issues"]["nodes"][number]): Blocker[] | null {
  if (found.inverseRelations.pageInfo.hasNextPage) return null;
  return found.inverseRelations.nodes
    .filter(relation => relation.type === "blocks" && !closedTypes.includes(relation.issue.state.type))
    .map(({ issue }) => ({ key: issue.identifier, title: issue.title, url: issue.url }));
}

/**
 * Reads the issues that block each listed issue: its inverse relations of type
 * `blocks` whose issue is not in a closed state type. One query per
 * 25 issues; an issue Linear does not return is null.
 */
async function linearBlockers(ctx: ListContext, token: string, ids: ReadonlyMap<string, string>,
  issues: readonly IssueSummary[], links: BlockerLinks): Promise<void> {
  const wanted = linearIds(ids, issues);
  await Promise.all(batches(wanted, blockerBatch).map(async batch => {
    const body = await graphql(ctx, token, `query TimberLinearBlockers($ids: [ID!], $first: Int!) {
      issues(first: $first, filter: { id: { in: $ids } }) { nodes { id
        inverseRelations(first: ${relationsPerIssue}) { pageInfo { hasNextPage } nodes { type issue { identifier title url state { type } } } } } } }`,
    { ids: batch.map(([id]) => id), first: batch.length });
    const parsed = relations.safeParse(body);
    if (!parsed.success) throw unusable("linear");
    setById(parsed.data.data.issues.nodes, batch, links, openBlockers);
  }));
}

/** Team members per page, Linear's largest. */
const memberPage = 250;
/** Most member pages read, so the list stays within the time limit. */
const memberPages = 4;
const member = z.object({ id: z.string().min(1), name: z.string(), displayName: z.string(), isMe: z.boolean(), active: z.boolean().optional() });

/**
 * The members of `[linear].team`, who are the people its issues can be assigned to. Linear leaves out
 * disabled and suspended accounts unless asked; one it marks inactive anyway is left out too.
 */
async function members(ctx: ListContext, token: string, team: string): Promise<IssueList> {
  const query = `query TimberLinearPeople($team: String!, $first: Int!, $after: String) {
    teams(first: 1, filter: { key: { eq: $team } }) { nodes { members(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor } nodes { id name displayName isMe active } } } } }`;
  const found = new Map<string, Person>();
  let after: string | null = null;
  let more = true;
  for (let page = 0; more && page < memberPages; page++) {
    const parsed = data(z.object({ teams: z.object({ nodes: z.array(z.object({ members: z.object({
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable().optional() }), nodes: z.array(member) }) })) }) }))
      .safeParse(await graphql(ctx, token, query, { team, first: memberPage, after }));
    if (!parsed.success) throw unusable("linear");
    const teamFound = parsed.data.data.teams.nodes[0];
    if (!teamFound) throw new IssueReadFailure("not-found", "Linear has no team with the key in [linear].team, or it is hidden from this login.");
    for (const user of teamFound.members.nodes) {
      if (user.active === false || found.has(user.id)) continue;
      found.set(user.id, { id: user.id, name: user.displayName.trim() || user.name.trim() || user.id, me: user.isMe });
    }
    const { hasNextPage, endCursor } = teamFound.members.pageInfo;
    more = hasNextPage && typeof endCursor === "string";
    if (hasNextPage && !more) throw unusable("linear");
    after = endCursor ?? null;
  }
  return { sprint: null, issues: [], truncated: more, people: peopleOrder(found.values()) };
}

/** Project pages read, at most. */
const projectPages = 5;
/** Open issue pages read to count them per project; past that the counts are unknown. */
const countPages = 4;
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable().optional() });

/** Follows `pageInfo` to the next page; a next page without a cursor is unreadable. */
function nextCursor(info: z.infer<typeof pageInfo>): string | null {
  if (!info.hasNextPage) return null;
  if (typeof info.endCursor !== "string") throw unusable("linear");
  return info.endCursor;
}

/**
 * The open projects of `[linear].team`: those whose status is not completed or canceled. Linear has no
 * open issue count per project, so the team's open issues in any project are read and counted, up to
 * `countPages` of 250; when more remain, every count is null.
 */
async function teamProjects(ctx: ListContext, token: string, team: string): Promise<IssueList> {
  const projectsQuery = `query TimberLinearProjects($team: String!, $after: String) {
    teams(first: 1, filter: { key: { eq: $team } }) { nodes { projects(first: 100, after: $after,
      filter: { status: { type: { nin: ["completed", "canceled"] } } }) { pageInfo { hasNextPage endCursor } nodes { id name targetDate } } } } }`;
  const found = new Map<string, Omit<Milestone, "openIssues">>();
  let after: string | null = null;
  let more = true;
  for (let page = 0; more && page < projectPages; page++) {
    const parsed = data(z.object({ teams: z.object({ nodes: z.array(z.object({ projects: z.object({ pageInfo, nodes: z.array(project.extend({
      targetDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).nullable().optional() })) }) })) }) }))
      .safeParse(await graphql(ctx, token, projectsQuery, { team, after }));
    if (!parsed.success) throw unusable("linear");
    const teamFound = parsed.data.data.teams.nodes[0];
    if (!teamFound) throw new IssueReadFailure("not-found", "Linear has no team with the key in [linear].team, or it is hidden from this login.");
    for (const one of teamFound.projects.nodes) found.set(one.id, { id: one.id, name: one.name, dueOn: one.targetDate ?? null });
    after = nextCursor(teamFound.projects.pageInfo);
    more = after !== null;
  }
  const counts = found.size === 0 ? new Map<string, number>() : await openCounts(ctx, token, team);
  const listed = [...found.values()].map(one => ({ ...one, openIssues: counts === null ? null : counts.get(one.id) ?? 0 }));
  return { sprint: null, issues: [], truncated: more, milestones: milestoneOrder(listed) };
}

/** Open issues of the team per project ID; null when there are more than Timber reads. */
async function openCounts(ctx: ListContext, token: string, team: string): Promise<Map<string, number> | null> {
  const query = `query TimberLinearProjectIssues($filter: IssueFilter, $after: String) {
    issues(first: 250, after: $after, filter: $filter) { pageInfo { hasNextPage endCursor } nodes { project { id } } } }`;
  const filter = { ...teamFilter(team), state: { type: { nin: closedTypes } }, project: { null: false } };
  const counts = new Map<string, number>();
  let after: string | null = null;
  for (let page = 0; page < countPages; page++) {
    const parsed = data(z.object({ issues: z.object({ pageInfo, nodes: z.array(z.object({ project: z.object({ id: z.string() }).nullable() })) }) }))
      .safeParse(await graphql(ctx, token, query, { filter, after }));
    if (!parsed.success) throw unusable("linear");
    for (const issue of parsed.data.data.issues.nodes) {
      if (issue.project !== null) counts.set(issue.project.id, (counts.get(issue.project.id) ?? 0) + 1);
    }
    after = nextCursor(parsed.data.data.issues.pageInfo);
    if (after === null) return counts;
  }
  return null;
}

/** One read-only Linear list. Returns null when the team has no active cycle. */
export async function listLinear(query: IssueQuery, ctx: ListContext): Promise<IssueList | null> {
  const { team } = ctx.settings.linear;
  if ((query === "sprint" || query === "open" || query === "people" || query === "milestones") && team === undefined) {
    throw new NotConfigured("No Linear team is configured. Set [linear].team to a team key.");
  }
  const token = await linearLogin(ctx.runtime, ctx.signal);
  if (query === "people") return members(ctx, token, team!);
  if (query === "milestones") return teamProjects(ctx, token, team!);
  const ids = new Map<string, string>();
  const assigned = new Map<string, boolean | null>();
  const summarize: Summarize = issue => {
    ids.set(issue.url, issue.id);
    assigned.set(issue.url, issue.assignee === undefined ? null : issue.assignee === null ? false : issue.assignee.isMe ?? null);
    return toSummary(issue);
  };
  const list = query === "sprint" ? await cycle(ctx, token, team!, summarize)
    : query === "assigned" || query === "open" ? await listed(ctx, token, query, team, summarize)
      : await search(ctx, token, team, summarize);
  return list && { ...list, pullRequests: (issues, links) => linearPullRequests(ctx, token, ids, issues, links),
    blockers: (issues, links) => linearBlockers(ctx, token, ids, issues, links),
    assignedToMe: issue => assigned.get(issue.url) ?? null };
}
