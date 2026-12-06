import { z } from "zod";
import { IssueReadFailure, jiraCategories, jiraLogin, json, send, unusable } from "../app-issue/trackers";
import type { IssueSummary, MissingWording } from "../app-issue/trackers";
import { isJiraTicketKey } from "../jira/branch";
import { jiraFieldCandidates, jiraFields, resolveJiraField } from "../jira/fields";
import type { JiraFieldDefinition } from "../jira/fields";
import { boardQuickFilters } from "./jira-board-filters";
import type { QuickFilter } from "./jira-board-filters";
import { savedFilters, savedFiltersForbidden } from "./jira-filters";
import { batches, keyPrefix, maxSprintIssues, milestoneOrder, mine, NotConfigured, peopleOrder, priorityNamed } from "./lists";
import type { AppliedFilter, Blocker, BoardFilter, IssueList, IssueMilestone, IssueQuery, LinkedPullRequest, ListContext, ListedSummary, Milestone, Person, PersonField,
  PullRequestLinks, SprintInfo } from "./lists";

/** A Jira login with the fields every list search asks for. */
type JiraRequest = Awaited<ReturnType<typeof jiraLogin>> & { fields: string };

const baseFields = "summary,status,assignee,labels,issuelinks,fixVersions,priority";
/** Fields read per person field name, so a name shared by many team-managed projects stays one search. */
const maxFieldCandidates = 10;
const listIssue = z.object({
  key: z.string().refine(isJiraTicketKey),
  // Loose, so the person fields and the project asked for beside these stay readable.
  fields: z.looseObject({
    summary: z.string(),
    status: z.object({ name: z.string(), statusCategory: z.object({ key: z.string() }) }),
    assignee: z.object({ displayName: z.string(), accountId: z.string().optional() }).nullable().optional(),
    // Read apart, so an unreadable label list leaves the issue listed with null labels.
    labels: z.unknown().optional(),
    // Read apart too, so unreadable links leave the issue listed with null blockers.
    issuelinks: z.unknown().optional(),
    // And the fix versions, so unreadable ones leave the issue listed with a null milestone.
    fixVersions: z.unknown().optional(),
    // And the priority, so an unreadable one leaves the issue listed with a null priority.
    priority: z.unknown().optional(),
  }),
});

const fixVersion = z.object({ id: z.string().regex(/^[1-9][0-9]{0,17}$/u), name: z.string(), released: z.boolean().optional(),
  archived: z.boolean().optional(), releaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).nullable().optional() });

/**
 * The fix version that stands for an issue's milestone: of its unreleased, unarchived versions the one with the
 * earliest release date, one without a date after dated ones and Jira's order breaking ties; when every one is
 * released or archived, the first in Jira's order. Null when it has none or they are unreadable.
 */
function jiraMilestone(value: unknown): IssueMilestone | null {
  const parsed = z.array(fixVersion).safeParse(value);
  if (!parsed.success || parsed.data.length === 0) return null;
  const pending = parsed.data.filter(version => version.released !== true && version.archived !== true);
  const date = (version: z.infer<typeof fixVersion>) => version.releaseDate ?? "9999-99-99";
  const chosen = pending.length === 0 ? parsed.data[0]! : pending.reduce((best, version) => date(version) < date(best) ? version : best);
  return { id: chosen.id, name: chosen.name };
}

const issueLink = z.object({
  type: z.object({ inward: z.string() }),
  inwardIssue: z.object({ key: z.string().refine(isJiraTicketKey),
    fields: z.object({ summary: z.string(), status: z.object({ statusCategory: z.object({ key: z.string() }) }) }) }).optional(),
});

/**
 * Open issues linked to this one as "is blocked by": the inward side of Jira's
 * Blocks link type, matched by its inward text without case. A blocker whose
 * status is in the done category does not count. Null when Jira left the links
 * out, as it does with issue linking turned off, or sent them in a shape Timber does not know.
 */
function jiraBlockers(siteOrigin: string, value: unknown): Blocker[] | null {
  const parsed = z.array(issueLink).safeParse(value);
  if (!parsed.success) return null;
  return parsed.data.flatMap(link => {
    const issue = link.inwardIssue;
    if (issue === undefined || link.type.inward.trim().toLowerCase() !== "is blocked by" || issue.fields.status.statusCategory.key === "done") return [];
    return [{ key: issue.key, title: issue.fields.summary, url: `${siteOrigin}/browse/${issue.key}` }];
  });
}

/** Assignee account IDs per listed issue; undefined when Jira left an account ID out. */
const assigneeIds = new WeakMap<IssueSummary, readonly string[] | undefined>();
/** Each listed issue's fields as Jira sent them, for the person fields. */
const issueFields = new WeakMap<IssueSummary, Record<string, unknown>>();

const siteWording: MissingWording = {
  forbidden: "The Jira login cannot read these issues; check its access to the project.",
  notFound: "Jira has no such board or project, or it is hidden from this login.",
};

function summary(request: JiraRequest, issue: z.infer<typeof listIssue>): ListedSummary {
  const { fields: value } = issue;
  const key = value.status.statusCategory.key;
  const labels = z.array(z.string()).safeParse(value.labels);
  const result: ListedSummary = { tracker: "jira", key: issue.key, url: `${request.siteOrigin}/browse/${issue.key}`, title: value.summary,
    // A blank display name still names an assignee, so the account ID stands in for it.
    assignee: value.assignee ? value.assignee.displayName.trim() || value.assignee.accountId || null : null,
    // Jira reserves "undefined" for statuses outside the three groups; they are not started.
    status: { name: value.status.name, category: key in jiraCategories ? jiraCategories[key as keyof typeof jiraCategories] : "open" },
    labels: labels.success ? labels.data : null, blockedBy: jiraBlockers(request.siteOrigin, value.issuelinks), milestone: jiraMilestone(value.fixVersions),
    priority: priorityNamed(z.object({ name: z.unknown() }).safeParse(value.priority).data?.name) };
  const { assignee } = value;
  assigneeIds.set(result, assignee === undefined ? undefined : assignee === null ? []
    : assignee.accountId === undefined ? undefined : [assignee.accountId]);
  issueFields.set(result, value);
  return result;
}

const fieldWording: MissingWording = {
  forbidden: "The Jira login cannot read the site's field list, which --person-field needs; check the token's scopes.",
  notFound: "Jira did not answer for the site's field list, which --person-field needs.",
};

const person = z.object({ accountId: z.string().min(1).optional(), displayName: z.string().optional() });

/** One person field's people as Jira sent them; `ids` is undefined when someone has no account ID. */
interface People { people: { name: string }[]; ids: readonly string[] | undefined }

/**
 * Each asked-for person field on one issue: null when the field is not a person field on the issue's project,
 * Jira left it out, or its value is unreadable; no one when it is empty.
 */
function personValues(ctx: ListContext, definitions: readonly JiraFieldDefinition[], issue: IssueSummary): Map<string, People | null> {
  const raw = issueFields.get(issue) ?? {};
  const project = z.object({ id: z.string().min(1) }).safeParse(raw.project);
  // A map, so a name such as __proto__ stays a plain key.
  const values = new Map<string, People | null>();
  for (const name of ctx.personFields) {
    const field = resolveJiraField(definitions, name, project.success ? project.data.id : null, "users");
    const set = (value: People | null) => values.set(name, value);
    if (field === null || field.type !== "users" || !Object.hasOwn(raw, field.id)) { set(null); continue; }
    const value = raw[field.id];
    const parsed = value === null ? { success: true as const, data: [] } : z.union([person.transform(one => [one]), z.array(person)]).safeParse(value);
    if (!parsed.success) { set(null); continue; }
    // A blank display name still names someone, so the account ID stands in for it.
    const people = parsed.data.map(one => ({ name: one.displayName?.trim() || one.accountId || "" }));
    if (people.some(one => one.name === "")) { set(null); continue; }
    set({ people, ids: parsed.data.every(one => one.accountId !== undefined) ? parsed.data.map(one => one.accountId!) : undefined });
  }
  return values;
}

/** The signed-in account ID; null when Jira does not say, which some scoped tokens cause. */
async function myself(ctx: ListContext, request: Pick<JiraRequest, "apiRoot" | "authorization">): Promise<string | null> {
  const parsed = z.object({ accountId: z.string().min(1) })
    .safeParse((await get(ctx, request, new URL(`${request.apiRoot}/rest/api/3/myself`))).body);
  return parsed.success ? parsed.data.accountId : null;
}

async function get(ctx: ListContext, request: Pick<JiraRequest, "authorization">, url: URL, allowStatus?: (status: number) => boolean,
  readAllowed = false, wording = siteWording): Promise<{ status: number; body: unknown }> {
  const response = await send("jira", ctx.runtime, url.href, { method: "GET",
    headers: { Accept: "application/json", Authorization: request.authorization } }, ctx.signal);
  if (!response.ok && allowStatus?.(response.status)) {
    // Only matched, never echoed: Jira's own text never reaches a diagnostic.
    if (readAllowed) return { status: response.status, body: await json("jira", response, () => true).catch(() => null) };
    // An allowed error status is answered from the status alone; its body is discarded unread.
    void response.body?.cancel().catch(() => {});
    return { status: response.status, body: null };
  }
  return { status: response.status, body: await json("jira", response, undefined, wording) };
}

const searchPage = z.object({ issues: z.array(listIssue), nextPageToken: z.string().nullable().optional() });

/**
 * Whether a rejected search names one field, as Jira does for a label or status value it does not know.
 * Jira words its messages in the login's language, so this match is best effort.
 */
function rejectsField(body: unknown, field: "labels" | "status" | "fixVersion"): boolean {
  const parsed = z.object({ errorMessages: z.array(z.string()).optional(), errors: z.record(z.string(), z.unknown()).optional() }).safeParse(body);
  if (!parsed.success) return false;
  return field in (parsed.data.errors ?? {}) || (parsed.data.errorMessages ?? []).some(message => message.includes(`does not exist for the field '${field}'`));
}

/** Which values the caller gave a search, so a rejection of one of them can be told apart. */
interface Filtered { label: boolean; status: boolean; milestone?: boolean }

/**
 * A search Jira rejected with 400: not-found when it names the status value, no issues when it names
 * the label value, and `rejected` otherwise.
 */
function rejectedSearch(body: unknown, filtered: Filtered, rejected: string,
  unknownStatus = "Jira has no status with the --status name; check its spelling."): IssueList {
  // Status first: an unknown status is a setting to fix, while an unknown label only means no issue has it.
  if (filtered.status && rejectsField(body, "status")) throw new IssueReadFailure("not-found", unknownStatus);
  if (filtered.milestone === true && rejectsField(body, "fixVersion")) {
    throw new IssueReadFailure("not-found", "Jira has no fix version with the --milestone ID; list them with milestones.");
  }
  if (filtered.label && rejectsField(body, "labels")) return { sprint: null, issues: [], truncated: false };
  throw new IssueReadFailure("failed", rejected);
}


/** The not-found diagnostic for an unknown status that the `--status` name or `filter` may have named. */
function unknownStatusOr(filter: string): string {
  return `Jira has no status with the --status name, or ${filter} names one it does not have; check both.`;
}

/**
 * A search's rejection diagnostics: a ticked saved filter's own query can be what Jira rejects, so with `--filter`
 * they name it beside the list's own cause.
 */
function searchRejection(ctx: ListContext, rejected: string): [string, string | undefined] {
  if (ctx.savedFilters.length === 0) return [rejected, undefined];
  return [`${rejected} A ticked saved filter may be the cause too; check the filters in Jira.`, unknownStatusOr("a ticked saved filter")];
}

/**
 * Runs a JQL search, paging until `limit` issues are known to exist. A rejected query is reported as `rejected`,
 * except that a query Jira rejects for its status value is not-found, and one rejected for its label value lists no issues.
 */
async function search(ctx: ListContext, request: JiraRequest, jql: string, limit: number, rejected: string,
  filtered: Filtered = { label: false, status: false }): Promise<IssueList> {
  filtered = { ...filtered, milestone: ctx.milestone !== null };
  const readBody = filtered.label || filtered.status || filtered.milestone;
  const issues: ListedSummary[] = [];
  let token: string | null | undefined;
  do {
    const url = new URL(`${request.apiRoot}/rest/api/3/search/jql`);
    url.searchParams.set("jql", jql);
    url.searchParams.set("fields", request.fields);
    url.searchParams.set("maxResults", String(Math.min(100, limit + 1)));
    if (token) url.searchParams.set("nextPageToken", token);
    const result = await get(ctx, request, url, status => status === 400, readBody);
    if (result.status === 400) {
      const [text, unknownStatus] = searchRejection(ctx, rejected);
      return rejectedSearch(result.body, filtered, text, unknownStatus);
    }
    const page = searchPage.safeParse(result.body);
    if (!page.success) throw unusable("jira");
    issues.push(...page.data.issues.map(issue => summary(request, issue)));
    token = page.data.nextPageToken;
  } while (token && issues.length <= limit);
  return { sprint: null, issues: issues.slice(0, limit), truncated: issues.length > limit || !!token };
}

/** The active sprints of a Scrum board; empty when none is active. */
async function activeSprints(ctx: ListContext, request: JiraRequest, board: number): Promise<{ id: number; name: string }[]> {
  const url = new URL(`${request.apiRoot}/rest/agile/1.0/board/${board}/sprint`);
  url.searchParams.set("state", "active");
  url.searchParams.set("maxResults", "50");
  // Jira answers 400 for a board without sprints, such as a Kanban board.
  const result = await get(ctx, request, url, status => status === 400);
  if (result.status === 400) throw new NotConfigured(`Jira board ${board} does not use sprints; set [jira].board to a Scrum board or use [jira].sprint_jql.`);
  const parsed = z.object({ values: z.array(z.object({ id: z.number().int().positive(), name: z.string() })) }).safeParse(result.body);
  if (!parsed.success) throw unusable("jira");
  return parsed.data.values;
}

async function boardSprint(ctx: ListContext, request: JiraRequest, board: number): Promise<IssueList | null> {
  const sprints = await activeSprints(ctx, request, board);
  if (sprints.length === 0) return null;
  const own = [`sprint in (${sprints.map(sprint => sprint.id).join(", ")})`, ...savedFilterClauses(ctx), ...(ctx.assignedOnly ? ["assignee = currentUser()"] : []),
    ...milestoneClause(ctx)];
  const list = await search(ctx, request, `${own.join(" AND ")} ORDER BY Rank ASC`,
    maxSprintIssues, "Jira rejected the sprint query; try again later.");
  return { ...list, sprint: { name: sprints.map(sprint => sprint.name).join(", "), source: "jira-board" } };
}

async function pickerSearch(ctx: ListContext, request: JiraRequest, project: string | undefined): Promise<IssueList> {
  const text = ctx.text.trim();
  if (text.length === 0) return { sprint: null, issues: [], truncated: false };
  const url = new URL(`${request.apiRoot}/rest/api/3/issue/picker`);
  url.searchParams.set("query", keyPrefix(text) ?? text);
  url.searchParams.set("showSubTasks", "true");
  url.searchParams.set("showSubTaskParent", "true");
  // Without a current query the picker answers only from the login's own history.
  url.searchParams.set("currentJQL", `${project === undefined ? "" : `project = "${project}" `}ORDER BY updated DESC`);
  const picked = z.object({ sections: z.array(z.object({ id: z.string(), issues: z.array(z.object({ key: z.string() })) })) })
    .safeParse((await get(ctx, request, url)).body);
  if (!picked.success) throw unusable("jira");
  // "cs" holds matches for the typed text; history matches come after it.
  const sections = [...picked.data.sections].sort((a, b) => Number(b.id === "cs") - Number(a.id === "cs"));
  const exact = keyPrefix(text);
  // An issue whose key is exactly the typed key comes first.
  const keys = [...new Set(sections.flatMap(section => section.issues.map(issue => issue.key)).filter(isJiraTicketKey))]
    .sort((a, b) => Number(b === exact) - Number(a === exact));
  const wanted = keys.slice(0, ctx.limit);
  if (wanted.length === 0) return { sprint: null, issues: [], truncated: false };
  const found = await search(ctx, request, `key in (${wanted.join(", ")})`, wanted.length,
    "Jira rejected the search; an issue may have just been moved or deleted. Try again.");
  const order = new Map(wanted.map((key, index) => [key, index]));
  return { sprint: null, issues: found.issues.sort((a, b) => order.get(a.key)! - order.get(b.key)!), truncated: keys.length > wanted.length };
}

/** Development panel reads in flight at once, so a sprint with many pull requests stays within the time limit. */
const devStatusConcurrency = 10;

const devSummary = z.object({ summary: z.object({ pullrequest: z.object({
  byInstanceType: z.record(z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/u), z.unknown()) }).optional() }) });

const devPullRequest = z.object({
  id: z.string(),
  url: z.string(),
  status: z.string(),
  source: z.object({ branch: z.string().min(1), url: z.string().optional() }),
  destination: z.object({ url: z.string().optional() }).optional(),
});
const devDetail = z.object({ detail: z.array(z.object({ pullRequests: z.array(devPullRequest).optional() })) });

/** The repository part of a branch address such as `<repository>/branch/<name>` or `<repository>/tree/<name>`. */
function branchRepository(url: string | undefined): string | null {
  const match = url === undefined ? null : /^(https:\/\/[^?#]+?)\/(?:branch|tree)\/[^?#]/u.exec(url);
  return match ? match[1]!.toLowerCase() : null;
}

/** One development panel pull request; null when Timber cannot read it as one. */
function devPullRequestLink(pull: z.infer<typeof devPullRequest>): LinkedPullRequest | null {
  let url: URL;
  try { url = new URL(pull.url); } catch { return null; }
  if (url.protocol !== "https:") return null;
  const number = /\/(?:pull|pull-requests|merge_requests)\/([1-9][0-9]{0,9})\/?$/u.exec(url.pathname)?.[1]
    ?? (/^[1-9][0-9]{0,9}$/u.test(pull.id) ? pull.id : null);
  if (number === null) return null;
  const source = branchRepository(pull.source.url);
  const destination = branchRepository(pull.destination?.url);
  // The development panel has no draft flag; a fork shows as a source branch in another repository.
  return { number: Number(number), url: pull.url, branch: pull.source.branch,
    fromFork: source === null || destination === null ? null : source !== destination, draft: null };
}

/** Open pull requests on one issue's development panel, from every connected source. Null when any part is unreadable. */
async function devPanelPullRequests(ctx: ListContext, request: JiraRequest, issueId: string): Promise<LinkedPullRequest[] | null> {
  const summaryUrl = new URL(`${request.apiRoot}/rest/dev-status/latest/issue/summary`);
  summaryUrl.searchParams.set("issueId", issueId);
  const summary = devSummary.safeParse((await get(ctx, request, summaryUrl)).body);
  if (!summary.success) return null;
  const links: LinkedPullRequest[] = [];
  // The detail read needs the source type, such as GitHub or bitbucket, which only the summary names.
  for (const applicationType of Object.keys(summary.data.summary.pullrequest?.byInstanceType ?? {})) {
    const url = new URL(`${request.apiRoot}/rest/dev-status/latest/issue/detail`);
    url.searchParams.set("issueId", issueId);
    url.searchParams.set("applicationType", applicationType);
    url.searchParams.set("dataType", "pullrequest");
    const detail = devDetail.safeParse((await get(ctx, request, url)).body);
    if (!detail.success) return null;
    for (const pull of detail.data.detail.flatMap(entry => entry.pullRequests ?? [])) {
      if (pull.status !== "OPEN") continue;
      const link = devPullRequestLink(pull);
      if (link === null) return null;
      if (!links.some(known => known.url === link.url)) links.push(link);
    }
  }
  // Jira's search said this issue has an open pull request, so an empty panel is not a trustworthy answer.
  return links.length === 0 ? null : links;
}

/**
 * Reads the open pull requests on each issue's development panel. One search
 * per batch finds the issues Jira says have an open pull request; only those
 * are read further, a few at a time. An issue whose panel fails, or has not
 * been read yet, is null.
 */
async function jiraPullRequests(ctx: ListContext, request: JiraRequest, issues: readonly IssueSummary[], links: PullRequestLinks): Promise<void> {
  const byKey = new Map(issues.map(issue => [issue.key, issue]));
  const withPulls: { id: string; url: string }[] = [];
  await Promise.all(batches([...byKey.keys()]).map(async keys => {
    const found = new Set<string>();
    let token: string | null | undefined;
    do {
      const url = new URL(`${request.apiRoot}/rest/api/3/search/jql`);
      url.searchParams.set("jql", `key in (${keys.join(", ")}) AND development[pullrequests].open > 0`);
      url.searchParams.set("fields", "summary");
      url.searchParams.set("maxResults", "100");
      if (token) url.searchParams.set("nextPageToken", token);
      const page = z.object({ issues: z.array(z.object({ id: z.string().regex(/^[1-9][0-9]{0,18}$/u), key: z.string() })),
        nextPageToken: z.string().nullable().optional() }).safeParse((await get(ctx, request, url)).body);
      if (!page.success) throw unusable("jira");
      for (const match of page.data.issues) {
        const issue = byKey.get(match.key);
        if (issue !== undefined && !found.has(match.key)) {
          found.add(match.key);
          withPulls.push({ id: match.id, url: issue.url });
        }
      }
      token = page.data.nextPageToken;
    } while (token);
    // Issues the search did not match have no open pull request; the others stay unknown until their panel is read.
    for (const key of keys) if (!found.has(key)) links.set(byKey.get(key)!.url, []);
  }));
  let next = 0;
  const worker = async () => {
    while (next < withPulls.length) {
      const { id, url } = withPulls[next++]!;
      try { links.set(url, await devPanelPullRequests(ctx, request, id)); } catch (error) {
        if (ctx.signal.aborted) throw error;
        links.set(url, null);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(devStatusConcurrency, withPulls.length) }, worker));
}

/** A JQL string literal: backslashes and double quotes are escaped, so the text can never end the string. */
export function jqlString(text: string): string {
  return `"${text.replace(/["\\]/gu, character => `\\${character}`)}"`;
}

/**
 * Splits a JQL query into its search part and its ORDER BY clause, either empty
 * when absent. Quoted text is skipped, so ORDER BY inside a string never splits
 * the query; unquoted, `order` and `by` are reserved words and only start the clause.
 */
function splitOrder(jql: string): { filter: string; order: string } {
  let split = jql.length;
  for (const match of jql.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\border\s+by\b/giu)) {
    if (match[0].startsWith("\"") || match[0].startsWith("'")) continue;
    split = match.index;
    break;
  }
  return { filter: jql.slice(0, split).trim(), order: jql.slice(split).trim() };
}

/** Adds clauses to a saved query with AND, wrapping it in parentheses and keeping its ORDER BY clause last. */
export function narrowJql(jql: string, clauses: readonly string[]): string {
  if (clauses.length === 0) return jql;
  const { filter, order } = splitOrder(jql);
  const narrowed = [...(filter.length === 0 ? [] : [`(${filter})`]), ...clauses].join(" AND ");
  return order.length === 0 ? narrowed : `${narrowed} ${order}`;
}

/** Adds `assignee = currentUser()` to a saved sprint query, keeping its ORDER BY clause last. */
export function assignedJql(jql: string): string {
  return narrowJql(jql, ["assignee = currentUser()"]);
}

/** One `(filter = <id>)` clause per `--filter`, in the order given; Jira resolves each saved filter itself. */
function savedFilterClauses(ctx: ListContext): string[] {
  return ctx.savedFilters.map(id => `(filter = ${id})`);
}

/** The `--milestone` clause: the fix version by ID, which is digits only, or no fix version at all. */
function milestoneClause(ctx: ListContext): string[] {
  if (ctx.milestone === null) return [];
  return [ctx.milestone === "none" ? "fixVersion is EMPTY" : `fixVersion = ${ctx.milestone.id}`];
}

const boardPage = z.object({ issues: z.array(listIssue), total: z.number().int().nonnegative().optional() });

/** One page of a board's issues matching `jql`, from `startAt`. */
function boardIssuesUrl(request: JiraRequest, board: number, jql: string, startAt: number, limit: number): URL {
  const url = new URL(`${request.apiRoot}/rest/agile/1.0/board/${board}/issue`);
  url.searchParams.set("jql", jql);
  url.searchParams.set("fields", request.fields);
  url.searchParams.set("startAt", String(startAt));
  url.searchParams.set("maxResults", String(Math.min(100, limit + 1)));
  return url;
}

/**
 * Runs a JQL search over one board's issues with `GET /rest/agile/1.0/board/<board>/issue`, so the board's own
 * filter applies too, paging by offset until `limit` issues are known to exist. Rejections are read as by `search`.
 */
async function boardSearch(ctx: ListContext, request: JiraRequest, board: number, jql: string, limit: number, rejected: string,
  filtered: Filtered): Promise<IssueList> {
  filtered = { ...filtered, milestone: ctx.milestone !== null };
  const issues: ListedSummary[] = [];
  let total = Infinity;
  let sent: number;
  do {
    // Jira may send fewer than asked, so the offset moves by what it sent.
    const url = boardIssuesUrl(request, board, jql, issues.length, limit);
    const result = await get(ctx, request, url, status => status === 400, filtered.label || filtered.status || filtered.milestone);
    // A ticked filter's own query can name the unknown status too, so the diagnostic names both.
    if (result.status === 400) return rejectedSearch(result.body, filtered, rejected,
      unknownStatusOr(ctx.savedFilters.length > 0 ? "a ticked board custom filter or saved filter" : "a ticked board custom filter"));
    const page = boardPage.safeParse(result.body);
    if (!page.success) throw unusable("jira");
    issues.push(...page.data.issues.map(issue => summary(request, issue)));
    total = page.data.total ?? Infinity;
    sent = page.data.issues.length;
  } while (sent > 0 && issues.length <= limit && issues.length < total);
  return { sprint: null, issues: issues.slice(0, limit), truncated: issues.length > limit || (Number.isFinite(total) && total > limit) };
}

/** Every custom filter of the board, read through `get` so the list's time limit and login apply. */
function readQuickFilters(ctx: ListContext, request: Pick<JiraRequest, "apiRoot" | "authorization">, board: number): Promise<QuickFilter[]> {
  return boardQuickFilters(async (path, wording) => (await get(ctx, request, new URL(`${request.apiRoot}${path}`), undefined, false, wording)).body, board);
}

const plainFilter = ({ id, name, description }: QuickFilter): BoardFilter => ({ id, name, description });

/** The board custom filters `--board-filter` names, in board order; not-found when the board has no filter with one of the IDs. */
async function appliedFilters(ctx: ListContext, request: Pick<JiraRequest, "apiRoot" | "authorization">, board: number): Promise<QuickFilter[]> {
  const filters = await readQuickFilters(ctx, request, board);
  const known = new Set(filters.map(filter => filter.id));
  const missing = ctx.boardFilters.find(id => !known.has(id));
  if (missing !== undefined) throw new IssueReadFailure("not-found", `[jira].board has no custom filter with ID ${missing}; list them with board-filters.`);
  return filters.filter(filter => ctx.boardFilters.includes(filter.id));
}

const missingSavedFilter = (id: string) => `Jira has no saved filter with ID ${id}, or it is not shared with this login; list them with filters.`;
const savedFilterWording: MissingWording = {
  forbidden: savedFiltersForbidden,
  notFound: "Jira has no such saved filter, or it is not shared with this login; list them with filters.",
};
const savedFilterEntry = z.object({ id: z.string(), name: z.string().refine(value => value.trim().length > 0) });

/**
 * The saved filters `--filter` names, in the order given, each read with `GET /rest/api/3/filter/<id>` side by side.
 * Jira answers 400 for a filter that is missing or not shared with the login, so that is not-found like 404;
 * the first such ID in the order given is the one named.
 */
async function appliedSavedFilters(ctx: ListContext, login: Pick<JiraRequest, "apiRoot" | "authorization">): Promise<AppliedFilter[]> {
  const reads = ctx.savedFilters.map(async (id): Promise<AppliedFilter | null> => {
    // The ID is digits only, checked before any request.
    const read = await get(ctx, login, new URL(`${login.apiRoot}/rest/api/3/filter/${id}`), status => status === 400 || status === 404, false, savedFilterWording);
    if (read.status === 400 || read.status === 404) return null;
    const parsed = savedFilterEntry.safeParse(read.body);
    if (!parsed.success || parsed.data.id !== id) throw unusable("jira");
    return { id, name: parsed.data.name };
  });
  const found = await Promise.all(reads);
  const missing = found.findIndex(filter => filter === null);
  if (missing !== -1) throw new IssueReadFailure("not-found", missingSavedFilter(ctx.savedFilters[missing]!));
  return found as AppliedFilter[];
}

/**
 * A sprint, assigned or open list read through the board's issues, narrowed by every applied custom filter: each
 * filter's query in parentheses, joined with AND, then the list's own part and order. Null when no sprint is active.
 */
async function boardList(query: IssueQuery, ctx: ListContext, request: JiraRequest, board: number, filters: readonly QuickFilter[]): Promise<IssueList | null> {
  const parts = [...filters.map(filter => splitOrder(filter.jql).filter).filter(part => part.length > 0).map(part => `(${part})`),
    ...savedFilterClauses(ctx)];
  const rejected = ctx.savedFilters.length > 0 ? "Jira rejected the board's custom filters or the saved filters with this list; check both."
    : "Jira rejected the board's custom filters with this list; check the filters on the board.";
  let sprint: SprintInfo | null = null;
  let list: IssueList;
  if (query === "sprint") {
    const sprints = await activeSprints(ctx, request, board);
    if (sprints.length === 0) return null;
    sprint = { name: sprints.map(one => one.name).join(", "), source: "jira-board" };
    const own = [`sprint in (${sprints.map(one => one.id).join(", ")})`, ...(ctx.assignedOnly ? ["assignee = currentUser()"] : []), ...milestoneClause(ctx)];
    list = await boardSearch(ctx, request, board, `${[...parts, ...own].join(" AND ")} ORDER BY Rank ASC`, maxSprintIssues, rejected,
      { label: false, status: false });
  } else if (query === "assigned") {
    list = await boardSearch(ctx, request, board,
      `${[...parts, "assignee = currentUser()", ...milestoneClause(ctx), "statusCategory != Done"].join(" AND ")} ORDER BY updated DESC`,
      ctx.limit, rejected, { label: false, status: false });
  } else {
    const own = [...(ctx.label === null ? [] : [`labels = ${jqlString(ctx.label)}`]), ...(ctx.status === null ? [] : [`status = ${jqlString(ctx.status)}`]),
      ...milestoneClause(ctx), "statusCategory != Done"];
    list = await boardSearch(ctx, request, board, `${[...parts, ...own].join(" AND ")} ORDER BY created DESC`, ctx.limit, rejected,
      { label: ctx.label !== null, status: ctx.status !== null });
  }
  return { ...list, sprint, boardFilters: filters.map(plainFilter) };
}

/** Open issues of `[jira].project`, with the `--label` and `--status` values added as escaped JQL strings. */
function openList(ctx: ListContext, request: JiraRequest, scope: string): Promise<IssueList> {
  const rejected = ctx.status === null ? "Jira rejected the open issues query; check [jira].project."
    : "Jira rejected the open issues query; check [jira].project and the --status name.";
  // Atlassian notes JQL matches labels without case (JRACLOUD-41181); untested against a real site.
  const label = ctx.label === null ? "" : `labels = ${jqlString(ctx.label)} AND `;
  const status = ctx.status === null ? "" : `status = ${jqlString(ctx.status)} AND `;
  const milestone = milestoneClause(ctx).map(clause => `${clause} AND `).join("");
  const saved = savedFilterClauses(ctx).map(clause => `${clause} AND `).join("");
  return search(ctx, request, `${scope}${saved}${label}${status}${milestone}statusCategory != Done ORDER BY created DESC`, ctx.limit, rejected,
    { label: ctx.label !== null, status: ctx.status !== null });
}

const assignableWording: MissingWording = {
  forbidden: "The Jira login cannot list who can be assigned in [jira].project; it needs Browse users and groups or Assign issues.",
  notFound: "Jira has no project with the key in [jira].project, or it is hidden from this login.",
};

/** Users per range of the assignable user search. */
const userRange = 100;
/** Jira's assignable user search looks only at the site's first 1,000 users. */
const userRanges = 10;
const assignableUser = z.object({ accountId: z.string().min(1), displayName: z.string().optional(), active: z.boolean().optional() });

/**
 * Everyone `GET /rest/api/3/user/assignable/search` allows in `[jira].project`. Jira takes each range of
 * `startAt` and `maxResults` from the site's users before it keeps the assignable ones, so a short or empty
 * range is not the end; every range up to the thousandth user is read. People in the last range mean the
 * site may have users past it, which Jira never returns, so the list is then marked truncated.
 */
async function assignablePeople(ctx: ListContext, login: Pick<JiraRequest, "apiRoot" | "authorization">, project: string): Promise<IssueList> {
  const ranges = await Promise.all(Array.from({ length: userRanges }, async (_unused, index) => {
    const url = new URL(`${login.apiRoot}/rest/api/3/user/assignable/search`);
    url.search = new URLSearchParams({ project, startAt: String(index * userRange), maxResults: String(userRange) }).toString();
    const parsed = z.array(assignableUser).safeParse((await get(ctx, login, url, undefined, false, assignableWording)).body);
    if (!parsed.success) throw unusable("jira");
    return parsed.data;
  }));
  const found = new Map<string, Person>();
  for (const user of ranges.flat()) {
    // A blank display name still names someone, so the account ID stands in for it.
    if (user.active !== false && !found.has(user.accountId)) found.set(user.accountId, { id: user.accountId, name: user.displayName?.trim() || user.accountId, me: null });
  }
  const account = found.size === 0 ? null : await myself(ctx, login).catch(error => { if (ctx.signal.aborted) throw error; return null; });
  const people = [...found.values()].map(person => ({ ...person, me: account === null ? null : person.id === account }));
  return { sprint: null, issues: [], truncated: ranges.at(-1)!.length > 0, people: peopleOrder(people) };
}

const versionWording: MissingWording = {
  forbidden: "The Jira login cannot list the versions of [jira].project; check its access to the project.",
  notFound: assignableWording.notFound,
};

/** Version pages read, at most; a project with more unreleased versions is marked truncated. */
const versionPages = 20;
const projectVersion = fixVersion.extend({ issuesStatusForFixVersion: z.object({ unmapped: z.number().int().nonnegative().optional(),
  toDo: z.number().int().nonnegative().optional(), inProgress: z.number().int().nonnegative().optional() }).optional() });

/**
 * The unreleased, unarchived versions of `[jira].project` from `GET /rest/api/3/project/<key>/version`, page
 * by page until Jira says it is done. The open count is the version's issues not in the done category.
 */
async function projectVersions(ctx: ListContext, login: Pick<JiraRequest, "apiRoot" | "authorization">, project: string): Promise<IssueList> {
  const found = new Map<string, Milestone>();
  let last = false;
  let startAt = 0;
  for (let page = 0; !last && page < versionPages; page++) {
    const url = new URL(`${login.apiRoot}/rest/api/3/project/${encodeURIComponent(project)}/version`);
    url.search = new URLSearchParams({ status: "unreleased", expand: "issuesstatus", startAt: String(startAt), maxResults: "50" }).toString();
    const parsed = z.object({ values: z.array(projectVersion), isLast: z.boolean().optional() })
      .safeParse((await get(ctx, login, url, undefined, false, versionWording)).body);
    if (!parsed.success) throw unusable("jira");
    for (const version of parsed.data.values) {
      if (version.released === true || version.archived === true) continue;
      const counts = version.issuesStatusForFixVersion;
      found.set(version.id, { id: version.id, name: version.name, dueOn: version.releaseDate ?? null,
        openIssues: counts === undefined ? null : (counts.unmapped ?? 0) + (counts.toDo ?? 0) + (counts.inProgress ?? 0) });
    }
    startAt += parsed.data.values.length;
    last = parsed.data.isLast !== false || parsed.data.values.length === 0;
  }
  return { sprint: null, issues: [], truncated: !last, milestones: milestoneOrder(found.values()) };
}

/** Board custom filters need the board itself, whether or not a Jira site is set. */
function checkBoardSetting(query: IssueQuery, ctx: ListContext): void {
  if ((query === "board-filters" || ctx.boardFilters.length > 0) && ctx.settings.jira.board === undefined) {
    throw new NotConfigured("No Jira board is configured. Set [jira].board to a board to use its custom filters.");
  }
}

/** Refuses a list whose settings are missing, before any login is read. Without a Jira site the login read reports that. */
function checkSettings(query: IssueQuery, ctx: ListContext): void {
  const { board, sprintJql, project } = ctx.settings.jira;
  checkBoardSetting(query, ctx);
  if (ctx.jira === undefined) return;
  if (query === "sprint" && board === undefined && sprintJql === undefined) {
    throw new NotConfigured("No Jira sprint is configured. Set [jira].board to a Scrum board, or [jira].sprint_jql.");
  }
  // The board scopes a list read through its custom filters, and a saved filter scopes itself, so open needs no project then.
  const scoped = ctx.boardFilters.length > 0 || ctx.savedFilters.length > 0;
  if ((query === "open" && !scoped || query === "people" || query === "milestones") && project === undefined) {
    throw new NotConfigured("No Jira project is configured. Set [jira].project to a project key.");
  }
}

/** One read-only Jira list. Returns null when a board is configured but has no active sprint. */
export async function listJira(query: IssueQuery, ctx: ListContext): Promise<IssueList | null> {
  const { board, sprintJql, project } = ctx.settings.jira;
  checkSettings(query, ctx);
  const login = await jiraLogin(ctx.jira, ctx.runtime, ctx.signal);
  if (query === "people") return assignablePeople(ctx, login, project!);
  if (query === "milestones") return projectVersions(ctx, login, project!);
  if (query === "board-filters") {
    return { sprint: null, issues: [], truncated: false, boardFilters: (await readQuickFilters(ctx, login, board!)).map(plainFilter) };
  }
  if (query === "filters") {
    const read = async (path: string, wording: MissingWording) => (await get(ctx, login, new URL(`${login.apiRoot}${path}`), undefined, false, wording)).body;
    return { sprint: null, issues: [], ...await savedFilters(read) };
  }
  // Read first, board filters before saved ones, so an unknown filter ID is not-found even when no sprint is active.
  const applied = ctx.boardFilters.length === 0 ? null : await appliedFilters(ctx, login, board!);
  const saved = await appliedSavedFilters(ctx, login);
  // Field definitions are read first, since the search must ask for each candidate field by its ID.
  const definitions = ctx.personFields.length === 0 ? [] : await jiraFields({ runtime: ctx.runtime.fetch, site: login.apiRoot,
    read: async () => (await get(ctx, login, new URL(`${login.apiRoot}/rest/api/3/field`), undefined, false, fieldWording)).body })
    // A field list in a shape Timber does not know fails like any unusable answer.
    .catch(error => { if (error instanceof IssueReadFailure || ctx.signal.aborted) throw error; throw unusable("jira"); });
  const candidates = [...new Set(ctx.personFields.flatMap(name => jiraFieldCandidates(definitions, name, "users")
    .slice(0, maxFieldCandidates).map(field => field.id)))];
  const request: JiraRequest = { ...login, fields: ctx.personFields.length === 0 ? baseFields : [baseFields, "project", ...candidates].join(",") };
  const scope = project === undefined ? "" : `project = "${project}" AND `;
  const read = async (): Promise<IssueList | null> => {
    if (applied !== null) return boardList(query, ctx, request, board!, applied);
    if (query === "sprint") {
      if (board !== undefined) return boardSprint(ctx, request, board);
      const narrowing = [...savedFilterClauses(ctx), ...(ctx.assignedOnly ? ["assignee = currentUser()"] : []), ...milestoneClause(ctx)];
      const list = await search(ctx, request, narrowJql(sprintJql!, narrowing), maxSprintIssues, "Jira rejected [jira].sprint_jql; check the query.");
      return { ...list, sprint: { name: null, source: "jira-jql" } };
    }
    if (query === "assigned") {
      const milestone = milestoneClause(ctx).map(clause => `${clause} AND `).join("");
      const savedPart = savedFilterClauses(ctx).map(clause => `${clause} AND `).join("");
      return search(ctx, request, `${scope}${savedPart}assignee = currentUser() AND ${milestone}statusCategory != Done ORDER BY updated DESC`, ctx.limit,
        "Jira rejected the assigned issues query; check [jira].project.");
    }
    if (query === "open") return openList(ctx, request, scope);
    return pickerSearch(ctx, request, project);
  };
  const list = await read();
  const people = new Map((list?.issues ?? []).map(issue => [issue, personValues(ctx, definitions, issue)]));
  // The account is read only when an issue has an assignee or a person field to compare; every issue
  // in an assigned list is the login's, so there only a person field needs it.
  const allMine = query === "assigned" || ctx.assignedOnly;
  const needed = (list?.issues ?? []).some(issue => (!allMine && (assigneeIds.get(issue)?.length ?? 0) > 0)
    || [...people.get(issue)!.values()].some(value => value !== null && value.people.length > 0));
  const account = !needed ? null
    : await myself(ctx, request).catch(error => { if (ctx.signal.aborted) throw error; return null; });
  for (const [issue, values] of people) {
    issue.personFields = Object.fromEntries([...values].map(([name, value]) => [name, value === null ? null
      : { names: value.people.map(person => person.name), me: mine(value.ids, account, (a, b) => a === b) } satisfies PersonField]));
  }
  return list && { ...list, ...(saved.length === 0 ? {} : { filters: saved }), pullRequests: (issues, links) => jiraPullRequests(ctx, request, issues, links),
    assignedToMe: issue => allMine ? true : mine(assigneeIds.get(issue), account, (a, b) => a === b) };
}
