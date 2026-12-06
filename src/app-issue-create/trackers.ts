import { z } from "zod";
import { githubHeaders, githubLogin, IssueReadFailure, jiraLogin, json, linearLogin, send, throwLinearErrors, unusable } from "../app-issue/trackers";
import type { IssueTrackerRuntime } from "../app-issue/trackers";
import { NotConfigured } from "../app-issues/lists";
import type { WriteWording } from "../app-issue-update/plan";
import { pickName, written } from "../app-issue-update/plan";
import type { LinkedTracker } from "../git/issue-link";
import type { GithubRepository } from "../github/repository";
import { markdownToAdf } from "../jira/adf";
import type { IssueListSettings, JiraConfig } from "../types";

/** A checked new issue: the title as sent, the body after cleaning and cutting (null when blank), and a Jira issue type name. */
export interface CreateInput { title: string; body: string | null; type: string | null }

export interface CreateContext {
  runtime: IssueTrackerRuntime;
  /** Aborted when the time limit runs out; every request shares it. */
  signal: AbortSignal;
  jira: JiraConfig | undefined;
  settings: IssueListSettings;
  /** The github.com repository of the selected remote; read lazily so other trackers never need one. */
  githubRepository: () => Promise<GithubRepository>;
  input: CreateInput;
  /** Called just before the request that creates the issue, so a timeout after it says the issue may exist. */
  creating: () => void;
}

/** The new issue: its key as `__app-issue-update` takes it, its browser URL, and the Jira issue type used (null elsewhere). */
export interface CreatedIssue { key: string; url: string; type: string | null }

export type Creator = (ctx: CreateContext) => Promise<CreatedIssue>;

/** A create answer Timber cannot read: the tracker may have made the issue all the same. */
const unclear = (tracker: LinkedTracker) => new IssueReadFailure("failed",
  `${({ github: "GitHub", jira: "Jira", linear: "Linear" })[tracker]} answered the create in a way Timber could not read; the issue may or may not have been created.`);

const api = "https://api.github.com";

/** `POST /repos/<owner>/<repo>/issues` with the title and body. */
export const createGithub: Creator = async ctx => {
  const repo = await ctx.githubRepository();
  const token = await githubLogin(ctx.runtime, ctx.signal);
  ctx.creating();
  const response = await send("github", ctx.runtime, `${api}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/issues`, {
    method: "POST", headers: { ...githubHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({ title: ctx.input.title, ...(ctx.input.body === null ? {} : { body: ctx.input.body }) }),
  }, ctx.signal);
  const wording: WriteWording = {
    forbidden: "The GitHub login cannot create issues here; it needs write access to the selected remote's repository.",
    notFound: "GitHub has no repository at the selected remote, it is hidden from this login, or its issues are turned off.",
    rejected: "GitHub refused the new issue.",
  };
  const answer = z.object({ number: z.number().int().positive(), html_url: z.string().url() })
    .safeParse(await written("github", response, wording, true).catch(error => {
      if (response.ok) throw unclear("github");
      throw error;
    }));
  if (!answer.success) throw unclear("github");
  return { key: String(answer.data.number), url: answer.data.html_url, type: null };
};

const jiraProject = z.object({ issueTypes: z.array(z.object({ id: z.string().min(1), name: z.string(), subtask: z.boolean().optional() })) });

/**
 * Reads the issue types of `[jira].project` (`GET /rest/api/3/project/<key>`), picks `--type`
 * by name or else Task, else the first type that is not a subtask, and creates the issue
 * with the body as ADF (`POST /rest/api/3/issue`).
 */
export const createJira: Creator = async ctx => {
  const project = ctx.settings.jira.project;
  if (project === undefined) throw new NotConfigured("Creating a Jira issue needs [jira].project, the key of the project to create it in.");
  const login = await jiraLogin(ctx.jira, ctx.runtime, ctx.signal);
  const read = jiraProject.safeParse(await json("jira", await send("jira", ctx.runtime, `${login.apiRoot}/rest/api/3/project/${encodeURIComponent(project)}`, {
    method: "GET", headers: { Accept: "application/json", Authorization: login.authorization } }, ctx.signal), undefined, {
    forbidden: "The Jira login cannot read the project in [jira].project; check its access.",
    notFound: "Jira has no project with the key in [jira].project, or it is hidden from this login.",
  }));
  if (!read.success) throw unusable("jira");
  const standard = read.data.issueTypes.filter(type => type.subtask !== true);
  const type = ctx.input.type === null
    ? pickName(standard, "Task", type => type.name) ?? standard[0]
    : pickName(read.data.issueTypes, ctx.input.type, type => type.name);
  if (type === undefined) {
    throw new IssueReadFailure("failed", ctx.input.type === null
      ? "The Jira project in [jira].project has no issue type to create; nothing was created."
      : "The Jira project in [jira].project has no issue type with the --type name; nothing was created.");
  }
  ctx.creating();
  const response = await send("jira", ctx.runtime, `${login.apiRoot}/rest/api/3/issue`, {
    method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: login.authorization },
    body: JSON.stringify({ fields: { project: { key: project }, issuetype: { id: type.id }, summary: ctx.input.title,
      ...(ctx.input.body === null ? {} : { description: markdownToAdf(ctx.input.body) }) } }),
  }, ctx.signal);
  const answer = z.object({ key: z.string().regex(/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/u) })
    .safeParse(await written("jira", response, {
      forbidden: "The Jira login cannot create issues in [jira].project; it needs the Create Issues permission and a write scope.",
      notFound: "Jira has no project with the key in [jira].project, or it is hidden from this login.",
      rejected: "Jira refused the new issue; the issue type's create screen may need a field Timber does not set.",
    }, true).catch(error => {
      if (response.ok) throw unclear("jira");
      throw error;
    }));
  if (!answer.success) throw unclear("jira");
  return { key: answer.data.key, url: `${login.siteOrigin}/browse/${encodeURIComponent(answer.data.key)}`, type: type.name };
};

const linearForbidden = "The Linear login cannot create issues in [linear].team; check its Write permission and team access.";

async function linear(ctx: CreateContext, token: string, query: string, variables: Record<string, unknown>): Promise<unknown> {
  const response = await send("linear", ctx.runtime, "https://api.linear.app/graphql", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: token },
    body: JSON.stringify({ query, variables }),
  }, ctx.signal);
  // Linear reports some login problems as GraphQL errors with HTTP 400.
  const body = await json("linear", response, status => status === 400);
  throwLinearErrors(body, linearForbidden);
  if (!response.ok) throw unusable("linear");
  return body;
}

/** Finds the team with the key in `[linear].team`, then runs `issueCreate` with the title and Markdown body. */
export const createLinear: Creator = async ctx => {
  const team = ctx.settings.linear.team;
  if (team === undefined) throw new NotConfigured("Creating a Linear issue needs [linear].team, the key of the team to create it in.");
  const token = await linearLogin(ctx.runtime, ctx.signal);
  const found = z.object({ data: z.object({ teams: z.object({ nodes: z.array(z.object({ id: z.string().min(1) })) }) }) })
    .safeParse(await linear(ctx, token, `query TimberLinearCreateTeam($team: String!) {
  teams(first: 1, filter: { key: { eq: $team } }) { nodes { id } } }`, { team }));
  if (!found.success) throw unusable("linear");
  const teamId = found.data.data.teams.nodes[0]?.id;
  if (teamId === undefined) throw new IssueReadFailure("not-found", "Linear has no team with the key in [linear].team, or it is hidden from this login.");
  ctx.creating();
  let body: unknown;
  try {
    body = await linear(ctx, token, `mutation TimberLinearCreateIssue($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { identifier url } } }`,
    { input: { teamId, title: ctx.input.title, ...(ctx.input.body === null ? {} : { description: ctx.input.body }) } });
  } catch (error) {
    if (error instanceof IssueReadFailure && error.message === "Linear could not answer the issue query; try again later.") {
      throw new IssueReadFailure("failed", "Linear refused the new issue.");
    }
    throw error;
  }
  const answer = z.object({ data: z.object({ issueCreate: z.object({ success: z.boolean(),
    issue: z.object({ identifier: z.string().regex(/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/u), url: z.string().url() }).nullable().optional() }) }) }).safeParse(body);
  if (!answer.success) throw unclear("linear");
  const created = answer.data.data.issueCreate;
  if (!created.success) throw new IssueReadFailure("failed", "Linear refused the new issue.");
  if (!created.issue) throw unclear("linear");
  return { key: created.issue.identifier, url: created.issue.url, type: null };
};
