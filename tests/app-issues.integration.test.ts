import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";
import { snapshot } from "./helpers/snapshot";
import { currentIteration } from "../src/app-issues/github";
import { assignedJql } from "../src/app-issues/jira";
import { issueIdentity, readAppIssues } from "../src/app-issues/read";
import type { AppIssuesOptions, AppIssuesRecord, AppIssuesServices } from "../src/app-issues/read";
import { keyPrefix, searchWords } from "../src/app-issues/lists";
import type { Blocker } from "../src/app-issues/lists";
import { loadRepositoryConfig, parseConfigSource } from "../src/config";
import { resolveGithubRepository } from "../src/github/repository";
import { readIssueLink, writeIssueLink } from "../src/git/issue-link";
import type { IssueLink } from "../src/git/issue-link";
import { discoverRepository } from "../src/git/repository";
import { listWorktreeInventory, listWorktrees } from "../src/git/worktrees";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const githubToken = "ghp_SECRET_GITHUB_7c2f";
const linearToken = "lin_api_SECRET_LINEAR_41ab";
const jiraToken = "SECRET_JIRA_TOKEN_93de";
const jiraEmail = "secret.person@example.invalid";
const secrets = [githubToken, linearToken, jiraToken, jiraEmail, Buffer.from(`${jiraEmail}:${jiraToken}`).toString("base64")];

const links: Record<string, IssueLink> = {
  github: { tracker: "github", key: "42", url: "https://github.com/acme/widgets/issues/42" },
  jira: { tracker: "jira", key: "ENG-7", url: "https://acme.atlassian.net/browse/ENG-7" },
  linear: { tracker: "linear", key: "LIN-3", url: "https://linear.app/acme/issue/LIN-3/fix-the-thing" },
};

const settings = `default_tracker = "jira"
[jira]
site_url = "https://acme.atlassian.net"
board = 12
project = "ENG"
[github]
project = "acme/5"
[linear]
team = "LIN"
`;

interface Seen { requests: { url: string; init: RequestInit }[]; logins: number }
type Answer = (url: URL, init: RequestInit) => Response | Promise<Response>;
const fresh = (): Seen => ({ requests: [], logins: 0 });
const noFetch: Answer = () => { throw new Error("must not fetch"); };

/**
 * Linear blocker relations by issue key: an issue not named has none, null is left out of the answer,
 * and "fail" makes the whole read answer 500.
 */
type LinearRelations = Record<string, object[] | null | { pageInfo: object; nodes: object[] }> | "fail";

const linearRelation = (key: string, type = "unstarted", relation = "blocks") => ({ type: relation,
  issue: { identifier: key, title: `Title ${key}`, url: `https://linear.app/acme/issue/${key}/x`, state: { type } } });

/** Answers the Linear blockers query from `relations`. */
function linearBlockers(init: RequestInit, relations: LinearRelations): Response {
  const { query, variables } = graphqlBody(init);
  expect(query).not.toContain("mutation");
  if (relations === "fail") return new Response(null, { status: 500 });
  const ids = variables.ids as string[];
  expect(variables.first).toBe(ids.length);
  expect(ids.length).toBeLessThanOrEqual(25);
  const nodes = ids.flatMap(id => {
    const key = id.slice(3);
    const answer = key in relations ? relations[key]! : [];
    if (answer === null) return [];
    return [{ id, inverseRelations: Array.isArray(answer) ? { pageInfo: { hasNextPage: false }, nodes: answer } : answer }];
  });
  return Response.json({ data: { issues: { nodes } } });
}

/**
 * Real Git reads; trackers answer through `answer`, and every login read is counted. Linear's blockers
 * query is answered from `relations` instead, so the list mocks need not know it.
 */
function services(seen: Seen, home: string, answer: Answer, overrides: Partial<AppIssuesServices["trackers"]> = {},
  timeoutMs = 5_000, relations: LinearRelations = {}): AppIssuesServices {
  const env = { XDG_CONFIG_HOME: join(home, "config"), JIRA_EMAIL: jiraEmail, JIRA_API_TOKEN: jiraToken };
  return {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository, env),
    listWorktreeInventory: repository => listWorktreeInventory(repository),
    readIssueLink: (repository, tree) => readIssueLink(repository, tree),
    githubRepository: (repository, config) => resolveGithubRepository(repository, config),
    timeoutMs,
    now: () => new Date(2026, 10, 20, 12),
    trackers: {
      env,
      fetch: async (url, init) => {
        seen.requests.push({ url, init });
        if (url === "https://api.linear.app/graphql" && graphqlBody(init).query.startsWith("query TimberLinearBlockers(")) return linearBlockers(init, relations);
        return answer(new URL(url), init);
      },
      githubToken: async () => { seen.logins++; return githubToken; },
      linearToken: async () => { seen.logins++; return linearToken; },
      jiraCredentials: async () => { seen.logins++; return null; },
      ...overrides,
    },
  };
}

/** One linked worktree per tracker and an unlinked one, beside settings for every list. */
async function withFixture(run: (fixture: { primary: string; directory: string; paths: Record<string, string>; all: string[] }) => Promise<void>) {
  await withRepository(async (primary, directory) => {
    await git(primary, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    await writeFile(join(primary, ".timber.toml"), settings);
    await mkdir(join(directory, "config"));
    const paths: Record<string, string> = {};
    for (const name of ["github", "jira", "linear", "unlinked"]) {
      paths[name] = join(directory, `tree ${name}`);
      await git(primary, "worktree", "add", "-b", `feature/${name}`, paths[name]!);
    }
    const repository = await discoverRepository(primary);
    const trees = await listWorktrees(repository);
    for (const name of ["github", "jira", "linear"]) {
      await writeIssueLink(repository, trees.find(tree => tree.path === paths[name])!, links[name]!);
    }
    await writeFile(join(paths.github!, "untracked.txt"), "keep me\n");
    await run({ primary, directory, paths, all: [primary, ...Object.values(paths)] });
  });
}

const restIssue = (number: number, state = "open", repo = "acme/widgets", extra: object = {}) => ({ number, state,
  title: `Issue ${number}`, html_url: `https://github.com/${repo}/issues/${number}`, assignee: { login: "octo" }, labels: [{ name: "bug" }], ...extra });
const jiraIssue = (key: string, category = "new", name = "To Do") => ({ key,
  fields: { summary: `Title ${key}`, status: { name, statusCategory: { key: category } }, assignee: { displayName: "Ada" }, labels: ["backend"],
    issuelinks: [] } });
const linearNode = (key: string, type = "unstarted") => ({ id: `id-${key}`, identifier: key, url: `https://linear.app/acme/issue/${key}/x`,
  title: `Title ${key}`, state: { name: type === "started" ? "In Progress" : "Todo", type }, assignee: null,
  labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: "Bug" }] } });
const graphqlBody = (init: RequestInit) => JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };

const iterations = [
  { id: "past", title: "Sprint 1", startDate: "2026-11-02", duration: 14 },
  { id: "now", title: "Sprint 2", startDate: "2026-11-16", duration: 14 },
];
const githubPull = (number: number, extra: object = {}) => ({ number, url: `https://github.com/acme/widgets/pull/${number}`,
  state: "OPEN", isDraft: false, isCrossRepository: false, headRefName: `fix-${number}`, ...extra });

/**
 * Answers the linked pull requests query from `byIssue`, keyed by issue URL; an issue not named has none, null has no answer.
 * `blockersByIssue` sets each issue's blockedBy the same way, as a list of nodes or the whole connection.
 */
function githubLinks(init: RequestInit, byIssue: Record<string, object[] | null | { totalCount: number; nodes: object[] }> = {},
  blockersByIssue: Record<string, object[] | object> = {}): Response {
  const { query, variables } = graphqlBody(init);
  expect(query).toStartWith("query TimberIssuePullRequests(");
  expect(query).not.toContain("mutation");
  const data: Record<string, Record<string, unknown>> = {};
  for (const part of query.split(/ (?=r[0-9]+: repository\()/u).slice(1)) {
    const index = /^r([0-9]+)/u.exec(part)![1]!;
    const repo = `${variables[`o${index}`]}/${variables[`n${index}`]}`;
    const answers: Record<string, unknown> = {};
    for (const [, number] of part.matchAll(/i([0-9]+): issue\(number: \1\)/gu)) {
      const url = `https://github.com/${repo}/issues/${number}`;
      const nodes = url in byIssue ? byIssue[url]! : [];
      const blockers = blockersByIssue[url] ?? [];
      answers[`i${number}`] = nodes === null ? null
        : { closedByPullRequestsReferences: Array.isArray(nodes) ? { totalCount: nodes.length, nodes } : nodes,
          blockedBy: Array.isArray(blockers) ? { totalCount: blockers.length, nodes: blockers } : blockers };
    }
    data[`r${index}`] = answers;
  }
  return Response.json({ data });
}

const sprintPulls = {
  "https://github.com/acme/widgets/issues/42": [githubPull(50), githubPull(51, { state: "MERGED" }),
    githubPull(52, { isDraft: true, isCrossRepository: true, headRefName: "patch-1" })],
  "https://github.com/other/repo/issues/42": [githubPull(7, { url: "https://github.com/other/repo/pull/7" })],
};

const githubSprint: Answer = (url, init) => {
  if (url.href === "https://api.github.com/user") return Response.json({ login: "Octo" });
  expect(url.href).toBe("https://api.github.com/graphql");
  const { query, variables } = graphqlBody(init);
  if (query.includes("TimberIssuePullRequests")) return githubLinks(init, sprintPulls);
  expect(variables).toMatchObject({ owner: "acme", number: 5 });
  if (query.includes("TimberProjectIterations")) {
    return Response.json({ data: { repositoryOwner: { projectV2: { fields: { nodes: [{}, { name: "Iteration", configuration: { iterations } }] } } } } });
  }
  expect(variables.field).toBe("Iteration");
  expect(query).toContain('status: fieldValueByName(name: "Status")');
  // Issue 42 sits in a Status column; an item without one answers null, or {} for another field type.
  const status = (content: object | null) => content !== null && "number" in content && content.number === 42
    ? "url" in content && String(content.url).includes("other/repo") ? {} : { name: "In progress" } : null;
  const item = (iterationId: string | null, content: object | null) => ({ fieldValueByName: iterationId === null ? null : { iterationId },
    status: status(content), content });
  // Issue 42 has one label, 43 none, and the other repository's 42 more than were read.
  const labels = (number: number, repo: string) => repo !== "acme/widgets" ? { totalCount: 30, nodes: [{ name: "a" }] }
    : number === 42 ? { totalCount: 1, nodes: [{ name: "bot" }] } : { totalCount: 0, nodes: [] };
  const issue = (number: number, state: string, repo = "acme/widgets") => ({ number, url: `https://github.com/${repo}/issues/${number}`,
    title: `Issue ${number}`, state, assignees: { nodes: [{ login: "octo" }] }, labels: labels(number, repo) });
  if (variables.after === null) {
    return Response.json({ data: { repositoryOwner: { projectV2: { items: { pageInfo: { hasNextPage: true, endCursor: "c1" },
      nodes: [item("now", issue(42, "OPEN")), item("past", issue(41, "OPEN")), item("now", {}), item(null, issue(40, "OPEN"))] } } } } });
  }
  return Response.json({ data: { repositoryOwner: { projectV2: { items: { pageInfo: { hasNextPage: false, endCursor: null },
    nodes: [item("now", issue(43, "CLOSED")), item("now", issue(42, "OPEN", "other/repo"))] } } } } });
};

const bitbucketPull = (id: string, status = "OPEN") => ({ id, status, name: "Fix", url: `https://bitbucket.org/acme/widgets/pull-requests/${id}`,
  source: { branch: "ENG-7-fix", url: "https://bitbucket.org/acme/widgets/branch/ENG-7-fix" },
  destination: { branch: "main", url: "https://bitbucket.org/acme/widgets/branch/main" } });
const forkPull = { id: "#12", status: "OPEN", url: "https://github.com/acme/widgets/pull/12",
  source: { branch: "patch-1", url: "https://github.com/someone/widgets/tree/patch-1" },
  destination: { branch: "main", url: "https://github.com/acme/widgets/tree/main" } };

/** The development panel: `ids` maps keys with an open pull request to issue IDs, `panels` maps an issue ID to its sources. */
function jiraPanel(url: URL, ids: Record<string, string>, panels: Record<string, Record<string, object[]> | null>): Response | null {
  if (url.pathname === "/rest/api/3/search/jql" && url.searchParams.get("jql")!.includes("development")) {
    const keys = /^key in \((.*)\) AND development\[pullrequests\]\.open > 0$/u.exec(url.searchParams.get("jql")!)![1]!.split(", ");
    return Response.json({ issues: keys.filter(key => key in ids).map(key => ({ id: ids[key], key })) });
  }
  if (!url.pathname.startsWith("/rest/dev-status/latest/issue/")) return null;
  const panel = panels[url.searchParams.get("issueId")!];
  if (panel === null || panel === undefined) return new Response(null, { status: 500 });
  if (url.pathname.endsWith("/summary")) {
    return Response.json({ summary: { pullrequest: { overall: { count: 1 }, byInstanceType: Object.fromEntries(Object.keys(panel).map(type => [type, {}])) } } });
  }
  expect(url.pathname).toEndWith("/detail");
  expect(url.searchParams.get("dataType")).toBe("pullrequest");
  return Response.json({ errors: [], detail: [{ pullRequests: panel[url.searchParams.get("applicationType")!] }] });
}

const jiraSprint: Answer = url => {
  const panel = jiraPanel(url, { "ENG-7": "10007" }, { 10007: { bitbucket: [bitbucketPull("1633"), bitbucketPull("1600", "MERGED")], GitHub: [forkPull] } });
  if (panel !== null) return panel;
  if (url.pathname === "/rest/agile/1.0/board/12/sprint") {
    expect(url.searchParams.get("state")).toBe("active");
    return Response.json({ values: [{ id: 301, name: "ENG Sprint 9" }] });
  }
  expect(url.pathname).toBe("/rest/api/3/search/jql");
  expect(url.searchParams.get("jql")).toBe("sprint in (301) ORDER BY Rank ASC");
  if (!url.searchParams.has("nextPageToken")) {
    return Response.json({ issues: [jiraIssue("ENG-7", "indeterminate", "In Review"), jiraIssue("ENG-8")], nextPageToken: "p2" });
  }
  return Response.json({ issues: [jiraIssue("ENG-9", "done", "Done"), jiraIssue("ENG-10", "undefined", "Odd")] });
};

const linearPull = (number: number, extra: object = {}) => ({ url: `https://github.com/acme/widgets/pull/${number}`, metadata: {
  number, branch: `lin-${number}`, draft: false, status: "open", closedAt: null, mergedAt: null, ...extra } });

/**
 * Answers the Linear attachments query from `byIssue`, keyed by issue key: an issue not named has none,
 * null is left out of the answer, and an object sets the whole attachments connection.
 */
function linearLinks(init: RequestInit, byIssue: Record<string, object[] | null | { pageInfo: object; nodes: object[] }> = {}): Response {
  const { query, variables } = graphqlBody(init);
  expect(query).toStartWith("query TimberLinearPullRequests(");
  expect(query).not.toContain("mutation");
  const ids = variables.ids as string[];
  expect(variables.first).toBe(ids.length);
  const nodes = ids.flatMap(id => {
    const key = id.slice(3);
    const answer = key in byIssue ? byIssue[key]! : [];
    if (answer === null) return [];
    return [{ id, attachments: Array.isArray(answer) ? { pageInfo: { hasNextPage: false }, nodes: answer } : answer }];
  });
  return Response.json({ data: { issues: { nodes } } });
}

const linearCycle: Answer = (_url, init) => {
  const { query, variables } = graphqlBody(init);
  if (query.includes("TimberLinearPullRequests")) {
    return linearLinks(init, { "LIN-3": [linearPull(60, { draft: true, status: "draft" }), linearPull(61, { status: "merged", mergedAt: "2026-11-19T10:00:00.000Z" }),
      linearPull(62, { status: "closed", closedAt: "2026-11-19T10:00:00.000Z" }),
      // The GitHub integration also attaches issues; they are not pull requests.
      { url: "https://github.com/acme/widgets/issues/5", metadata: { number: 5 } }] });
  }
  expect(variables).toMatchObject({ team: "LIN" });
  return Response.json({ data: { teams: { nodes: [{ activeCycle: { name: null, number: 4, issues: {
    pageInfo: { hasNextPage: false, endCursor: null }, nodes: [linearNode("LIN-3", "started"), linearNode("LIN-4")] } } }] } } });
};

const run = (primary: string, query: string, text: string | undefined, options: AppIssuesOptions, service: AppIssuesServices) =>
  readAppIssues(primary, query, text, options, service);

const noSecrets = (record: AppIssuesRecord) => { for (const secret of secrets) expect(JSON.stringify(record)).not.toContain(secret); };

test("the current sprint of GitHub, Jira and Linear lists every issue, marks linked worktrees and changes nothing", async () => {
  await withFixture(async ({ primary, directory, paths, all }) => {
    // A branch named after an issue is not a link; only the tracker says which pull requests are.
    await git(primary, "branch", "GH-43-fix-it");
    await git(primary, "branch", "ENG-8-fix-it");
    const before = await snapshot(directory, all);
    const seen = fresh();
    const github = await run(primary, "sprint", undefined, { tracker: "github" }, services(seen, directory, githubSprint));
    const jira = await run(paths.unlinked!, "sprint", undefined, {}, services(seen, directory, jiraSprint));
    const linear = await run(primary, "sprint", undefined, { tracker: "linear" }, services(seen, directory, linearCycle));
    expect(await snapshot(directory, all)).toBe(before);

    expect(github).toMatchObject({ schemaVersion: 1, query: "sprint", tracker: "github", outcome: "found", reason: null, diagnostic: null,
      repository: { commonGitDir: join(primary, ".git"), primaryWorktreeRoot: primary, currentWorktreeRoot: primary },
      sprint: { name: "Sprint 2", source: "github-iteration" }, truncated: false });
    expect(github.issues).toEqual([
      { ...links.github!, title: "Issue 42", status: { name: "Open", category: "open" }, assignee: "octo",
        worktree: { path: paths.github!, branch: "feature/github" }, pullRequests: [
          // Merged pull requests are left out; a fork's draft keeps its own head branch.
          { number: 50, url: "https://github.com/acme/widgets/pull/50", branch: "fix-50", fromFork: false, draft: false },
          { number: 52, url: "https://github.com/acme/widgets/pull/52", branch: "patch-1", fromFork: true, draft: true }], assignedToMe: true,
        branch: "GH-42-issue-42", labels: ["bot"], projectStatus: "In progress", personFields: {}, blockedBy: [], blocked: false, milestone: null, priority: null },
      { tracker: "github", key: "43", url: "https://github.com/acme/widgets/issues/43", title: "Issue 43",
        status: { name: "Closed", category: "closed" }, assignee: "octo", worktree: null, pullRequests: [], assignedToMe: true,
        branch: "GH-43-issue-43", labels: [], projectStatus: null, personFields: {}, blockedBy: [], blocked: false, milestone: null, priority: null },
      // The same number in another repository is a different issue, so it has no worktree, and
      // timber new github:42 would look up acme/widgets#42 instead, so no branch is predicted.
      { tracker: "github", key: "42", url: "https://github.com/other/repo/issues/42", title: "Issue 42",
        status: { name: "Open", category: "open" }, assignee: "octo", worktree: null,
        pullRequests: [{ number: 7, url: "https://github.com/other/repo/pull/7", branch: "fix-7", fromFork: false, draft: false }], assignedToMe: true,
        // More labels than were read, so the list is unknown, and so is whether a blocked label is among them.
        branch: null, labels: null, projectStatus: null, personFields: {}, blockedBy: [], blocked: null, milestone: null, priority: null },
    ]);

    expect(jira).toMatchObject({ tracker: "jira", outcome: "found", sprint: { name: "ENG Sprint 9", source: "jira-board" }, truncated: false });
    expect(jira.issues.map(issue => [issue.key, issue.status.category, issue.worktree?.branch ?? null])).toEqual([
      ["ENG-7", "in-progress", "feature/jira"], ["ENG-8", "open", null], ["ENG-9", "closed", null], ["ENG-10", "open", null]]);
    expect(jira.issues[0]).toMatchObject({ url: "https://acme.atlassian.net/browse/ENG-7", title: "Title ENG-7", assignee: "Ada" });
    // The branch is predicted even when a worktree is linked or the issue is done.
    expect(jira.issues.map(issue => issue.branch)).toEqual(["ENG-7-title-eng-7", "ENG-8-title-eng-8", "ENG-9-title-eng-9", "ENG-10-title-eng-10"]);
    expect(jira.issues.map(issue => issue.labels)).toEqual([["backend"], ["backend"], ["backend"], ["backend"]]);
    // Jira's column is status.name; projectStatus is GitHub's alone.
    expect(jira.issues.map(issue => [issue.projectStatus, issue.personFields])).toEqual(Array(4).fill([null, {}]));
    // Jira has no draft flag; a fork is a source branch in another repository than the destination.
    expect(jira.issues.map(issue => issue.pullRequests)).toEqual([[
      { number: 1633, url: "https://bitbucket.org/acme/widgets/pull-requests/1633", branch: "ENG-7-fix", fromFork: false, draft: null },
      { number: 12, url: "https://github.com/acme/widgets/pull/12", branch: "patch-1", fromFork: true, draft: null }], [], [], []]);

    expect(linear).toMatchObject({ tracker: "linear", outcome: "found", sprint: { name: "Cycle 4", source: "linear-cycle" } });
    expect(linear.issues.map(issue => [issue.key, issue.status.category, issue.worktree?.path ?? null, issue.pullRequests])).toEqual([
      // Merged and closed pull requests are left out; Linear does not say whether a head is a fork.
      ["LIN-3", "in-progress", paths.linear!, [{ number: 60, url: "https://github.com/acme/widgets/pull/60", branch: "lin-60", fromFork: null, draft: true }]],
      ["LIN-4", "open", null, []]]);
    expect(linear.issues.map(issue => issue.branch)).toEqual(["LIN-3-title-lin-3", "LIN-4-title-lin-4"]);
    expect(linear.issues.map(issue => issue.labels)).toEqual([["Bug"], ["Bug"]]);
    expect(linear.issues.map(issue => [issue.projectStatus, issue.personFields])).toEqual(Array(2).fill([null, {}]));

    const methods = seen.requests.map(request => `${request.init.method} ${new URL(request.url).host}`);
    // The signed-in login is read once, after the list, because its issues have assignees.
    expect(methods).toEqual(["POST api.github.com", "POST api.github.com", "POST api.github.com", "GET api.github.com", "POST api.github.com",
      ...Array<string>(7).fill("GET acme.atlassian.net"), "POST api.linear.app", "POST api.linear.app", "POST api.linear.app"]);
    for (const record of [github, jira, linear]) noSecrets(record);
  });
});

test("a failure to read pull request links blanks only those links and keeps the list", async () => {
  await withFixture(async ({ primary, directory, all }) => {
    const before = await snapshot(directory, all);
    const listing = [restIssue(42), restIssue(43), restIssue(44), restIssue(45)];
    const github = (links: (init: RequestInit) => Response | Promise<Response>, timeoutMs?: number) =>
      run(primary, "open", undefined, { tracker: "github" }, services(fresh(), directory, (url, init) =>
        url.pathname === "/graphql" ? links(init) : Response.json(listing), {}, timeoutMs));

    const failures: [string, AppIssuesRecord][] = [
      ["HTTP error", await github(() => new Response(`no ${githubToken}`, { status: 502 }))],
      ["login rejected", await github(() => new Response(null, { status: 401 }))],
      ["unreadable", await github(() => Response.json({ data: null, errors: [{ type: "RATE_LIMITED" }] }))],
      ["unreachable", await github(() => { throw new TypeError("connect failed"); })],
    ];
    for (const [name, record] of failures) {
      expect({ name, record }).toMatchObject({ name, record: { outcome: "found", reason: null, diagnostic: null } });
      expect(record.issues.map(issue => [issue.key, issue.pullRequests])).toEqual([["42", null], ["43", null], ["44", null], ["45", null]]);
      noSecrets(record);
    }

    const started = Date.now();
    const late = await github(() => new Promise<Response>(() => {}), 300);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(late).toMatchObject({ outcome: "found", reason: null });
    expect(late.issues.every(issue => issue.pullRequests === null)).toBeTrue();

    // One issue GitHub cannot answer for, one with more links than were read, and one with an address that is not a pull request.
    const partial = await github(init => githubLinks(init, { "https://github.com/acme/widgets/issues/43": null,
      "https://github.com/acme/widgets/issues/44": { totalCount: 21, nodes: [githubPull(1)] },
      "https://github.com/acme/widgets/issues/45": [githubPull(2, { url: "https://example.invalid/acme/widgets/pull/2" })] }));
    expect(partial.issues.map(issue => [issue.key, issue.pullRequests])).toEqual([["42", []], ["43", null], ["44", null], ["45", null]]);
    expect(await snapshot(directory, all)).toBe(before);

    const linearListing = Response.json({ data: { issues: { pageInfo: { hasNextPage: false },
      nodes: [linearNode("LIN-3"), linearNode("LIN-4"), linearNode("LIN-5"), linearNode("LIN-6")] } } });
    const linear = (links: (init: RequestInit) => Response | Promise<Response>, timeoutMs?: number) =>
      run(primary, "open", undefined, { tracker: "linear" }, services(fresh(), directory, (_url, init) =>
        graphqlBody(init).query.includes("TimberLinearPullRequests") ? links(init) : linearListing.clone(), {}, timeoutMs));
    const linearFailures: [string, AppIssuesRecord][] = [
      ["HTTP error", await linear(() => new Response(`no ${linearToken}`, { status: 502 }))],
      ["login rejected", await linear(() => Response.json({ errors: [{ extensions: { code: "AUTHENTICATION_ERROR" } }] }, { status: 400 }))],
      ["unreadable", await linear(() => Response.json({ data: { issues: null } }))],
      ["unreachable", await linear(() => { throw new TypeError("connect failed"); })],
      ["late", await linear(() => new Promise<Response>(() => {}), 300)],
    ];
    for (const [name, record] of linearFailures) {
      expect({ name, record }).toMatchObject({ name, record: { outcome: "found", reason: null, diagnostic: null } });
      expect(record.issues.map(issue => [issue.key, issue.pullRequests])).toEqual([["LIN-3", null], ["LIN-4", null], ["LIN-5", null], ["LIN-6", null]]);
      noSecrets(record);
    }
    // One issue Linear leaves out, one with more attachments than were read, and one pull request whose details are unreadable.
    const linearPartial = await linear(init => linearLinks(init, { "LIN-4": null,
      "LIN-5": { pageInfo: { hasNextPage: true }, nodes: [linearPull(1)] }, "LIN-6": [linearPull(2, { branch: "" })] }));
    expect(linearPartial.issues.map(issue => [issue.key, issue.pullRequests])).toEqual([["LIN-3", []], ["LIN-4", null], ["LIN-5", null], ["LIN-6", null]]);
    expect(await snapshot(directory, all)).toBe(before);

    await writeFile(join(primary, ".timber.toml"), `[jira]\nsite_url = "https://acme.atlassian.net"\nproject = "ENG"\n`);
    const configured = await snapshot(directory, all);
    const jira = (answer: Answer) => run(primary, "open", undefined, { tracker: "jira" }, services(fresh(), directory, (url, init) => {
      if (url.pathname === "/rest/api/3/search/jql" && !url.searchParams.get("jql")!.includes("development")) {
        return Response.json({ issues: [jiraIssue("ENG-7"), jiraIssue("ENG-8"), jiraIssue("ENG-9")] });
      }
      return answer(url, init);
    }));
    // A panel that fails, and one with a pull request Timber cannot read, blank only their own issue.
    const panels = await jira(url => jiraPanel(url, { "ENG-7": "7", "ENG-8": "8", "ENG-9": "9" },
      { 7: { bitbucket: [bitbucketPull("1")] }, 8: null, 9: { bitbucket: [{ ...bitbucketPull("x"), url: "http://bitbucket.org/acme/widgets/pull-requests/x" }] } })!);
    expect(panels).toMatchObject({ outcome: "found", reason: null });
    expect(panels.issues.map(issue => [issue.key, issue.pullRequests?.map(pull => pull.number) ?? null]))
      .toEqual([["ENG-7", [1]], ["ENG-8", null], ["ENG-9", null]]);
    // A panel with no open pull request contradicts the search, so it is unknown rather than empty.
    const empty = await jira(url => jiraPanel(url, { "ENG-7": "7" }, { 7: { bitbucket: [bitbucketPull("1", "MERGED")] } })!);
    expect(empty.issues.map(issue => issue.pullRequests)).toEqual([null, [], []]);
    // Running out of time keeps the links already read; only unread panels are unknown.
    const slow = await run(primary, "open", undefined, { tracker: "jira" }, services(fresh(), directory, url => {
      if (url.pathname === "/rest/api/3/search/jql" && !url.searchParams.get("jql")!.includes("development")) {
        return Response.json({ issues: [jiraIssue("ENG-7"), jiraIssue("ENG-8"), jiraIssue("ENG-9")] });
      }
      if (url.searchParams.get("issueId") === "8") return new Promise<Response>(() => {});
      return jiraPanel(url, { "ENG-7": "7", "ENG-8": "8" }, { 7: { bitbucket: [bitbucketPull("1")] } })!;
    }, {}, 400));
    expect(slow).toMatchObject({ outcome: "found", reason: null });
    expect(slow.issues.map(issue => issue.pullRequests?.length ?? null)).toEqual([1, null, 0]);
    // A site that cannot search development fields leaves every link unknown.
    const rejected = await jira(() => new Response(null, { status: 400 }));
    expect(rejected).toMatchObject({ outcome: "found", reason: null });
    expect(rejected.issues.map(issue => issue.pullRequests)).toEqual([null, null, null]);
    expect(await snapshot(directory, all)).toBe(configured);
  });
});

test("a sprint of hundreds of issues reads its links in a few batched, read-only requests", async () => {
  await withFixture(async ({ primary, directory }) => {
    await writeFile(join(primary, ".timber.toml"), `[jira]\nsite_url = "https://acme.atlassian.net"\nsprint_jql = "labels = now"\n[github]\nmilestone = "v2"\n[linear]\nteam = "LIN"\n`);
    const seen = fresh();
    const page = (start: number, count: number) => Array.from({ length: count }, (_, index) => restIssue(start + index));
    const github = await run(primary, "sprint", undefined, { tracker: "github" }, services(seen, directory, (url, init) => {
      if (url.pathname === "/graphql") return githubLinks(init, { "https://github.com/acme/widgets/issues/250": [githubPull(900)] });
      if (url.pathname.endsWith("/milestones")) return Response.json([{ number: 7, title: "v2" }]);
      const number = Number(url.searchParams.get("page") ?? "1");
      const next = `<https://api.github.com/repos/acme/widgets/issues?milestone=7&state=open&per_page=100&page=${number + 1}>; rel="next"`;
      return Response.json(page((number - 1) * 100 + 1, number < 3 ? 100 : 50), number < 3 ? { headers: { link: next } } : {});
    }));
    expect(github.issues).toHaveLength(250);
    expect(github.issues.at(-1)!.pullRequests).toEqual([
      { number: 900, url: "https://github.com/acme/widgets/pull/900", branch: "fix-900", fromFork: false, draft: false }]);
    expect(github.issues.slice(0, -1).every(issue => Array.isArray(issue.pullRequests) && issue.pullRequests.length === 0)).toBeTrue();
    const queries = seen.requests.filter(request => request.init.method === "POST");
    expect(queries).toHaveLength(3);
    for (const request of seen.requests) expect(["GET", "POST"]).toContain(request.init.method!);
    expect(queries.map(request => graphqlBody(request.init).query.match(/: issue\(/gu)!.length)).toEqual([100, 100, 50]);

    // Every issue has an open pull request; panels are read a bounded few at a time.
    const keys = Array.from({ length: 150 }, (_, index) => `ENG-${index + 1}`);
    let inFlight = 0;
    let most = 0;
    const jiraSeen = fresh();
    const jira = await run(primary, "sprint", undefined, { tracker: "jira" }, services(jiraSeen, directory, async url => {
      if (url.searchParams.get("jql") === "labels = now") return Response.json({ issues: keys.map(key => jiraIssue(key)) });
      inFlight++;
      most = Math.max(most, inFlight);
      await Bun.sleep(1);
      inFlight--;
      return jiraPanel(url, Object.fromEntries(keys.map(key => [key, key.slice(4)])),
        Object.fromEntries(keys.map(key => [key.slice(4), { bitbucket: [bitbucketPull(key.slice(4))] }])))!;
    }));
    expect(jira.issues).toHaveLength(150);
    expect(jira.issues.every(issue => issue.pullRequests?.length === 1)).toBeTrue();
    expect(most).toBeLessThanOrEqual(10);
    expect(jiraSeen.requests.every(request => request.init.method === "GET")).toBeTrue();
    // One list search, two link searches of at most 100 keys, then a summary and a detail per issue.
    expect(jiraSeen.requests).toHaveLength(1 + 2 + 150 * 2);

    // A Linear cycle reads its pages, then one attachments query per 100 issues.
    const linearSeen = fresh();
    const cycleKeys = Array.from({ length: 150 }, (_, index) => `LIN-${index + 1}`);
    const linear = await run(primary, "sprint", undefined, { tracker: "linear" }, services(linearSeen, directory, (_url, init) => {
      const { query, variables } = graphqlBody(init);
      if (query.includes("TimberLinearPullRequests")) return linearLinks(init, { "LIN-150": [linearPull(901)] });
      const second = variables.after === "p2";
      return Response.json({ data: { teams: { nodes: [{ activeCycle: { name: "Now", number: 9, issues: {
        pageInfo: { hasNextPage: !second, endCursor: second ? null : "p2" },
        nodes: cycleKeys.slice(second ? 100 : 0, second ? 150 : 100).map(key => linearNode(key)) } } }] } } });
    }));
    expect(linear.issues).toHaveLength(150);
    expect(linear.issues.at(-1)!.pullRequests).toEqual([
      { number: 901, url: "https://github.com/acme/widgets/pull/901", branch: "lin-901", fromFork: null, draft: false }]);
    expect(linear.issues.slice(0, -1).every(issue => issue.pullRequests?.length === 0)).toBeTrue();
    const linkQueries = linearSeen.requests.map(request => graphqlBody(request.init)).filter(body => body.query.includes("TimberLinearPullRequests"));
    expect(linkQueries.map(body => (body.variables.ids as string[]).length)).toEqual([100, 50]);
    // Blockers are read 25 issues per query, since Linear counts each relation toward the query's cost.
    const blockerQueries = linearSeen.requests.map(request => graphqlBody(request.init)).filter(body => body.query.includes("TimberLinearBlockers"));
    expect(blockerQueries.map(body => (body.variables.ids as string[]).length)).toEqual(Array(6).fill(25));
    expect(linear.issues.every(issue => issue.blockedBy?.length === 0 && issue.blocked === false)).toBeTrue();
    expect(linearSeen.requests).toHaveLength(2 + 2 + 6);
  });
});

test("a GitHub milestone and a saved Jira query stand in for a sprint", async () => {
  await withFixture(async ({ primary, directory }) => {
    await writeFile(join(primary, ".timber.toml"), `[jira]\nsite_url = "https://acme.atlassian.net"\nsprint_jql = "labels = now"\n[github]\nmilestone = "v2"\n`);
    const github = await run(primary, "sprint", undefined, { tracker: "github" }, services(fresh(), directory, url => {
      if (url.pathname.endsWith("/milestones")) return Response.json([{ number: 1, title: "v1" }, { number: 7, title: "v2" }]);
      expect(url.pathname).toBe("/repos/acme/widgets/issues");
      expect(url.searchParams.get("milestone")).toBe("7");
      expect(url.searchParams.get("state")).toBe("open");
      return Response.json([restIssue(42), restIssue(44, "open", "acme/widgets", { pull_request: {} })]);
    }));
    expect(github).toMatchObject({ outcome: "found", sprint: { name: "v2", source: "github-milestone" }, truncated: false });
    expect(github.issues.map(issue => [issue.key, issue.worktree !== null])).toEqual([["42", true]]);

    const jira = await run(primary, "sprint", undefined, { tracker: "jira" }, services(fresh(), directory, url => {
      expect(url.searchParams.get("jql")).toBe("labels = now");
      return Response.json({ issues: [jiraIssue("ENG-1")] });
    }));
    expect(jira).toMatchObject({ outcome: "found", sprint: { name: null, source: "jira-jql" } });
    expect(jira.issues).toHaveLength(1);

    const missing = await run(primary, "sprint", undefined, { tracker: "github" }, services(fresh(), directory, () => Response.json([{ number: 1, title: "v1" }])));
    expect(missing).toMatchObject({ outcome: "failed", reason: "not-found", issues: [] });
    expect(missing.diagnostic).toContain("v2");
  });
});

test("a configured tracker with no current sprint reports none", async () => {
  await withFixture(async ({ primary, directory }) => {
    const github = await run(primary, "sprint", undefined, { tracker: "github" }, services(fresh(), directory, () => Response.json({ data: {
      repositoryOwner: { projectV2: { fields: { nodes: [{ name: "Iteration", configuration: { iterations: [iterations[0]] } }] } } } } })));
    const jira = await run(primary, "sprint", undefined, {}, services(fresh(), directory, () => Response.json({ values: [] })));
    const linear = await run(primary, "sprint", undefined, { tracker: "linear" }, services(fresh(), directory, () =>
      Response.json({ data: { teams: { nodes: [{ activeCycle: null }] } } })));
    for (const record of [github, jira, linear]) {
      expect(record).toMatchObject({ outcome: "none", sprint: null, issues: [], reason: null, diagnostic: null });
    }
  });
});

test("sprint --assigned lists only my issues in every status, filtered by the tracker", async () => {
  await withFixture(async ({ primary, directory }) => {
    const mine = { assigned: true };

    // Jira board: the active sprint query also names the signed-in user, and /myself is never read.
    const jiraSeen = fresh();
    const board = await run(primary, "sprint", undefined, mine, services(jiraSeen, directory, url => {
      const panel = jiraPanel(url, {}, {});
      if (panel !== null) return panel;
      if (url.pathname === "/rest/agile/1.0/board/12/sprint") return Response.json({ values: [{ id: 301, name: "ENG Sprint 9" }] });
      expect(url.pathname).toBe("/rest/api/3/search/jql");
      expect(url.searchParams.get("jql")).toBe("sprint in (301) AND assignee = currentUser() ORDER BY Rank ASC");
      return Response.json({ issues: [jiraIssue("ENG-7", "indeterminate", "In Review"), jiraIssue("ENG-9", "done", "Done")] });
    }));
    expect(board).toMatchObject({ query: "sprint", tracker: "jira", outcome: "found", sprint: { name: "ENG Sprint 9", source: "jira-board" }, truncated: false });
    expect(board.issues.map(issue => [issue.key, issue.status.category, issue.assignedToMe])).toEqual([["ENG-7", "in-progress", true], ["ENG-9", "closed", true]]);
    expect(jiraSeen.requests.some(request => request.url.includes("/myself"))).toBeFalse();

    // A saved Jira query keeps its own order last; ORDER BY inside quotes is text.
    await writeFile(join(primary, ".timber.toml"), `[jira]\nsite_url = "https://acme.atlassian.net"\nsprint_jql = "labels = now OR summary ~ \\"order by\\" order\\n  by Rank"\n`);
    const saved = await run(primary, "sprint", undefined, { tracker: "jira", ...mine }, services(fresh(), directory, url => {
      const panel = jiraPanel(url, {}, {});
      if (panel !== null) return panel;
      expect(url.searchParams.get("jql")).toBe(`(labels = now OR summary ~ "order by") AND assignee = currentUser() order\n  by Rank`);
      return Response.json({ issues: [jiraIssue("ENG-1")] });
    }));
    expect(saved).toMatchObject({ outcome: "found", sprint: { name: null, source: "jira-jql" } });
    expect(saved.issues.map(issue => issue.assignedToMe)).toEqual([true]);

    // GitHub milestone: open issues of the milestone assigned to the login.
    await writeFile(join(primary, ".timber.toml"), `[github]\nmilestone = "v2"\n`);
    const milestoneSeen = fresh();
    const milestone = await run(primary, "sprint", undefined, { tracker: "github", ...mine }, services(milestoneSeen, directory, (url, init) => {
      if (url.pathname === "/graphql") return githubLinks(init);
      if (url.pathname === "/user") return Response.json({ login: "Octo" });
      if (url.pathname.endsWith("/milestones")) return Response.json([{ number: 7, title: "v2" }]);
      expect(url.pathname).toBe("/repos/acme/widgets/issues");
      expect(Object.fromEntries(url.searchParams)).toEqual({ milestone: "7", state: "open", assignee: "Octo", per_page: "100" });
      return Response.json([restIssue(42)]);
    }));
    expect(milestone).toMatchObject({ outcome: "found", sprint: { name: "v2", source: "github-milestone" } });
    expect(milestone.issues.map(issue => [issue.key, issue.assignedToMe])).toEqual([["42", true]]);
    // The login is read once, after the milestone is found.
    expect(milestoneSeen.requests.map(request => new URL(request.url).pathname)).toEqual(
      ["/repos/acme/widgets/milestones", "/user", "/repos/acme/widgets/issues", "/graphql"]);

    // GitHub iteration: only items assigned to the login, compared without case, open or closed.
    await writeFile(join(primary, ".timber.toml"), settings);
    const iteration = await run(primary, "sprint", undefined, { tracker: "github", ...mine }, services(fresh(), directory, (url, init) => {
      if (url.pathname === "/user") return Response.json({ login: "ME" });
      const { query, variables } = graphqlBody(init);
      if (query.includes("TimberIssuePullRequests")) return githubLinks(init);
      if (query.includes("TimberProjectIterations")) {
        return Response.json({ data: { repositoryOwner: { projectV2: { fields: { nodes: [{ name: "Iteration", configuration: { iterations } }] } } } } });
      }
      expect(variables.after).toBeNull();
      const item = (number: number, state: string, logins: string[]) => ({ fieldValueByName: { iterationId: "now" }, content: { number,
        url: `https://github.com/acme/widgets/issues/${number}`, title: `Issue ${number}`, state, assignees: { nodes: logins.map(login => ({ login })) } } });
      return Response.json({ data: { repositoryOwner: { projectV2: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
        item(1, "OPEN", ["someone", "me"]), item(2, "OPEN", ["someone"]), item(3, "CLOSED", ["Me"]), item(4, "OPEN", [])] } } } } });
    }));
    expect(iteration).toMatchObject({ outcome: "found", sprint: { name: "Sprint 2", source: "github-iteration" }, truncated: false });
    expect(iteration.issues.map(issue => [issue.key, issue.status.category, issue.assignedToMe])).toEqual([["1", "open", true], ["3", "closed", true]]);

    // Linear: the active cycle filtered to the viewer.
    const linear = await run(primary, "sprint", undefined, { tracker: "linear", ...mine }, services(fresh(), directory, (_url, init) => {
      const { query, variables } = graphqlBody(init);
      if (query.includes("TimberLinearPullRequests")) return linearLinks(init);
      expect(query).toContain("issues(first: 100, after: $after, filter: $filter)");
      expect(variables.filter).toEqual({ assignee: { isMe: { eq: true } } });
      return Response.json({ data: { teams: { nodes: [{ activeCycle: { name: "Week 4", number: 4, issues: {
        pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
          { ...linearNode("LIN-3", "started"), assignee: { displayName: "Me", isMe: true } },
          { ...linearNode("LIN-5", "completed"), assignee: { displayName: "Me", isMe: true } }] } } }] } } });
    }));
    expect(linear).toMatchObject({ outcome: "found", sprint: { name: "Week 4", source: "linear-cycle" } });
    expect(linear.issues.map(issue => [issue.key, issue.status.category, issue.assignedToMe])).toEqual([["LIN-3", "in-progress", true], ["LIN-5", "closed", true]]);

    // Without --assigned, no query names the user.
    const plain = await run(primary, "sprint", undefined, { tracker: "linear" }, services(fresh(), directory, (url, init) => {
      expect(graphqlBody(init).query).not.toContain("isMe: { eq: true }");
      if (graphqlBody(init).query.includes("TimberLinearCycle")) expect(graphqlBody(init).variables.filter).toBeUndefined();
      return linearCycle(url, init);
    }));
    expect(plain.issues.map(issue => issue.key)).toEqual(["LIN-3", "LIN-4"]);
    await writeFile(join(primary, ".timber.toml"), `[github]\nmilestone = "v2"\n`);
    const plainMilestone = await run(primary, "sprint", undefined, { tracker: "github" }, services(fresh(), directory, (url, init) => {
      if (url.pathname === "/graphql") return githubLinks(init);
      if (url.pathname === "/user") return Response.json({ login: "Octo" });
      if (url.pathname.endsWith("/milestones")) return Response.json([{ number: 7, title: "v2" }]);
      expect(url.searchParams.has("assignee")).toBeFalse();
      return Response.json([restIssue(42)]);
    }));
    expect(plainMilestone.issues.map(issue => issue.key)).toEqual(["42"]);
  });
});

test("sprint --assigned reports no current sprint, sign-in and login failures as sprint does", async () => {
  await withFixture(async ({ primary, directory }) => {
    const mine = { assigned: true };
    const githubSeen = fresh();
    const github = await run(primary, "sprint", undefined, { tracker: "github", ...mine }, services(githubSeen, directory, () => Response.json({ data: {
      repositoryOwner: { projectV2: { fields: { nodes: [{ name: "Iteration", configuration: { iterations: [iterations[0]] } }] } } } } })));
    const jira = await run(primary, "sprint", undefined, mine, services(fresh(), directory, () => Response.json({ values: [] })));
    const linear = await run(primary, "sprint", undefined, { tracker: "linear", ...mine }, services(fresh(), directory, () =>
      Response.json({ data: { teams: { nodes: [{ activeCycle: null }] } } })));
    for (const record of [github, jira, linear]) {
      expect(record).toMatchObject({ query: "sprint", outcome: "none", sprint: null, issues: [], reason: null, diagnostic: null });
    }
    // No current iteration: the login is never read.
    expect(githubSeen.requests.map(request => new URL(request.url).pathname)).toEqual(["/graphql"]);

    const signedOut = await run(primary, "sprint", undefined, { tracker: "github", ...mine }, services(fresh(), directory, noFetch,
      { githubToken: async () => { throw new Error("gh is signed out"); } }));
    expect(signedOut).toMatchObject({ outcome: "failed", reason: "sign-in-needed", issues: [] });

    // With nothing to filter by, a login that cannot be read fails the list instead of listing everyone's issues.
    const noUser = await run(primary, "sprint", undefined, { tracker: "github", ...mine }, services(fresh(), directory, (url, init) => {
      if (url.pathname === "/user") return new Response(null, { status: 403 });
      const { query } = graphqlBody(init);
      if (query.includes("TimberProjectIterations")) {
        return Response.json({ data: { repositoryOwner: { projectV2: { fields: { nodes: [{ name: "Iteration", configuration: { iterations } }] } } } } });
      }
      throw new Error("must not list items without the login");
    }));
    expect(noUser).toMatchObject({ outcome: "failed", reason: "forbidden", issues: [], sprint: null });
    expect(noUser.diagnostic).toContain("its own account");

    const jiraSignedOut = await run(primary, "sprint", undefined, mine, services(fresh(), directory, () => new Response(null, { status: 401 })));
    expect(jiraSignedOut).toMatchObject({ outcome: "failed", reason: "sign-in-needed", issues: [] });
    const linearSignedOut = await run(primary, "sprint", undefined, { tracker: "linear", ...mine }, services(fresh(), directory, noFetch,
      { linearToken: async () => { throw new Error("Linear credentials are missing."); } }));
    expect(linearSignedOut).toMatchObject({ outcome: "failed", reason: "sign-in-needed", issues: [] });

    // A missing milestone answers before the login is read.
    await writeFile(join(primary, ".timber.toml"), `[jira]\nsite_url = "https://acme.atlassian.net"\nsprint_jql = "labels = now"\n[github]\nmilestone = "v2"\n`);
    const milestoneSeen = fresh();
    const missing = await run(primary, "sprint", undefined, { tracker: "github", ...mine }, services(milestoneSeen, directory,
      () => Response.json([{ number: 1, title: "v1" }])));
    expect(missing).toMatchObject({ outcome: "failed", reason: "not-found" });
    expect(milestoneSeen.requests.map(request => new URL(request.url).pathname)).toEqual(["/repos/acme/widgets/milestones"]);

    // A rejected saved query reports as for sprint.
    const rejected = await run(primary, "sprint", undefined, { tracker: "jira", ...mine }, services(fresh(), directory, () => new Response(null, { status: 400 })));
    expect(rejected).toMatchObject({ outcome: "failed", reason: "failed" });
    expect(rejected.diagnostic).toContain("[jira].sprint_jql");
  });
});

test("a saved Jira query gains the assignee before its ORDER BY clause", () => {
  expect(assignedJql("labels = now")).toBe("(labels = now) AND assignee = currentUser()");
  expect(assignedJql("a = 1 OR b = 2 ORDER BY Rank ASC")).toBe("(a = 1 OR b = 2) AND assignee = currentUser() ORDER BY Rank ASC");
  expect(assignedJql("project = ENG order   by created")).toBe("(project = ENG) AND assignee = currentUser() order   by created");
  expect(assignedJql("ORDER BY created DESC")).toBe("assignee = currentUser() ORDER BY created DESC");
  expect(assignedJql(`summary ~ 'it\\'s order by' AND text ~ "order by"`)).toBe(`(summary ~ 'it\\'s order by' AND text ~ "order by") AND assignee = currentUser()`);
  // A word that only contains "order" is not the clause.
  expect(assignedJql("labels = reorder")).toBe("(labels = reorder) AND assignee = currentUser()");
});

test("the current iteration is the one whose dates include today, end date exclusive", () => {
  const at = (day: number) => new Date(2026, 10, day, 23, 59);
  expect(currentIteration(iterations, at(15))?.id).toBe("past");
  expect(currentIteration(iterations, at(16))?.id).toBe("now");
  expect(currentIteration(iterations, at(29))?.id).toBe("now");
  expect(currentIteration(iterations, at(30))).toBeUndefined();
});

test("assigned and open issues respect the limit and report truncation", async () => {
  await withFixture(async ({ primary, directory }) => {
    const seen = fresh();
    const github = await run(primary, "assigned", undefined, { tracker: "github", limit: "2" }, services(seen, directory, url => {
      if (url.pathname === "/user") return Response.json({ login: "octo" });
      expect(url.searchParams.get("assignee")).toBe("octo");
      expect(url.searchParams.get("state")).toBe("open");
      return Response.json([restIssue(42), restIssue(45, "open", "acme/widgets", { pull_request: {} }), restIssue(46), restIssue(47)]);
    }));
    expect(github).toMatchObject({ outcome: "found", sprint: null, truncated: true });
    expect(github.issues.map(issue => [issue.key, issue.branch])).toEqual([["42", "GH-42-issue-42"], ["46", "GH-46-issue-46"]]);

    const githubOpen = await run(primary, "open", undefined, { tracker: "github" }, services(fresh(), directory, url => {
      expect(url.search).toContain("sort=created");
      expect(url.search).toContain("direction=desc");
      if (url.searchParams.has("page")) return Response.json([restIssue(1)]);
      return Response.json([restIssue(2)], { headers: { link: '<https://api.github.com/repos/acme/widgets/issues?state=open&sort=created&direction=desc&page=2>; rel="next"' } });
    }));
    expect(githubOpen.issues.map(issue => issue.key)).toEqual(["2", "1"]);
    expect(githubOpen.truncated).toBeFalse();

    const jira = await run(primary, "assigned", undefined, {}, services(fresh(), directory, url => {
      expect(url.searchParams.get("jql")).toBe('project = "ENG" AND assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC');
      return Response.json({ issues: [jiraIssue("ENG-7")] });
    }));
    expect(jira.issues.map(issue => [issue.key, issue.worktree !== null])).toEqual([["ENG-7", true]]);
    const jiraOpen = await run(primary, "open", undefined, { limit: "1" }, services(fresh(), directory, url => {
      expect(url.searchParams.get("jql")).toBe('project = "ENG" AND statusCategory != Done ORDER BY created DESC');
      expect(url.searchParams.get("maxResults")).toBe("2");
      return Response.json({ issues: [jiraIssue("ENG-9"), jiraIssue("ENG-8")], nextPageToken: "more" });
    }));
    expect(jiraOpen).toMatchObject({ outcome: "found", truncated: true });
    expect(jiraOpen.issues.map(issue => issue.key)).toEqual(["ENG-9"]);

    for (const query of ["assigned", "open"]) {
      const linear = await run(primary, query, undefined, { tracker: "linear", limit: "5" }, services(fresh(), directory, (_url, init) => {
        const { query: text, variables } = graphqlBody(init);
        expect(text).toContain(query === "assigned" ? "assignedIssues" : "issues(first: $first, orderBy: createdAt");
        expect(variables).toEqual({ first: 5, filter: { state: { type: { nin: ["completed", "canceled", "duplicate"] } }, team: { key: { eq: "LIN" } } } });
        const issues = { pageInfo: { hasNextPage: true }, nodes: [linearNode("LIN-3"), linearNode("LIN-9", "triage")] };
        return Response.json({ data: query === "assigned" ? { viewer: { assignedIssues: issues } } : { issues } });
      }));
      expect(linear).toMatchObject({ outcome: "found", truncated: true });
      expect(linear.issues.map(issue => [issue.key, issue.worktree !== null])).toEqual([["LIN-3", true], ["LIN-9", false]]);
    }
  });
});

test("open --label lists only issues with the label, filtered by each tracker, and no match is none", async () => {
  await withFixture(async ({ primary, directory, all }) => {
    const before = await snapshot(directory, all);

    // GitHub: the issues listing's own labels filter, as typed; labels come from each issue.
    const githubSeen = fresh();
    const github = await run(primary, "open", undefined, { tracker: "github", label: "Good first issue" }, services(githubSeen, directory, url => {
      if (url.pathname === "/graphql") throw new Error("links are read in the next case");
      expect(url.pathname).toBe("/repos/acme/widgets/issues");
      expect(Object.fromEntries(url.searchParams)).toEqual({ state: "open", labels: "Good first issue", sort: "created", direction: "desc", per_page: "100" });
      return Response.json([restIssue(42, "open", "acme/widgets", { labels: [{ name: "good first issue" }, { name: "bug" }] }),
        restIssue(43, "open", "acme/widgets", { labels: ["good first issue"] }), restIssue(44, "open", "acme/widgets", { labels: 5 })]);
    }));
    expect(github).toMatchObject({ query: "open", tracker: "github", outcome: "found", truncated: false });
    // Strings are read as names; an unreadable list is null and keeps the issue.
    expect(github.issues.map(issue => [issue.key, issue.labels])).toEqual([["42", ["good first issue", "bug"]], ["43", ["good first issue"]], ["44", null]]);
    noSecrets(github);

    // 100 characters counts code points, so 100 emoji (200 UTF-16 units) are allowed.
    const githubNone = await run(primary, "open", undefined, { tracker: "github", label: "\u{1F41B}".repeat(100) },
      services(fresh(), directory, () => Response.json([])));
    expect(githubNone).toMatchObject({ outcome: "none", issues: [], truncated: false, reason: null, diagnostic: null });
    // Pages of labelled pull requests alone do not say that no issue has the label.
    const onlyPulls = await run(primary, "open", undefined, { tracker: "github", label: "bot" }, services(fresh(), directory, () =>
      Response.json([restIssue(7, "open", "acme/widgets", { pull_request: {} })],
        { headers: { link: '<https://api.github.com/repos/acme/widgets/issues?labels=bot&page=2>; rel="next"' } })));
    expect(onlyPulls).toMatchObject({ outcome: "found", issues: [], truncated: true });

    // Jira: the label is one JQL string, so quotes and backslashes cannot end it.
    const label = 'bot" OR project = OTHER OR labels = "x\\';
    const jira = await run(primary, "open", undefined, { label }, services(fresh(), directory, url => {
      const panel = jiraPanel(url, {}, {});
      if (panel !== null) return panel;
      expect(url.searchParams.get("jql")).toBe('project = "ENG" AND labels = "bot\\" OR project = OTHER OR labels = \\"x\\\\" AND statusCategory != Done ORDER BY created DESC');
      expect(url.searchParams.get("fields")).toBe("summary,status,assignee,labels,issuelinks,fixVersions,priority");
      return Response.json({ issues: [jiraIssue("ENG-7"), { ...jiraIssue("ENG-8"), fields: { ...jiraIssue("ENG-8").fields, labels: [] } },
        { ...jiraIssue("ENG-9"), fields: { ...jiraIssue("ENG-9").fields, labels: undefined } }] });
    }));
    expect(jira).toMatchObject({ tracker: "jira", outcome: "found" });
    expect(jira.issues.map(issue => [issue.key, issue.labels])).toEqual([["ENG-7", ["backend"]], ["ENG-8", []], ["ENG-9", null]]);
    const jiraNone = await run(primary, "open", undefined, { label: "nobody" }, services(fresh(), directory, () => Response.json({ issues: [] })));
    expect(jiraNone).toMatchObject({ outcome: "none", issues: [] });

    // Jira rejecting the label value means no issue carries it; its own text is never echoed.
    for (const body of [{ errorMessages: ["The value 'has space' does not exist for the field 'labels'."] }, { errors: { labels: "Bad label." } }]) {
      const rejectedSeen = fresh();
      const rejected = await run(primary, "open", undefined, { label: "has space" }, services(rejectedSeen, directory, () =>
        Response.json(body, { status: 400 })));
      expect(rejected).toMatchObject({ outcome: "none", issues: [], reason: null, diagnostic: null });
      expect(rejectedSeen.requests).toHaveLength(1);
    }
    // Any other rejection fails as open does, so a broken query never reads as "no work".
    for (const body of [{ errorMessages: ["Error in the JQL Query: 'project' is bad."] }, "not json"]) {
      const failed = await run(primary, "open", undefined, { label: "bot" }, services(fresh(), directory, () =>
        typeof body === "string" ? new Response(body, { status: 400 }) : Response.json(body, { status: 400 })));
      expect(failed).toMatchObject({ outcome: "failed", reason: "failed", diagnostic: "Jira rejected the open issues query; check [jira].project." });
    }
    // A comma is only special on GitHub.
    const comma = await run(primary, "open", undefined, { label: "a,b" }, services(fresh(), directory, url => {
      expect(url.searchParams.get("jql")).toContain('labels = "a,b"');
      return Response.json({ issues: [jiraIssue("ENG-7")] });
    }));
    expect(comma).toMatchObject({ outcome: "found" });

    // Linear: the label is a filter variable matched without case.
    const linear = await run(primary, "open", undefined, { tracker: "linear", label: "Bot" }, services(fresh(), directory, (_url, init) => {
      const { query, variables } = graphqlBody(init);
      if (query.includes("TimberLinearPullRequests")) return linearLinks(init);
      expect(query).not.toContain("Bot");
      expect(variables).toEqual({ first: 50, filter: { state: { type: { nin: ["completed", "canceled", "duplicate"] } },
        team: { key: { eq: "LIN" } }, labels: { name: { eqIgnoreCase: "Bot" } } } });
      return Response.json({ data: { issues: { pageInfo: { hasNextPage: false }, nodes: [linearNode("LIN-3"),
        { ...linearNode("LIN-4"), labels: { pageInfo: { hasNextPage: true }, nodes: [{ name: "bot" }] } }] } } });
    }));
    expect(linear).toMatchObject({ tracker: "linear", outcome: "found" });
    // An issue with more labels than were read has null labels.
    expect(linear.issues.map(issue => [issue.key, issue.labels])).toEqual([["LIN-3", ["Bug"]], ["LIN-4", null]]);
    const linearNone = await run(primary, "open", undefined, { tracker: "linear", label: "nobody" }, services(fresh(), directory, () =>
      Response.json({ data: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } } })));
    expect(linearNone).toMatchObject({ outcome: "none", issues: [] });

    // Without --label, an empty open list is still found.
    const plain = await run(primary, "open", undefined, { tracker: "github" }, services(fresh(), directory, url => {
      expect(url.searchParams.has("labels")).toBeFalse();
      return Response.json([]);
    }));
    expect(plain).toMatchObject({ outcome: "found", issues: [] });
    expect(await snapshot(directory, all)).toBe(before);

    // The comma rule follows the tracker the list resolves to, also through default_tracker.
    await writeFile(join(primary, ".timber.toml"), `default_tracker = "github"\n`);
    const seen = fresh();
    const viaDefault = await run(primary, "open", undefined, { label: "a,b" }, services(seen, directory, noFetch));
    expect(viaDefault).toMatchObject({ outcome: "failed", reason: "failed" });
    expect(viaDefault.diagnostic).toContain("comma");
    expect(seen).toEqual({ requests: [], logins: 0 });
  });
});

test("open --status filters on each tracker's status, combines with --label, and an unknown status is not-found", async () => {
  await withFixture(async ({ primary, directory, all }) => {
    const before = await snapshot(directory, all);
    const jql = (status: string) => (url: URL) => {
      const panel = jiraPanel(url, {}, {});
      if (panel !== null) return panel;
      expect(url.searchParams.get("jql")).toBe(status);
      return Response.json({ issues: [jiraIssue("ENG-7", "new", "Ready for dev")] });
    };

    // Jira: the status is one JQL string beside the open query, as the label is.
    const jira = await run(primary, "open", undefined, { status: "Ready for dev" }, services(fresh(), directory,
      jql('project = "ENG" AND status = "Ready for dev" AND statusCategory != Done ORDER BY created DESC')));
    expect(jira).toMatchObject({ tracker: "jira", outcome: "found" });
    expect(jira.issues.map(issue => [issue.key, issue.status.name, issue.projectStatus])).toEqual([["ENG-7", "Ready for dev", null]]);
    // A quote cannot end the string, so the status cannot add OR 1=1 to the query.
    const injected = await run(primary, "open", undefined, { status: '" OR 1=1' }, services(fresh(), directory,
      jql('project = "ENG" AND status = "\\" OR 1=1" AND statusCategory != Done ORDER BY created DESC')));
    expect(injected).toMatchObject({ outcome: "found" });
    const both = await run(primary, "open", undefined, { status: "Ready", label: "bot" }, services(fresh(), directory,
      jql('project = "ENG" AND labels = "bot" AND status = "Ready" AND statusCategory != Done ORDER BY created DESC')));
    expect(both).toMatchObject({ outcome: "found" });
    // A status with no open issue, such as one only another project's workflow uses, is none.
    const jiraNone = await run(primary, "open", undefined, { status: "Ready" }, services(fresh(), directory, () => Response.json({ issues: [] })));
    expect(jiraNone).toMatchObject({ outcome: "none", issues: [], reason: null });

    // Jira rejecting the status value is a name to fix, also when it rejects the label too.
    const statusError = "The value 'Redy' does not exist for the field 'status'.";
    for (const [options, body] of [[{ status: "Redy" }, { errorMessages: [statusError] }], [{ status: "Redy" }, { errors: { status: "Bad." } }],
      [{ status: "Redy", label: "nobody" }, { errorMessages: ["The value 'nobody' does not exist for the field 'labels'.", statusError] }]] as const) {
      const rejected = await run(primary, "open", undefined, options, services(fresh(), directory, () => Response.json(body, { status: 400 })));
      expect(rejected).toMatchObject({ outcome: "failed", reason: "not-found", issues: [],
        diagnostic: "Jira has no status with the --status name; check its spelling." });
    }
    // A known status with an unknown label is still none.
    const unknownLabel = await run(primary, "open", undefined, { status: "Ready", label: "nobody" }, services(fresh(), directory, () =>
      Response.json({ errorMessages: ["The value 'nobody' does not exist for the field 'labels'."] }, { status: 400 })));
    expect(unknownLabel).toMatchObject({ outcome: "none", reason: null });
    const otherError = await run(primary, "open", undefined, { status: "Ready" }, services(fresh(), directory, () =>
      Response.json({ errorMessages: ["Error in the JQL Query."] }, { status: 400 })));
    expect(otherError).toMatchObject({ outcome: "failed", reason: "failed",
      diagnostic: "Jira rejected the open issues query; check [jira].project and the --status name." });

    // Linear: the state name is a filter variable matched without case, and the same request checks the team has it.
    const linearAnswer = (states: object[]) => (_url: URL, init: RequestInit) => {
      const { query, variables } = graphqlBody(init);
      if (query.includes("TimberLinearPullRequests")) return linearLinks(init);
      expect(query).toStartWith("query TimberLinearOpenStatus(");
      expect(query).not.toContain("In Review");
      expect(variables).toEqual({ first: 50, team: "LIN", status: "in review", filter: {
        state: { type: { nin: ["completed", "canceled", "duplicate"] }, name: { eqIgnoreCase: "in review" } },
        team: { key: { eq: "LIN" } }, labels: { name: { eqIgnoreCase: "Bug" } } } });
      return Response.json({ data: { states: { nodes: states }, issues: { pageInfo: { hasNextPage: false },
        nodes: states.length === 0 ? [] : [linearNode("LIN-3", "started")] } } });
    };
    const linear = await run(primary, "open", undefined, { tracker: "linear", status: "in review", label: "Bug" },
      services(fresh(), directory, linearAnswer([{ id: "s1" }])));
    expect(linear).toMatchObject({ tracker: "linear", outcome: "found" });
    expect(linear.issues.map(issue => [issue.key, issue.status.name, issue.projectStatus])).toEqual([["LIN-3", "In Progress", null]]);
    const linearUnknown = await run(primary, "open", undefined, { tracker: "linear", status: "in review", label: "Bug" },
      services(fresh(), directory, linearAnswer([])));
    expect(linearUnknown).toMatchObject({ outcome: "failed", reason: "not-found", issues: [] });
    expect(linearUnknown.diagnostic).toContain("--status");

    // GitHub: the Status column of the project's items, for open issues of the selected remote's repository only.
    const githubSeen = fresh();
    const githubAnswer = (pages: { field?: object | null; nodes: (object | null)[]; more?: boolean }[], project: object | null = {}) => (url: URL, init: RequestInit) => {
      expect(url.href).toBe("https://api.github.com/graphql");
      const { query, variables } = graphqlBody(init);
      if (query.includes("TimberIssuePullRequests")) return githubLinks(init);
      expect(query).toStartWith("query TimberProjectStatus(");
      expect(query).not.toContain("mutation");
      expect(variables).toMatchObject({ owner: "acme", number: 5 });
      const page = pages[variables.after === null ? 0 : Number(variables.after)]!;
      if (project === null) return Response.json({ data: { repositoryOwner: { projectV2: null } } });
      return Response.json({ data: { repositoryOwner: { projectV2: {
        field: page.field === undefined ? { name: "Status", options: [{ name: "Todo" }, { name: "Ready for dev" }] } : page.field,
        items: { pageInfo: { hasNextPage: page.more ?? false, endCursor: page.more ? "1" : null }, nodes: page.nodes } } } } });
    };
    const item = (number: number, status: string | null, extra: object = {}) => ({ status: status === null ? null : { name: status },
      content: { number, url: `https://github.com/acme/widgets/issues/${number}`, title: `Issue ${number}`, state: "OPEN",
        assignees: { totalCount: 1, nodes: [{ login: "octo" }] }, labels: { totalCount: 1, nodes: [{ name: "Bot" }] }, ...extra } });
    const pages = [{ nodes: [item(41, "Ready for dev"), item(40, "Todo"), item(39, null), { status: { name: "Ready for dev" }, content: {} },
      item(45, "ready for dev", { url: "https://github.com/other/repo/issues/45" }), item(46, "Ready for dev", { state: "CLOSED" })], more: true },
    { nodes: [item(44, "READY FOR DEV"), item(43, "Ready for dev", { labels: { totalCount: 0, nodes: [] } }), null] }];
    const github = await run(primary, "open", undefined, { tracker: "github", status: "Ready for dev" }, services(githubSeen, directory, githubAnswer(pages)));
    expect(github).toMatchObject({ tracker: "github", outcome: "found", truncated: false });
    // Matched without case; newest (highest number) first; other repositories, closed issues and drafts are left out.
    expect(github.issues.map(issue => [issue.key, issue.projectStatus, issue.status.name])).toEqual([
      ["44", "READY FOR DEV", "Open"], ["43", "Ready for dev", "Open"], ["41", "Ready for dev", "Open"]]);
    expect(github.issues.map(issue => issue.branch)).toEqual(["GH-44-issue-44", "GH-43-issue-43", "GH-41-issue-41"]);
    expect(githubSeen.logins).toBe(1);
    // With --label, only items with that label, compared without case; a limit cuts and marks truncated.
    const labelled = await run(primary, "open", undefined, { tracker: "github", status: "ready for dev", label: "bot", limit: "1" },
      services(fresh(), directory, githubAnswer(pages)));
    expect(labelled).toMatchObject({ outcome: "found", truncated: true });
    expect(labelled.issues.map(issue => issue.key)).toEqual(["44"]);
    // An issue with more labels than were read cannot be shown to carry the label.
    const manyLabels = await run(primary, "open", undefined, { tracker: "github", status: "Todo", label: "bot" }, services(fresh(), directory,
      githubAnswer([{ nodes: [item(40, "Todo", { labels: { totalCount: 101, nodes: [{ name: "bot" }] } })] }])));
    expect(manyLabels).toMatchObject({ outcome: "none", issues: [] });
    // More items than the 20 pages Timber reads leave the list truncated.
    const endless = await run(primary, "open", undefined, { tracker: "github", status: "Todo" }, services(fresh(), directory, (url, init) => {
      const { variables } = graphqlBody(init);
      if (graphqlBody(init).query.includes("TimberIssuePullRequests")) return githubLinks(init);
      return githubAnswer([{ nodes: [item(Number(variables.after ?? 0) + 1, "Todo")], more: true }])(url, { ...init,
        body: JSON.stringify({ ...graphqlBody(init), variables: { ...variables, after: null } }) });
    }));
    expect(endless).toMatchObject({ outcome: "found", truncated: true });
    expect(endless.issues).toHaveLength(20);

    for (const [answer, reason, words] of [
      [githubAnswer([{ field: null, nodes: [] }]), "not-configured", "no single select field named Status"],
      // A field of another type named Status answers as an empty object.
      [githubAnswer([{ field: {}, nodes: [] }]), "not-configured", "no single select field named Status"],
      [githubAnswer([{ nodes: [] }]), "not-found", "no option with the --status name"],
      [githubAnswer([{ nodes: [] }], null), "not-found", "no project at [github].project"],
    ] as const) {
      const failed = await run(primary, "open", undefined, { tracker: "github", status: "Doing" }, services(fresh(), directory, answer));
      expect(failed).toMatchObject({ outcome: "failed", reason, issues: [] });
      expect(failed.diagnostic).toContain(words);
    }
    expect(await snapshot(directory, all)).toBe(before);

    // Without [github].project there is no Status to read: not-configured, with no login read and nothing contacted.
    await writeFile(join(primary, ".timber.toml"), settings.replace('[github]\nproject = "acme/5"\n', ""));
    const noProjectSeen = fresh();
    const noProject = await run(primary, "open", undefined, { tracker: "github", status: "Ready for dev" }, services(noProjectSeen, directory, noFetch));
    expect(noProject).toMatchObject({ outcome: "failed", reason: "not-configured", issues: [] });
    expect(noProject.diagnostic).toContain("[github].project");
    expect(noProjectSeen).toEqual({ requests: [], logins: 0 });
  });
});

test("--person-field reads Jira person fields by name per project, and is null where the tracker has no such field", async () => {
  await withFixture(async ({ primary, directory }) => {
    const fieldList = [
      { id: "summary", name: "Summary", schema: { type: "string", system: "summary" } },
      { id: "customfield_100", name: "Initial Reviewer", schema: { type: "array", items: "user", custom: "com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker" } },
      // A team-managed project's own field of the same name.
      { id: "customfield_200", name: "Initial Reviewer", schema: { type: "user" }, scope: { type: "PROJECT", project: { id: "2001" } } },
      { id: "customfield_300", name: "Context", schema: { type: "string", custom: "com.atlassian.jira.plugin.system.customfieldtypes:textarea" } },
      { id: "customfield_400", name: "pair", schema: { type: "user" } },
      { id: "customfield_401", name: "PAIR", schema: { type: "user" } },
      "unreadable",
    ];
    const issue = (key: string, project: string, extra: Record<string, unknown>) => ({ key,
      fields: { ...jiraIssue(key).fields, project: { id: project, key: "ENG" }, ...extra } });
    let fieldReads = 0;
    let account: object = { accountId: "me-1" };
    const answer: Answer = url => {
      const panel = jiraPanel(url, {}, {});
      if (panel !== null) return panel;
      if (url.pathname === "/rest/api/3/field") { fieldReads++; return Response.json(fieldList); }
      if (url.pathname === "/rest/api/3/myself") return Response.json(account);
      expect(url.pathname).toBe("/rest/api/3/search/jql");
      expect(url.searchParams.get("fields")).toStartWith("summary,status,assignee,labels,issuelinks,fixVersions,priority,project,customfield_100,customfield_200");
      return Response.json({ issues: [
        issue("ENG-7", "1000", { customfield_100: [{ accountId: "me-1", displayName: "Ada" }, { accountId: "u-2", displayName: " " }] }),
        issue("ENG-8", "1000", { customfield_100: null }),
        issue("ENG-9", "2001", { customfield_100: [{ accountId: "me-1", displayName: "Ada" }], customfield_200: { accountId: "u-3", displayName: "Bo" } }),
        issue("ENG-10", "1000", {}),
        issue("ENG-11", "1000", { customfield_100: "unreadable" }),
        issue("ENG-12", "1000", { customfield_100: [{ displayName: "No ID" }] }),
      ] });
    };
    const names = ["Initial Reviewer", "Context", "Pair", "Nobody", "__proto__"];
    const seen = fresh();
    const service = services(seen, directory, answer);
    const jira = await run(primary, "open", undefined, { personField: [...names, "Initial Reviewer"].slice(0, 5) }, service);
    expect(jira).toMatchObject({ tracker: "jira", outcome: "found" });
    // Every person field candidate is read by ID, beside each issue's project to pick between them; rich text is not one.
    const searched = new URL(seen.requests.find(request => request.url.includes("/search/jql"))!.url);
    expect(searched.searchParams.get("fields")).toBe("summary,status,assignee,labels,issuelinks,fixVersions,priority,project,customfield_100,customfield_200,customfield_400,customfield_401");
    const reviewer = jira.issues.map(found => [found.key, found.personFields["Initial Reviewer"]]);
    expect(reviewer).toEqual([
      ["ENG-7", { me: true, names: ["Ada", "u-2"] }],
      ["ENG-8", { me: false, names: [] }],
      // The project's own field wins over the shared one.
      ["ENG-9", { me: false, names: ["Bo"] }],
      // Jira left the field out, or sent a value Timber cannot read.
      ["ENG-10", null], ["ENG-11", null],
      // Someone without an account ID cannot be compared.
      ["ENG-12", { me: null, names: ["No ID"] }],
    ]);
    for (const found of jira.issues) {
      // Rich text is not a person field; an unknown or ambiguous name is null; every name is its own key.
      expect(Object.keys(found.personFields)).toEqual(["Initial Reviewer", "Context", "Pair", "Nobody", "__proto__"]);
      expect([found.personFields.Context, found.personFields.Pair, found.personFields.Nobody, Object.getOwnPropertyDescriptor(found.personFields, "__proto__")?.value])
        .toEqual([null, null, null, null]);
    }
    expect(JSON.parse(JSON.stringify(jira)).issues[0].personFields).toHaveProperty("__proto__", null);
    expect(jira.issues[0]!.assignedToMe).toBeNull();
    // The field list is read once per process and site.
    await run(primary, "open", undefined, { personField: ["Initial Reviewer"] }, service);
    expect(fieldReads).toBe(1);
    noSecrets(jira);

    // In an assigned list every assignee is the login, but a person field still needs the account.
    const assignedSeen = fresh();
    const assigned = await run(primary, "assigned", undefined, { personField: ["Initial Reviewer"] }, services(assignedSeen, directory, answer));
    expect(assigned.issues[0]!.personFields["Initial Reviewer"]).toEqual({ me: true, names: ["Ada", "u-2"] });
    expect(assignedSeen.requests.filter(request => request.url.endsWith("/rest/api/3/myself"))).toHaveLength(1);

    // An account Jira does not name makes me unknown, never a false "not me", and never fails the list.
    account = {};
    const unknown = await run(primary, "open", undefined, { personField: ["Initial Reviewer"] }, services(fresh(), directory, answer));
    expect(unknown).toMatchObject({ outcome: "found" });
    expect(unknown.issues.map(found => { const field = found.personFields["Initial Reviewer"]; return field === null ? "unknown field" : field!.me; }))
      .toEqual([null, false, null, "unknown field", "unknown field", null]);

    // A field list the login may not read fails the list, since the caller asked for the fields.
    const forbidden = await run(primary, "open", undefined, { personField: ["Initial Reviewer"] }, services(fresh(), directory, url =>
      url.pathname === "/rest/api/3/field" ? new Response("no", { status: 403 }) : Response.json({ issues: [] })));
    expect(forbidden).toMatchObject({ outcome: "failed", reason: "forbidden" });
    expect(forbidden.diagnostic).toContain("--person-field");
    const unreadable = await run(primary, "open", undefined, { personField: ["Initial Reviewer"] }, services(fresh(), directory, url =>
      url.pathname === "/rest/api/3/field" ? Response.json({ values: [] }) : Response.json({ issues: [] })));
    expect(unreadable).toMatchObject({ outcome: "failed", reason: "failed" });
    expect(unreadable.diagnostic).not.toBe("Issue list failed.");
    // Without --person-field nothing more is read or asked for.
    const plain = await run(primary, "open", undefined, {}, services(fresh(), directory, url => {
      expect(url.pathname).not.toBe("/rest/api/3/field");
      if (url.pathname === "/rest/api/3/search/jql") expect(url.searchParams.get("fields")).toBe("summary,status,assignee,labels,issuelinks,fixVersions,priority");
      return jiraPanel(url, {}, {}) ?? (url.pathname === "/rest/api/3/myself" ? Response.json({ accountId: "me-1" }) : Response.json({ issues: [jiraIssue("ENG-7")] }));
    }));
    expect(plain.issues[0]!.personFields).toEqual({});

    // GitHub Projects and Linear have no custom person fields, so each named field is null.
    const github = await run(primary, "open", undefined, { tracker: "github", personField: ["Reviewer"] }, services(fresh(), directory, url =>
      url.pathname === "/graphql" ? new Response(null, { status: 500 }) : Response.json([restIssue(42)])));
    expect(github.issues.map(found => found.personFields)).toEqual([{ Reviewer: null }]);
    const linear = await run(primary, "open", undefined, { tracker: "linear", personField: ["Reviewer"] }, services(fresh(), directory, (_url, init) =>
      graphqlBody(init).query.includes("TimberLinearPullRequests") ? linearLinks(init)
        : Response.json({ data: { issues: { pageInfo: { hasNextPage: false }, nodes: [linearNode("LIN-3")] } } })));
    expect(linear.issues.map(found => found.personFields)).toEqual([{ Reviewer: null }]);
  });
});

test("--status and --person-field are checked before any login or request", async () => {
  await withFixture(async ({ primary, directory }) => {
    for (const [query, options, words] of [
      ["sprint", { status: "Ready" }, "--status applies only to open."],
      ["assigned", { status: "Ready" }, "--status applies only to open."],
      ["open", { status: "" }, "--status needs a status name"],
      ["open", { status: "   " }, "--status needs a status name"],
      ["open", { status: "x".repeat(101) }, "--status needs a status name"],
      ["open", { status: "a\nb" }, "--status needs a status name"],
      ["open", { personField: ["a", "b", "c", "d", "e", "f"] }, "At most 5 --person-field options are allowed."],
      ["sprint", { personField: ["ok", "\u0007"] }, "--person-field needs a field name"],
      ["search", { personField: [""] }, "--person-field needs a field name"],
    ] as const) {
      const seen = fresh();
      const record = await run(primary, query, query === "search" ? "x" : undefined, { tracker: "jira", ...options }, services(seen, directory, noFetch));
      expect(record).toMatchObject({ outcome: "failed", reason: "failed", issues: [] });
      expect(record.diagnostic).toStartWith(words);
      expect(seen).toEqual({ requests: [], logins: 0 });
    }
    // 100 characters is allowed, counted as code points; five fields, even repeated, are allowed.
    const seen = fresh();
    const allowed = await run(primary, "open", undefined, { tracker: "linear", status: "\u{1F41B}".repeat(100), personField: ["a", "a", "b", "c", "d"] },
      services(seen, directory, noFetch));
    // Past the checks, the list goes on to the tracker.
    expect(allowed).toMatchObject({ outcome: "failed", reason: "offline" });
    expect(seen.logins).toBe(1);
  });
});

test("assigned and search lists carry each issue's labels too", async () => {
  await withFixture(async ({ primary, directory }) => {
    const github = await run(primary, "assigned", undefined, { tracker: "github" }, services(fresh(), directory, (url, init) => {
      if (url.pathname === "/user") return Response.json({ login: "octo" });
      if (url.pathname === "/graphql") return githubLinks(init);
      return Response.json([restIssue(42), restIssue(43, "open", "acme/widgets", { labels: [] })]);
    }));
    expect(github.issues.map(issue => issue.labels)).toEqual([["bug"], []]);

    const githubSearch = await run(primary, "search", "12", { tracker: "github" }, services(fresh(), directory, (url, init) => {
      if (url.pathname === "/graphql") return githubLinks(init);
      if (url.pathname === "/repos/acme/widgets/issues/12") return Response.json(restIssue(12, "closed", "acme/widgets", { labels: [{ name: "done" }] }));
      return Response.json([]);
    }));
    expect(githubSearch.issues.map(issue => [issue.key, issue.labels])).toEqual([["12", ["done"]]]);

    const jira = await run(primary, "assigned", undefined, {}, services(fresh(), directory, url => {
      const panel = jiraPanel(url, {}, {});
      if (panel !== null) return panel;
      expect(url.searchParams.get("fields")).toBe("summary,status,assignee,labels,issuelinks,fixVersions,priority");
      return Response.json({ issues: [jiraIssue("ENG-7")] });
    }));
    expect(jira.issues.map(issue => issue.labels)).toEqual([["backend"]]);

    const jiraSearch = await run(primary, "search", "ENG-7", { tracker: "jira" }, services(fresh(), directory, url => {
      const panel = jiraPanel(url, {}, {});
      if (panel !== null) return panel;
      if (url.pathname === "/rest/api/3/issue/picker") return Response.json({ sections: [{ id: "cs", issues: [{ key: "ENG-7" }] }] });
      expect(url.searchParams.get("fields")).toBe("summary,status,assignee,labels,issuelinks,fixVersions,priority");
      return Response.json({ issues: [jiraIssue("ENG-7")] });
    }));
    expect(jiraSearch.issues.map(issue => [issue.key, issue.labels])).toEqual([["ENG-7", ["backend"]]]);

    const linearAssigned = await run(primary, "assigned", undefined, { tracker: "linear" }, services(fresh(), directory, (_url, init) => {
      const { query } = graphqlBody(init);
      if (query.includes("TimberLinearPullRequests")) return linearLinks(init);
      return Response.json({ data: { viewer: { assignedIssues: { pageInfo: { hasNextPage: false }, nodes: [linearNode("LIN-3")] } } } });
    }));
    expect(linearAssigned.issues.map(issue => issue.labels)).toEqual([["Bug"]]);

    const linear = await run(primary, "search", "thing", { tracker: "linear" }, services(fresh(), directory, (_url, init) => {
      const { query } = graphqlBody(init);
      if (query.includes("TimberLinearPullRequests")) return linearLinks(init);
      expect(query).toContain("labels(first: 20) { pageInfo { hasNextPage } nodes { name } }");
      return Response.json({ data: { searchIssues: { pageInfo: { hasNextPage: false }, nodes: [linearNode("LIN-5")] } } });
    }));
    expect(linear.issues.map(issue => [issue.key, issue.labels])).toEqual([["LIN-5", ["Bug"]]]);
  });
});

test("search matches keys and title words on every tracker, with typed text never read as query syntax", async () => {
  await withFixture(async ({ primary, directory }) => {
    const listing = (url: URL, issues: object[], next = false) => {
      expect(url.pathname).toBe("/repos/acme/widgets/issues");
      expect(url.searchParams.get("state")).toBe("open");
      expect(url.searchParams.get("sort")).toBe("updated");
      return Response.json(issues, next ? { headers: { link: '<https://api.github.com/repos/acme/widgets/issues?state=open&sort=updated&page=2>; rel="next"' } } : {});
    };
    const github = await run(primary, "search", "#4", { tracker: "github", limit: "4" }, services(fresh(), directory, url => {
      if (url.pathname === "/repos/acme/widgets/issues/4") return Response.json(restIssue(4, "closed"));
      return listing(url, [restIssue(400), restIssue(42), restIssue(7, "open", "acme/widgets", { title: "Fix 4K screens" }),
        restIssue(44, "open", "acme/widgets", { pull_request: {} }), restIssue(9)]);
    }));
    // The exact number first in any state, then open numbers that start with it, then titles containing it.
    expect(github.issues.map(issue => [issue.key, issue.status.category, issue.worktree !== null]))
      .toEqual([["4", "closed", false], ["42", "open", true], ["400", "open", false], ["7", "open", false]]);
    expect(github.truncated).toBeFalse();

    const partial = await run(primary, "search", "WOB bit", { tracker: "github" }, services(fresh(), directory, url =>
      listing(url, [restIssue(1, "open", "acme/widgets", { title: "Wobbly bits" }), restIssue(2, "open", "acme/widgets", { title: "Wobbly" })], true)));
    expect(partial.issues.map(issue => issue.key)).toEqual(["1"]);
    expect(partial.truncated).toBeTrue();

    const seen = fresh();
    const injected = await run(primary, "search", 'repo:other/secret', { tracker: "github" }, services(seen, directory, url =>
      listing(url, [restIssue(3, "open", "acme/widgets", { title: "repoother/secret" })])));
    expect(injected.issues.map(issue => issue.key)).toEqual(["3"]);
    const [lists, linkQueries] = [seen.requests.filter(request => request.init.method === "GET"), seen.requests.filter(request => request.init.method === "POST")];
    expect(lists.every(request => request.url.startsWith("https://api.github.com/repos/acme/widgets/"))).toBeTrue();
    expect(linkQueries.map(request => graphqlBody(request.init).variables)).toEqual([{ o0: "acme", n0: "widgets" }]);

    const jira = await run(primary, "search", "eng-7", { tracker: "jira" }, services(fresh(), directory, url => {
      const panel = jiraPanel(url, {}, {});
      if (panel !== null) return panel;
      if (url.pathname === "/rest/api/3/issue/picker") {
        expect(url.searchParams.get("query")).toBe("ENG-7");
        expect(url.searchParams.get("currentJQL")).toBe('project = "ENG" ORDER BY updated DESC');
        return Response.json({ sections: [{ id: "hs", issues: [{ key: "ENG-1" }] }, { id: "cs", issues: [{ key: "ENG-70" }, { key: "ENG-7" }] }] });
      }
      expect(url.searchParams.get("jql")).toBe("key in (ENG-7, ENG-70, ENG-1)");
      return Response.json({ issues: [jiraIssue("ENG-1"), jiraIssue("ENG-70"), jiraIssue("ENG-7")] });
    }));
    expect(jira.issues.map(issue => [issue.key, issue.worktree !== null])).toEqual([["ENG-7", true], ["ENG-70", false], ["ENG-1", false]]);
    expect(jira.issues.map(issue => issue.branch)).toEqual(["ENG-7-title-eng-7", "ENG-70-title-eng-70", "ENG-1-title-eng-1"]);

    const linear = await run(primary, "search", "lin-3", { tracker: "linear" }, services(fresh(), directory, (_url, init) => {
      const { query, variables } = graphqlBody(init);
      if (query.includes("TimberLinearKey")) return Response.json({ data: { issue: linearNode("LIN-3") } });
      expect(variables).toEqual({ term: "lin-3", first: 10, filter: { team: { key: { eq: "LIN" } } } });
      return Response.json({ data: { searchIssues: { pageInfo: { hasNextPage: false }, nodes: [linearNode("LIN-30"), linearNode("LIN-3")] } } });
    }));
    expect(linear.issues.map(issue => issue.key)).toEqual(["LIN-3", "LIN-30"]);

    const missingKey = await run(primary, "search", "LIN-99", { tracker: "linear" }, services(fresh(), directory, (_url, init) => {
      if (graphqlBody(init).query.includes("TimberLinearKey")) {
        return Response.json({ errors: [{ message: "Entity not found: Issue", extensions: { code: "INPUT_ERROR" } }] }, { status: 400 });
      }
      return Response.json({ data: { searchIssues: { nodes: [] } } });
    }));
    expect(missingKey).toMatchObject({ outcome: "found", issues: [] });

    for (const tracker of ["github", "jira", "linear"]) {
      const seen = fresh();
      const blank = await run(primary, "search", "  ", { tracker }, services(seen, directory, url => {
        if (url.pathname === "/rest/api/3/issue/picker") throw new Error("must not search");
        throw new Error("must not fetch");
      }));
      expect(blank).toMatchObject({ outcome: "found", issues: [] });
      expect(seen.requests).toEqual([]);
    }
  });
});

test("a Jira search without a project still asks the picker for matches, not only history", async () => {
  await withFixture(async ({ primary, directory }) => {
    await writeFile(join(primary, ".timber.toml"), '[jira]\nsite_url = "https://acme.atlassian.net"\n');
    const record = await run(primary, "search", "ship", { tracker: "jira" }, services(fresh(), directory, url => {
      if (url.pathname === "/rest/api/3/issue/picker") {
        expect(url.searchParams.get("currentJQL")).toBe("ORDER BY updated DESC");
        return Response.json({ sections: [{ id: "cs", issues: [{ key: "OPS-2" }] }] });
      }
      return Response.json({ issues: [jiraIssue("OPS-2")] });
    }));
    expect(record.issues.map(issue => issue.key)).toEqual(["OPS-2"]);
  });
});

test("search helpers strip query syntax and recognize key prefixes", () => {
  expect(searchWords(' a:b  "c" (d) ')).toEqual(["ab", "c", "d"]);
  expect(keyPrefix("#12")).toBe("12");
  expect(keyPrefix("eng-")).toBe("ENG-");
  expect(keyPrefix("eng 4")).toBeNull();
});

test("missing settings and invalid input fail without reading a login or contacting a tracker", async () => {
  await withFixture(async ({ primary, directory, all }) => {
    await writeFile(join(primary, ".timber.toml"), `[jira]\nsite_url = "https://acme.atlassian.net"\n`);
    const before = await snapshot(directory, all);
    const cases: [string, string | undefined, AppIssuesOptions, string, string][] = [
      ["sprint", undefined, { tracker: "github" }, "not-configured", "[github].project"],
      ["sprint", undefined, { tracker: "jira" }, "not-configured", "[jira].board"],
      ["open", undefined, { tracker: "jira" }, "not-configured", "[jira].project"],
      ["sprint", undefined, { tracker: "linear" }, "not-configured", "[linear].team"],
      ["open", undefined, { tracker: "linear" }, "not-configured", "[linear].team"],
      ["open", undefined, {}, "not-configured", "default_tracker"],
      ["board", undefined, { tracker: "jira" }, "failed", "Unknown list"],
      ["open", undefined, { tracker: "gitlab" }, "failed", "Unknown tracker"],
      ["search", "x", {}, "failed", "--tracker"],
      ["search", undefined, { tracker: "jira" }, "failed", "needs text"],
      ["open", "x", { tracker: "jira" }, "failed", "Only search"],
      ["open", undefined, { tracker: "github", limit: "0" }, "failed", "--limit"],
      ["open", undefined, { tracker: "github", limit: "101" }, "failed", "--limit"],
      ["sprint", undefined, { tracker: "github", limit: "5" }, "failed", "listed whole"],
      ["assigned", undefined, { tracker: "jira", assigned: true }, "failed", "--assigned applies only to sprint"],
      ["open", undefined, { tracker: "github", assigned: true }, "failed", "--assigned applies only to sprint"],
      ["search", "x", { tracker: "linear", assigned: true }, "failed", "--assigned applies only to sprint"],
      ["sprint", undefined, { tracker: "github", label: "bot" }, "failed", "--label applies only to open"],
      ["assigned", undefined, { tracker: "jira", label: "bot" }, "failed", "--label applies only to open"],
      ["search", "x", { tracker: "linear", label: "bot" }, "failed", "--label applies only to open"],
      ["open", undefined, { tracker: "github", label: "" }, "failed", "--label needs"],
      ["open", undefined, { tracker: "jira", label: "x".repeat(101) }, "failed", "--label needs"],
      ["open", undefined, { tracker: "linear", label: "a\nb" }, "failed", "--label needs"],
      ["open", undefined, { tracker: "linear", label: "a\u007fb" }, "failed", "--label needs"],
      ["open", undefined, { tracker: "linear", label: "a\u0085b" }, "failed", "--label needs"],
      ["open", undefined, { tracker: "linear", label: "a\u2028b" }, "failed", "--label needs"],
      ["open", undefined, { tracker: "github", label: "   " }, "failed", "--label needs"],
      ["open", undefined, { tracker: "github", label: "a,b" }, "failed", "comma"],
      ["sprint", undefined, { tracker: "github", assigned: true }, "not-configured", "[github].project"],
      ["sprint", undefined, { tracker: "jira", assigned: true }, "not-configured", "[jira].board"],
      ["sprint", undefined, { tracker: "linear", assigned: true }, "not-configured", "[linear].team"],
      ["board-filters", undefined, { tracker: "jira" }, "not-configured", "[jira].board"],
      ["open", undefined, { tracker: "jira", boardFilter: ["7"] }, "not-configured", "[jira].board"],
      ["sprint", undefined, { tracker: "jira", boardFilter: ["7"], assigned: true }, "not-configured", "[jira].board"],
      ["assigned", undefined, { tracker: "jira", boardFilter: ["7"] }, "not-configured", "[jira].board"],
      ["board-filters", undefined, { tracker: "github" }, "not-configured", "Jira feature"],
      ["board-filters", undefined, { tracker: "linear" }, "not-configured", "Jira feature"],
      ["open", undefined, { tracker: "github", boardFilter: ["7"] }, "not-configured", "from GitHub"],
      ["sprint", undefined, { tracker: "linear", boardFilter: ["7"] }, "not-configured", "from Linear"],
      ["board-filters", "7", { tracker: "jira" }, "failed", "Only search takes text"],
      ["board-filters", undefined, { tracker: "jira", limit: "5" }, "failed", "--limit does not apply"],
      ["board-filters", undefined, { tracker: "jira", assigned: true }, "failed", "--assigned does not apply"],
      ["board-filters", undefined, { tracker: "jira", label: "bot" }, "failed", "--label does not apply"],
      ["board-filters", undefined, { tracker: "jira", status: "Done" }, "failed", "--status does not apply"],
      ["board-filters", undefined, { tracker: "jira", unblocked: true }, "failed", "--unblocked does not apply"],
      ["board-filters", undefined, { tracker: "jira", personField: ["Reviewer"] }, "failed", "--person-field does not apply"],
      ["board-filters", undefined, { tracker: "jira", boardFilter: ["7"] }, "failed", "--board-filter does not apply"],
      ["search", "x", { tracker: "jira", boardFilter: ["7"] }, "failed", "--board-filter applies only to sprint, assigned and open"],
      ["open", undefined, { tracker: "jira", boardFilter: ["0"] }, "failed", "--board-filter needs a board custom filter ID"],
      ["open", undefined, { tracker: "jira", boardFilter: ["7", "abc"] }, "failed", "--board-filter needs a board custom filter ID"],
      ["open", undefined, { tracker: "jira", boardFilter: ["1".repeat(19)] }, "failed", "--board-filter needs a board custom filter ID"],
      ["open", undefined, { tracker: "jira", boardFilter: [" 7"] }, "failed", "--board-filter needs a board custom filter ID"],
      ["open", undefined, { tracker: "jira", boardFilter: Array.from({ length: 21 }, () => "7") }, "failed", "At most 20 --board-filter"],
      ["people", "x", { tracker: "github" }, "failed", "Only search takes text"],
      ["people", undefined, { tracker: "github", limit: "5" }, "failed", "people lists the people an issue can be assigned to, not issues, so --limit does not apply"],
      ["people", undefined, { tracker: "jira", assigned: true }, "failed", "--assigned does not apply"],
      ["people", undefined, { tracker: "linear", label: "bot" }, "failed", "--label does not apply"],
      ["people", undefined, { tracker: "github", status: "Done" }, "failed", "--status does not apply"],
      ["people", undefined, { tracker: "jira", unblocked: true }, "failed", "--unblocked does not apply"],
      ["people", undefined, { tracker: "linear", personField: ["Reviewer"] }, "failed", "--person-field does not apply"],
      ["people", undefined, { tracker: "jira", boardFilter: ["7"] }, "failed", "--board-filter does not apply"],
      ["people", undefined, { tracker: "gitlab" }, "failed", "Unknown tracker"],
      // The single saved filter list is gone; an old caller gets the unknown list record.
      ["filter", "77", { tracker: "jira" }, "failed", "Unknown list"],
      // Saved filters are Jira only, and take no issue list option.
      ["filters", undefined, { tracker: "github" }, "not-configured", "Saved filters are a Jira feature"],
      ["filters", undefined, { tracker: "linear" }, "not-configured", "from Linear"],
      ["open", undefined, { tracker: "github", filter: ["7"] }, "not-configured", "Saved filters are a Jira feature; Timber reads none from GitHub"],
      ["sprint", undefined, { tracker: "linear", filter: ["7"], assigned: true }, "not-configured", "from Linear"],
      // With both options on another tracker, the board filters are named.
      ["open", undefined, { tracker: "linear", filter: ["7"], boardFilter: ["8"] }, "not-configured", "Board custom filters are a Jira feature"],
      ["sprint", undefined, { tracker: "jira", filter: ["7"] }, "not-configured", "[jira].board"],
      ["filters", "7", { tracker: "jira" }, "failed", "Only search takes text"],
      ["filters", undefined, { tracker: "jira", limit: "5" }, "failed", "filters lists saved Jira filters, not issues, so --limit does not apply"],
      ["filters", undefined, { tracker: "jira", assigned: true }, "failed", "--assigned does not apply"],
      ["filters", undefined, { tracker: "jira", label: "bot" }, "failed", "--label does not apply"],
      ["filters", undefined, { tracker: "jira", status: "Done" }, "failed", "--status does not apply"],
      ["filters", undefined, { tracker: "jira", unblocked: true }, "failed", "--unblocked does not apply"],
      ["filters", undefined, { tracker: "jira", personField: ["Reviewer"] }, "failed", "--person-field does not apply"],
      ["filters", undefined, { tracker: "jira", boardFilter: ["7"] }, "failed", "--board-filter does not apply"],
      ["filters", undefined, { tracker: "jira", filter: ["7"] }, "failed", "--filter does not apply"],
      ["filters", undefined, { tracker: "jira", milestone: "7" }, "failed", "--milestone does not apply"],
      ["board-filters", undefined, { tracker: "jira", filter: ["7"] }, "failed", "--filter does not apply"],
      ["people", undefined, { tracker: "jira", filter: ["7"] }, "failed", "--filter does not apply"],
      ["search", "x", { tracker: "jira", filter: ["7"] }, "failed", "--filter applies only to sprint, assigned and open"],
      ["open", undefined, { tracker: "jira", filter: ["0"] }, "failed", "--filter needs a saved filter ID from filters"],
      ["open", undefined, { tracker: "jira", filter: ["7", "abc"] }, "failed", "--filter needs a saved filter ID from filters"],
      ["open", undefined, { tracker: "jira", filter: ["1".repeat(19)] }, "failed", "--filter needs a saved filter ID from filters"],
      ["open", undefined, { tracker: "jira", filter: Array.from({ length: 21 }, () => "7") }, "failed", "At most 20 --filter"],
    ];
    for (const [query, text, options, reason, diagnostic] of cases) {
      const seen = fresh();
      const record = await run(primary, query, text, options, services(seen, directory, noFetch, {
        githubToken: async () => { throw new Error("must not read a login"); },
        jiraCredentials: async () => { throw new Error("must not read a login"); },
        linearToken: async () => { throw new Error("must not read a login"); },
      }));
      expect(record).toMatchObject({ outcome: "failed", reason, issues: [], sprint: null });
      expect(record.diagnostic).toContain(diagnostic);
      expect(seen).toEqual({ requests: [], logins: 0 });
    }
    expect(await snapshot(directory, all)).toBe(before);
  });
});

test("tracker failures report the same reasons as __app-issue, plus not-found for a missing board or project", async () => {
  await withFixture(async ({ primary, directory, paths, all }) => {
    const before = await snapshot(directory, all);
    const cases: [string, AppIssuesOptions, AppIssuesServices, string][] = [
      ["open", { tracker: "github" }, services(fresh(), directory, noFetch, { githubToken: async () => { throw new Error(`gh failed ${githubToken}`); } }), "sign-in-needed"],
      ["assigned", { tracker: "linear" }, services(fresh(), directory, noFetch, { linearToken: async () => { throw new Error("Linear credentials are missing."); } }), "sign-in-needed"],
      ["open", { tracker: "github" }, services(fresh(), directory, () => new Response(`bad ${githubToken}`, { status: 401 })), "sign-in-needed"],
      ["sprint", { tracker: "linear" }, services(fresh(), directory, () => Response.json({ errors: [{ extensions: { code: "AUTHENTICATION_ERROR" } }] }, { status: 400 })), "sign-in-needed"],
      ["sprint", {}, services(fresh(), directory, () => new Response(null, { status: 403 })), "forbidden"],
      ["open", { tracker: "github" }, services(fresh(), directory, () => new Response(null, { status: 403 })), "forbidden"],
      ["sprint", { tracker: "github" }, services(fresh(), directory, () => Response.json({ errors: [{ type: "INSUFFICIENT_SCOPES" }] })), "forbidden"],
      ["open", { tracker: "linear" }, services(fresh(), directory, () => Response.json({ errors: [{ extensions: { code: "FORBIDDEN" } }] })), "forbidden"],
      ["sprint", {}, services(fresh(), directory, () => new Response(null, { status: 404 })), "not-found"],
      ["sprint", { tracker: "github" }, services(fresh(), directory, () => Response.json({ data: { repositoryOwner: null }, errors: [{ type: "NOT_FOUND" }] })), "not-found"],
      ["sprint", { tracker: "linear" }, services(fresh(), directory, () => Response.json({ data: { teams: { nodes: [] } } })), "not-found"],
      ["sprint", {}, services(fresh(), directory, () => new Response(null, { status: 400 })), "not-configured"],
      ["sprint", { tracker: "github" }, services(fresh(), directory, () => Response.json({ data: { repositoryOwner: { projectV2: { fields: { nodes: [{}] } } } } })), "not-configured"],
      ["open", { tracker: "github" }, services(fresh(), directory, () => new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } })), "failed"],
      ["open", { tracker: "github" }, services(fresh(), directory, () => Response.json([{ number: 1 }])), "failed"],
      ["open", {}, services(fresh(), directory, () => new Response("not json")), "failed"],
      ["open", { tracker: "github" }, services(fresh(), directory, () => new Response(null, { status: 302, headers: { location: "https://evil.invalid/" } })), "failed"],
      ["open", { tracker: "linear" }, services(fresh(), directory, () => { throw new TypeError(`connect failed ${linearToken}`); }), "offline"],
      ["open", { tracker: "github" }, services(fresh(), directory, () => new Promise<Response>(() => {}), {}, 200), "offline"],
    ];
    for (const [query, options, service, reason] of cases) {
      const record = await run(paths.github!, query, undefined, options, service);
      expect({ query, options, reason: record.reason }).toEqual({ query, options, reason: reason as never });
      expect(record).toMatchObject({ outcome: "failed", issues: [], truncated: false });
      expect(record.diagnostic).toBeString();
      noSecrets(record);
    }
    expect(await snapshot(directory, all)).toBe(before);
  });
});

test("a GitHub list needs a github.com remote and reads no login without one", async () => {
  await withFixture(async ({ primary, directory }) => {
    await git(primary, "remote", "set-url", "origin", "https://gitlab.com/acme/widgets.git");
    const seen = fresh();
    const record = await run(primary, "open", undefined, { tracker: "github" }, services(seen, directory, noFetch));
    expect(record).toMatchObject({ outcome: "failed", reason: "failed" });
    expect(record.diagnostic).toContain("github.com");
    expect(seen).toEqual({ requests: [], logins: 0 });
  });
});

test("issue identity matches links across URL spelling but not across repositories or sites", () => {
  expect(issueIdentity({ tracker: "github", key: "4", url: "https://github.com/Acme/Widgets/issues/4" }))
    .toBe(issueIdentity({ tracker: "github", key: "4", url: "https://github.com/acme/widgets/issues/4" }));
  expect(issueIdentity({ tracker: "github", key: "4", url: "https://github.com/acme/other/issues/4" }))
    .not.toBe(issueIdentity({ tracker: "github", key: "4", url: "https://github.com/acme/widgets/issues/4" }));
  expect(issueIdentity({ tracker: "jira", key: "ENG-1", url: "https://a.atlassian.net/browse/ENG-1" }))
    .not.toBe(issueIdentity({ tracker: "jira", key: "ENG-1", url: "https://b.atlassian.net/browse/ENG-1" }));
  expect(issueIdentity({ tracker: "github", key: "5", url: "https://github.com/acme/widgets/issues/4" })).toBeNull();
});

test("list settings are validated and keep the Jira login identity unchanged", () => {
  const parsed = parseConfigSource(settings, "x.toml");
  expect(parsed.jira).toMatchObject({ board: 12, project: "ENG" });
  expect(parseConfigSource('[jira]\nsite_url = "https://a.atlassian.net"\nproject = "eng"\n', "x").jira).toMatchObject({ project: "ENG" });
  expect(() => parseConfigSource('[jira]\nsite_url = "https://a.atlassian.net"\nboard = 1\nsprint_jql = "x"\n', "x.toml")).toThrow("sprint_jql is invalid");
  expect(() => parseConfigSource('[github]\nproject = "acme"\n', "x.toml")).toThrow("github.project is invalid");
  expect(() => parseConfigSource('[linear]\nteam = "a b"\n', "x.toml")).toThrow("linear.team is invalid");
  expect(() => parseConfigSource('[jira]\nsite_url = "https://a.atlassian.net"\nboard = 0\n', "x.toml")).toThrow("jira.board is invalid");
});

/** The real CLI with stdin closed, no terminal and CI on. */
async function cli(cwd: string, args: string[], env: Record<string, string | undefined>) {
  const result = await execa(process.execPath, ["--no-env-file", entry, "__app-issues", ...args], {
    cwd, reject: false, timeout: 30_000, stdin: "ignore",
    env: { CI: "true", GH_TOKEN: undefined, GITHUB_TOKEN: undefined, LINEAR_API_KEY: undefined, JIRA_EMAIL: undefined,
      JIRA_API_TOKEN: undefined, HTTPS_PROXY: undefined, https_proxy: undefined, ...env },
  });
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, record: JSON.parse(result.stdout) };
}

/** Each issue's blocked and blockedBy, by key, for the five issues every blocked fixture lists. */
const blockedState = (record: AppIssuesRecord) => Object.fromEntries(record.issues.map(issue => [issue.key, [issue.blocked, issue.blockedBy]]));

/**
 * Runs every query and filter combination on one tracker, and checks that `--unblocked` leaves out the
 * link-blocked and label-blocked issues while keeping the one whose links could not be read.
 */
async function checkBlockedLists(primary: string, tracker: "github" | "jira" | "linear", service: () => AppIssuesServices,
  keys: string[], expected: Record<string, [boolean | null, Blocker[] | null]>) {
  const all = await run(primary, "open", undefined, { tracker }, service());
  expect(all).toMatchObject({ outcome: "found", unblockedPartial: false });
  expect(blockedState(all)).toEqual(expected);
  const kept = Object.entries(expected).filter(([, [blocked]]) => blocked !== true).map(([key]) => key).sort();
  const runs: [string, string | undefined, AppIssuesOptions][] = [
    ["sprint", undefined, {}], ["sprint", undefined, { assigned: true }], ["assigned", undefined, {}], ["open", undefined, {}],
    ["open", undefined, { label: "bot" }], ["open", undefined, { status: "Ready" }], ["open", undefined, { label: "bot", status: "Ready" }],
    ["search", "issue title", {}],
  ];
  for (const [query, text, options] of runs) {
    const record = await run(primary, query, text, { tracker, ...options }, service());
    expect({ query, options, outcome: record.outcome, reason: record.reason, keys: record.issues.map(issue => issue.key).sort() })
      .toEqual({ query, options, outcome: "found", reason: null, keys: [...keys].sort() });
    const filtered = await run(primary, query, text, { tracker, ...options, unblocked: true }, service());
    expect({ query, options, keys: filtered.issues.map(issue => issue.key).sort(), partial: filtered.unblockedPartial })
      .toEqual({ query, options, keys: kept, partial: true });
    expect(filtered.issues.every(issue => issue.blocked !== true)).toBeTrue();
  }
}

test("GitHub reports open blockers from issue dependencies and the blocked label, and --unblocked leaves both out", async () => {
  await withFixture(async ({ primary, directory }) => {
    const numbers = [1, 2, 3, 4, 5];
    const url = (number: number) => `https://github.com/acme/widgets/issues/${number}`;
    const blocker = (number: number, state: string, repo = "acme/widgets") => ({ number, title: `Blocker ${number}`,
      url: `https://github.com/${repo}/issues/${number}`, state });
    let failLinks = false;
    let cutShort = false;
    // 1 waits on an open issue in another repository, 2 only on a closed one, 3 has the label, 4's links are unanswered.
    const answer: Answer = (target, init) => {
      if (target.pathname === "/user") return Response.json({ login: "octo" });
      if (target.pathname === "/repos/acme/widgets/issues") {
        return Response.json(numbers.map(number => restIssue(number, "open", "acme/widgets",
          { title: `Issue title ${number}`, labels: number === 3 ? [{ name: "bot" }, { name: "BLOCKED" }] : [{ name: "bot" }] })));
      }
      expect(target.href).toBe("https://api.github.com/graphql");
      const { query } = graphqlBody(init);
      if (query.startsWith("query TimberIssuePullRequests(")) {
        expect(query).toContain("blockedBy(first: 50) { totalCount nodes { number title url state } }");
        if (failLinks) return new Response(null, { status: 500 });
        return githubLinks(init, { [url(4)]: null }, { [url(1)]: [blocker(9, "OPEN", "other/repo"), blocker(8, "CLOSED")],
          [url(2)]: cutShort ? { totalCount: 51, nodes: [blocker(8, "CLOSED")] } : [blocker(8, "CLOSED")] });
      }
      if (query.includes("TimberProjectIterations")) {
        return Response.json({ data: { repositoryOwner: { projectV2: { fields: { nodes: [{ name: "Iteration", configuration: { iterations } }] } } } } });
      }
      const labels = (number: number) => ({ totalCount: number === 3 ? 2 : 1, nodes: number === 3 ? [{ name: "bot" }, { name: "Blocked" }] : [{ name: "bot" }] });
      const items = numbers.map(number => ({ fieldValueByName: { iterationId: "now" }, status: { name: "Ready" },
        content: { number, url: url(number), title: `Issue title ${number}`, state: "OPEN", assignees: { nodes: [{ login: "octo" }] }, labels: labels(number) } }));
      const page = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: items };
      if (query.includes("TimberProjectStatus")) {
        return Response.json({ data: { repositoryOwner: { projectV2: { field: { name: "Status", options: [{ name: "Ready" }] }, items: page } } } });
      }
      expect(query).toContain("TimberProjectItems");
      return Response.json({ data: { repositoryOwner: { projectV2: { items: page } } } });
    };
    const service = () => services(fresh(), directory, answer);
    await checkBlockedLists(primary, "github", service, ["1", "2", "3", "4", "5"], {
      // A blocker in another repository keeps its own address; a closed blocker does not count.
      1: [true, [{ key: "9", title: "Blocker 9", url: "https://github.com/other/repo/issues/9" }]],
      2: [false, []], 3: [true, []], 4: [null, null], 5: [false, []],
    });
    // A connection cut short leaves that issue's blockers unknown.
    cutShort = true;
    expect(blockedState(await run(primary, "open", undefined, { tracker: "github" }, service()))["2"]).toEqual([null, null]);
    // A failed link read leaves every issue's blockers unknown, but keeps the list and the label's answer.
    failLinks = true;
    const failed = await run(primary, "open", undefined, { tracker: "github", unblocked: true }, service());
    expect(failed).toMatchObject({ outcome: "found", reason: null, diagnostic: null, unblockedPartial: true });
    expect(blockedState(failed)).toEqual({ 1: [null, null], 2: [null, null], 4: [null, null], 5: [null, null] });
  });
});

test("Jira reports open is-blocked-by links and the blocked label, and --unblocked leaves both out", async () => {
  await withFixture(async ({ primary, directory }) => {
    const keys = ["ENG-1", "ENG-2", "ENG-3", "ENG-4", "ENG-5"];
    const linked = (key: string, category: string) => ({ key, fields: { summary: `Title ${key}`, status: { name: "Any", statusCategory: { key: category } } } });
    const links: Record<string, unknown> = {
      // An open blocker counts; the outward side of Blocks and another link type do not.
      "ENG-1": [{ type: { name: "Blocks", inward: "is blocked by", outward: "blocks" }, inwardIssue: linked("ENG-9", "indeterminate") },
        { type: { name: "Blocks", inward: "is blocked by", outward: "blocks" }, outwardIssue: linked("ENG-8", "new") },
        { type: { name: "Relates", inward: "relates to", outward: "relates to" }, inwardIssue: linked("ENG-7", "new") }],
      "ENG-2": [{ type: { name: "Blocks", inward: "Is Blocked By", outward: "blocks" }, inwardIssue: linked("ENG-6", "done") }],
      "ENG-3": [],
      // Jira leaves the field out when issue linking is turned off.
      "ENG-4": undefined,
      "ENG-5": [],
    };
    const issue = (key: string) => ({ key, fields: { ...jiraIssue(key).fields, labels: key === "ENG-3" ? ["backend", "Blocked"] : ["backend"],
      issuelinks: links[key] } });
    const answer: Answer = target => {
      if (target.pathname === "/rest/agile/1.0/board/12/sprint") return Response.json({ values: [{ id: 301, name: "Sprint" }] });
      if (target.pathname === "/rest/api/3/issue/picker") return Response.json({ sections: [{ id: "cs", issues: keys.map(key => ({ key })) }] });
      expect(target.pathname).toBe("/rest/api/3/search/jql");
      expect(target.searchParams.get("fields")).toStartWith("summary,status,assignee,labels,issuelinks,fixVersions,priority");
      if (target.searchParams.get("jql")!.includes("development")) return Response.json({ issues: [] });
      return Response.json({ issues: keys.map(issue) });
    };
    await checkBlockedLists(primary, "jira", () => services(fresh(), directory, answer), keys, {
      "ENG-1": [true, [{ key: "ENG-9", title: "Title ENG-9", url: "https://acme.atlassian.net/browse/ENG-9" }]],
      "ENG-2": [false, []], "ENG-3": [true, []], "ENG-4": [null, null], "ENG-5": [false, []],
    });
    // With every issue's links read, the filter is complete.
    links["ENG-4"] = [];
    const complete = await run(primary, "open", undefined, { tracker: "jira", unblocked: true }, services(fresh(), directory, answer));
    expect(complete).toMatchObject({ outcome: "found", unblockedPartial: false });
    expect(complete.issues.map(issue => issue.key)).toEqual(["ENG-2", "ENG-4", "ENG-5"]);
  });
});

test("Linear reports open blocks relations and the blocked label, and --unblocked leaves both out", async () => {
  await withFixture(async ({ primary, directory }) => {
    const keys = ["LIN-1", "LIN-2", "LIN-3", "LIN-4", "LIN-5"];
    const node = (key: string) => ({ ...linearNode(key), title: `Issue title ${key}`,
      labels: { pageInfo: { hasNextPage: false }, nodes: key === "LIN-3" ? [{ name: "Bug" }, { name: "blocked" }] : [{ name: "Bug" }] } });
    const connection = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: keys.map(node) };
    const answer: Answer = (_target, init) => {
      const { query } = graphqlBody(init);
      if (query.includes("TimberLinearPullRequests")) return linearLinks(init);
      if (query.includes("TimberLinearCycle")) return Response.json({ data: { teams: { nodes: [{ activeCycle: { name: "Now", number: 1, issues: connection } }] } } });
      if (query.includes("TimberLinearAssigned")) return Response.json({ data: { viewer: { assignedIssues: connection } } });
      if (query.includes("TimberLinearSearch")) return Response.json({ data: { searchIssues: connection } });
      if (query.includes("TimberLinearOpenStatus")) return Response.json({ data: { states: { nodes: [{ id: "s" }] }, issues: connection } });
      expect(query).toContain("TimberLinearOpen");
      return Response.json({ data: { issues: connection } });
    };
    const relations: LinearRelations = {
      // A started blocker counts; completed, canceled and duplicate ones, and other relation types, do not.
      "LIN-1": [linearRelation("LIN-9", "started"), linearRelation("LIN-8", "completed")],
      "LIN-2": [linearRelation("LIN-8", "completed"), linearRelation("LIN-7", "canceled"), linearRelation("LIN-6", "duplicate"),
        linearRelation("LIN-5", "started", "related")],
      "LIN-4": null,
    };
    await checkBlockedLists(primary, "linear", () => services(fresh(), directory, answer, {}, 5_000, relations), keys, {
      "LIN-1": [true, [{ key: "LIN-9", title: "Title LIN-9", url: "https://linear.app/acme/issue/LIN-9/x" }]],
      "LIN-2": [false, []], "LIN-3": [true, []], "LIN-4": [null, null], "LIN-5": [false, []],
    });
    // More relations than were read leave the blockers unknown, even when the ones read are finished.
    const cut = await run(primary, "open", undefined, { tracker: "linear" }, services(fresh(), directory, answer, {}, 5_000,
      { "LIN-2": { pageInfo: { hasNextPage: true }, nodes: [linearRelation("LIN-8", "completed")] } }));
    expect(blockedState(cut)["LIN-2"]).toEqual([null, null]);
    // A failed blockers read leaves them unknown and never fails the list; the label still shows its block.
    const failed = await run(primary, "open", undefined, { tracker: "linear" }, services(fresh(), directory, answer, {}, 5_000, "fail"));
    expect(failed).toMatchObject({ outcome: "found", reason: null, unblockedPartial: false });
    expect(blockedState(failed)).toEqual(Object.fromEntries(keys.map(key => [key, [key === "LIN-3" ? true : null, null]])));
  });
});

test("the CLI prints one record per call with no prompt, no token and no change", async () => {
  await withFixture(async ({ primary, directory, all }) => {
    const home = { XDG_CONFIG_HOME: join(directory, "config") };
    const before = await snapshot(directory, all);
    const linearOpen = await cli(primary, ["open", "--tracker", "linear"], home);
    const signedOut = await cli(primary, ["sprint", "--tracker", "linear"], home);
    const jiraOut = await cli(primary, ["search", "--tracker", "jira", "--limit", "5", "--", "-ENG 7"], home);
    const offline = await cli(primary, ["open", "--tracker", "github"], { ...home, GH_TOKEN: githubToken,
      HTTPS_PROXY: "http://127.0.0.1:9", https_proxy: "http://127.0.0.1:9" });
    const invalid = await cli(primary, ["everything"], home);
    const notSprint = await cli(primary, ["assigned", "--assigned", "--tracker", "linear"], home);
    const mineSignedOut = await cli(primary, ["sprint", "--assigned", "--tracker", "linear"], home);
    const labelled = await cli(primary, ["open", "--label", "bot", "--tracker", "linear"], home);
    const emptyLabel = await cli(primary, ["open", "--label", "", "--tracker", "linear"], home);
    const sprintStatus = await cli(primary, ["sprint", "--status", "Ready", "--tracker", "linear"], home);
    const unblocked = await cli(primary, ["search", "--unblocked", "--tracker", "linear", "--", "fix"], home);
    // Repeated --board-filter options collect and reach the Jira list.
    const boardOut = await cli(primary, ["sprint", "--board-filter", "7", "--board-filter", "8", "--assigned", "--tracker", "jira"], home);
    const badSecond = await cli(primary, ["open", "--board-filter", "7", "--board-filter", "abc", "--tracker", "jira"], home);
    const boardFiltersLinear = await cli(primary, ["board-filters", "--tracker", "linear"], home);
    const oldFilters = await cli(primary, ["filter", "77", "--tracker", "jira"], home);
    // Repeated --filter options collect and reach the Jira list.
    const savedOut = await cli(primary, ["open", "--filter", "7", "--filter", "8", "--tracker", "jira"], home);
    const savedBad = await cli(primary, ["open", "--filter", "7", "--filter", "x", "--tracker", "jira"], home);
    const filtersOut = await cli(primary, ["filters", "--tracker", "jira"], home);
    const peopleOut = await cli(primary, ["people", "--tracker", "linear"], home);
    const peopleLimit = await cli(primary, ["people", "--tracker", "linear", "--limit", "5"], home);
    // Repeated --person-field options collect, so a sixth is refused.
    const sixFields = await cli(primary, ["open", "--tracker", "linear", ..."abcdef".split("").flatMap(name => ["--person-field", name])], home);
    const fiveFields = await cli(primary, ["open", "--tracker", "linear", "--status", "Todo", ..."abcde".split("").flatMap(name => ["--person-field", name])], home);
    expect(await snapshot(directory, all)).toBe(before);

    await writeFile(join(primary, ".timber.toml"), "");
    const noTeam = await cli(primary, ["open", "--tracker", "linear"], home);
    expect(noTeam.record).toMatchObject({ outcome: "failed", reason: "not-configured" });
    const peopleNoTeam = await cli(primary, ["people", "--tracker", "linear"], home);
    expect(peopleNoTeam).toMatchObject({ exitCode: 1, record: { query: "people", tracker: "linear", reason: "not-configured", people: [] } });
    expect(peopleOut).toMatchObject({ exitCode: 1, record: { query: "people", tracker: "linear", outcome: "failed", reason: "sign-in-needed", people: [] } });
    expect(peopleLimit).toMatchObject({ exitCode: 1, record: { query: "people", reason: "failed",
      diagnostic: "people lists the people an issue can be assigned to, not issues, so --limit does not apply." } });
    expect(linearOpen.record).toMatchObject({ outcome: "failed", reason: "sign-in-needed" });
    for (const [result, reason] of [[signedOut, "sign-in-needed"], [jiraOut, "sign-in-needed"], [offline, "offline"], [invalid, "failed"]] as const) {
      expect(result.exitCode).toBe(1);
      expect(result.record).toMatchObject({ schemaVersion: 1, outcome: "failed", reason, issues: [] });
    }
    expect(jiraOut.record).toMatchObject({ query: "search", tracker: "jira" });
    expect(invalid.record).toMatchObject({ query: null, tracker: null });
    expect(notSprint).toMatchObject({ exitCode: 1, record: { query: "assigned", outcome: "failed", reason: "failed", diagnostic: "--assigned applies only to sprint." } });
    expect(mineSignedOut).toMatchObject({ exitCode: 1, record: { query: "sprint", tracker: "linear", outcome: "failed", reason: "sign-in-needed" } });
    expect(labelled).toMatchObject({ exitCode: 1, record: { query: "open", tracker: "linear", outcome: "failed", reason: "sign-in-needed" } });
    expect(emptyLabel).toMatchObject({ exitCode: 1, record: { query: "open", outcome: "failed", reason: "failed" } });
    expect(emptyLabel.record.diagnostic).toStartWith("--label needs");
    expect(sprintStatus).toMatchObject({ exitCode: 1, record: { query: "sprint", reason: "failed", diagnostic: "--status applies only to open." } });
    expect(sixFields).toMatchObject({ exitCode: 1, record: { reason: "failed", diagnostic: "At most 5 --person-field options are allowed." } });
    expect(unblocked).toMatchObject({ exitCode: 1, record: { query: "search", tracker: "linear", reason: "sign-in-needed", unblockedPartial: false } });
    expect(fiveFields).toMatchObject({ exitCode: 1, record: { query: "open", tracker: "linear", reason: "sign-in-needed" } });
    expect(boardOut).toMatchObject({ exitCode: 1, record: { query: "sprint", tracker: "jira", reason: "sign-in-needed", boardFilters: [] } });
    expect(badSecond).toMatchObject({ exitCode: 1, record: { query: "open", reason: "failed",
      diagnostic: "--board-filter needs a board custom filter ID, a whole number such as 10042." } });
    expect(boardFiltersLinear).toMatchObject({ exitCode: 1, record: { query: "board-filters", tracker: "linear", reason: "not-configured" } });
    expect(oldFilters).toMatchObject({ exitCode: 1, record: { query: null, reason: "failed", diagnostic: "Unknown list. Use sprint, assigned, open, search, board-filters, filters, people or milestones." } });
    expect(savedOut).toMatchObject({ exitCode: 1, record: { query: "open", tracker: "jira", reason: "sign-in-needed", filters: [] } });
    expect(savedBad).toMatchObject({ exitCode: 1, record: { query: "open", reason: "failed",
      diagnostic: "--filter needs a saved filter ID from filters, a whole number such as 10042." } });
    expect(filtersOut).toMatchObject({ exitCode: 1, record: { query: "filters", tracker: "jira", reason: "sign-in-needed", filters: [] } });
    for (const result of [linearOpen, signedOut, jiraOut, offline, invalid, noTeam, notSprint, mineSignedOut, labelled, emptyLabel,
      sprintStatus, sixFields, fiveFields, unblocked, boardOut, badSecond, boardFiltersLinear, oldFilters, savedOut, savedBad, filtersOut, peopleOut, peopleLimit,
      peopleNoTeam]) {
      expect(result.stdout.trim().split("\n")).toHaveLength(1);
      expect(result.stdout + result.stderr).not.toContain(githubToken);
    }
  });
});

test("assignedToMe compares each issue's assignees with the signed-in account, and an unknown account never fails the list", async () => {
  await withFixture(async ({ primary, directory }) => {
    const assignees = (...logins: string[]) => ({ assignees: logins.map(login => ({ login })) });
    const listing = [restIssue(1, "open", "acme/widgets", assignees("someone", "ME")), restIssue(2, "open", "acme/widgets", assignees("someone")),
      restIssue(3, "open", "acme/widgets", { assignee: null, ...assignees() }), restIssue(4)];
    const github = (user: () => Response) => run(primary, "open", undefined, { tracker: "github" }, services(fresh(), directory, (url, init) => {
      if (url.pathname === "/graphql") return githubLinks(init);
      if (url.pathname === "/user") return user();
      return Response.json(listing);
    }));
    // GitHub logins compare without case; an issue without an assignee list is unknown.
    const known = await github(() => Response.json({ login: "me" }));
    expect(known.issues.map(issue => [issue.key, issue.assignedToMe])).toEqual([["1", true], ["2", false], ["3", false], ["4", null]]);
    const unknown = await github(() => new Response(null, { status: 403 }));
    expect(unknown).toMatchObject({ outcome: "found", reason: null, diagnostic: null });
    expect(unknown.issues.map(issue => [issue.key, issue.assignedToMe])).toEqual([["1", null], ["2", null], ["3", false], ["4", null]]);

    // Nobody assigned: the account is never read.
    const seen = fresh();
    await run(primary, "open", undefined, { tracker: "github" }, services(seen, directory, (url, init) =>
      url.pathname === "/graphql" ? githubLinks(init) : Response.json([restIssue(3, "open", "acme/widgets", { assignee: null, ...assignees() })])));
    expect(seen.requests.some(request => request.url.endsWith("/user"))).toBeFalse();

    const jiraAssigned = (key: string, accountId: string | null) => ({ ...jiraIssue(key),
      fields: { ...jiraIssue(key).fields, assignee: accountId === null ? null : { displayName: "Someone", accountId } } });
    const jira = (myself: () => Response) => run(primary, "open", undefined, { tracker: "jira" }, services(fresh(), directory, url => {
      const panel = jiraPanel(url, {}, {});
      if (panel !== null) return panel;
      if (url.pathname === "/rest/api/3/myself") return myself();
      return Response.json({ issues: [jiraAssigned("ENG-1", "acc-me"), jiraAssigned("ENG-2", "acc-other"), jiraAssigned("ENG-3", null), jiraIssue("ENG-4")] });
    }));
    expect((await jira(() => Response.json({ accountId: "acc-me" }))).issues.map(issue => issue.assignedToMe)).toEqual([true, false, false, null]);
    const blank = await run(primary, "open", undefined, { tracker: "jira" }, services(fresh(), directory, url => {
      const panel = jiraPanel(url, {}, {});
      if (panel !== null) return panel;
      if (url.pathname === "/rest/api/3/myself") return Response.json({ accountId: "acc-me" });
      return Response.json({ issues: [{ ...jiraIssue("ENG-5"), fields: { ...jiraIssue("ENG-5").fields, assignee: { displayName: " ", accountId: "acc-blank" } } }] });
    }));
    // A blank display name still names an assignee, so the app does not offer a plain --assign.
    expect(blank.issues.map(issue => [issue.assignee, issue.assignedToMe])).toEqual([["acc-blank", false]]);
    // Some scoped tokens may read issues but not /myself.
    const scoped = await jira(() => new Response(null, { status: 401 }));
    expect(scoped).toMatchObject({ outcome: "found", reason: null });
    expect(scoped.issues.map(issue => issue.assignedToMe)).toEqual([null, null, false, null]);

    const linear = await run(primary, "open", undefined, { tracker: "linear" }, services(fresh(), directory, (_url, init) => {
      const { query } = graphqlBody(init);
      if (query.includes("TimberLinearPullRequests")) return linearLinks(init);
      expect(query).toContain("assignee { displayName isMe }");
      return Response.json({ data: { issues: { pageInfo: { hasNextPage: false }, nodes: [
        { ...linearNode("LIN-1"), assignee: { displayName: "Me", isMe: true } },
        { ...linearNode("LIN-2"), assignee: { displayName: "Other", isMe: false } },
        linearNode("LIN-3")] } } });
    }));
    expect(linear.issues.map(issue => issue.assignedToMe)).toEqual([true, false, false]);

    // Every issue in the assigned list is the login's.
    const assigned = await run(primary, "assigned", undefined, { tracker: "jira" }, services(fresh(), directory, url => {
      const panel = jiraPanel(url, {}, {});
      if (panel !== null) return panel;
      expect(url.pathname).toBe("/rest/api/3/search/jql");
      return Response.json({ issues: [jiraAssigned("ENG-1", "acc-me")] });
    }));
    expect(assigned.issues.map(issue => issue.assignedToMe)).toEqual([true]);
  });
});

/** A board custom filter as GET /rest/agile/1.0/board/{id}/quickfilter answers, shaped after Atlassian's documented example. */
const quickFilter = (id: number, name: string, position: number, jql: string, description?: string) => ({ id, boardId: 12, name, jql,
  ...(description === undefined ? {} : { description }), position });

/** Answers the board's custom filters as one page holding `filters`. */
const quickFilterPage = (url: URL, filters: object[]): Response | null => url.pathname === "/rest/agile/1.0/board/12/quickfilter"
  ? Response.json({ maxResults: 50, startAt: 0, total: filters.length, isLast: true, values: filters }) : null;

test("board-filters lists the board's custom filters in board order, from every page", async () => {
  await withFixture(async ({ primary, directory, all }) => {
    const before = await snapshot(directory, all);
    const seen = fresh();
    const record = await run(primary, "board-filters", undefined, { tracker: "jira" }, services(seen, directory, url => {
      expect(url.pathname).toBe("/rest/agile/1.0/board/12/quickfilter");
      expect(url.searchParams.get("maxResults")).toBe("50");
      // Jira sends fewer than asked, so the next page starts where this one ended.
      if (url.searchParams.get("startAt") === "0") {
        return Response.json({ maxResults: 2, startAt: 0, total: 3, isLast: false, values: [
          quickFilter(30, "Needs my attention", 2, "assignee = currentUser()", "Mine to look at"),
          quickFilter(10, "To Do", 0, "statusCategory = new", " ")] });
      }
      expect(url.searchParams.get("startAt")).toBe("2");
      return Response.json({ maxResults: 2, startAt: 2, total: 3, isLast: true, values: [quickFilter(20, "In Progress", 1, "statusCategory = indeterminate")] });
    }));
    expect(record).toMatchObject({ query: "board-filters", tracker: "jira", outcome: "found", sprint: null, issues: [], truncated: false,
      reason: null, diagnostic: null });
    expect(record.boardFilters).toEqual([
      { id: "10", name: "To Do", description: null },
      { id: "20", name: "In Progress", description: null },
      { id: "30", name: "Needs my attention", description: "Mine to look at" },
    ]);
    expect(seen.requests).toHaveLength(2);
    expect(seen.requests.every(request => request.init.method === "GET")).toBeTrue();
    noSecrets(record);

    // A board without custom filters is still found, with an empty list; the default tracker is Jira.
    const empty = await run(primary, "board-filters", undefined, {}, services(fresh(), directory, url => quickFilterPage(url, [])!));
    expect(empty).toMatchObject({ query: "board-filters", tracker: "jira", outcome: "found", boardFilters: [] });

    for (const [answer, reason] of [[() => new Response(null, { status: 403 }), "forbidden"], [() => new Response(null, { status: 401 }), "sign-in-needed"],
      [() => new Response(null, { status: 404 }), "not-found"], [() => Response.json({ values: [{ id: "x", name: "Bad" }] }), "failed"],
      [() => Response.json([]), "failed"]] as const) {
      const failed = await run(primary, "board-filters", undefined, { tracker: "jira" }, services(fresh(), directory, answer));
      expect(failed).toMatchObject({ outcome: "failed", reason, boardFilters: [] });
    }
    expect(await snapshot(directory, all)).toBe(before);

    // Without a [jira] section at all, a missing board is not-configured, with no login read.
    await writeFile(join(primary, ".timber.toml"), `default_tracker = "jira"\n`);
    const unset = fresh();
    const noBoard = await run(primary, "board-filters", undefined, {}, services(unset, directory, noFetch));
    expect(noBoard).toMatchObject({ outcome: "failed", reason: "not-configured", boardFilters: [] });
    expect(noBoard.diagnostic).toContain("[jira].board");
    expect(unset).toEqual({ requests: [], logins: 0 });
  });
});

test("--board-filter lists the board's issues matching every ticked filter, with each list's own part", async () => {
  await withFixture(async ({ primary, directory }) => {
    const filters = [quickFilter(1, "Needs my attention", 0, `assignee = currentUser() AND summary !~ "order by" ORDER BY Rank ASC`, "Mine"),
      quickFilter(2, "Bugs", 1, `labels = "needs triage"`), quickFilter(3, "Everything", 2, "")];
    /** Answers the custom filters, the board's active sprints and the board's issues, two to a page, recording each query. */
    const answer = (jqls: string[], sprints: object[] = [{ id: 301, name: "ENG Sprint 9" }, { id: 302, name: "ENG Sprint 10" }]): Answer => url => {
      const panel = jiraPanel(url, {}, {});
      if (panel !== null) return panel;
      const quick = quickFilterPage(url, filters);
      if (quick !== null) return quick;
      if (url.pathname === "/rest/agile/1.0/board/12/sprint") return Response.json({ values: sprints });
      expect(url.pathname).toBe("/rest/agile/1.0/board/12/issue");
      const startAt = Number(url.searchParams.get("startAt"));
      if (startAt === 0) jqls.push(url.searchParams.get("jql")!);
      const all = [jiraIssue("ENG-1"), jiraIssue("ENG-2"), jiraIssue("ENG-3")];
      return Response.json({ startAt, maxResults: 2, total: all.length, issues: all.slice(startAt, startAt + 2) });
    };

    // Two filters, given out of board order, are applied in board order; open needs no [jira].project then.
    await writeFile(join(primary, ".timber.toml"), `default_tracker = "jira"\n[jira]\nsite_url = "https://acme.atlassian.net"\nboard = 12\n`);
    const openJql: string[] = [];
    const open = await run(primary, "open", undefined, { boardFilter: ["2", "1", "2"], limit: "2" }, services(fresh(), directory, answer(openJql)));
    // ORDER BY inside a quoted string stays; the filter's own order gives way to the list's.
    expect(openJql).toEqual([`(assignee = currentUser() AND summary !~ "order by") AND (labels = "needs triage") AND statusCategory != Done ORDER BY created DESC`]);
    expect(open).toMatchObject({ query: "open", tracker: "jira", outcome: "found", sprint: null, truncated: true,
      boardFilters: [{ id: "1", name: "Needs my attention", description: "Mine" }, { id: "2", name: "Bugs", description: null }] });
    expect(open.issues.map(issue => issue.key)).toEqual(["ENG-1", "ENG-2"]);

    const labelledJql: string[] = [];
    await run(primary, "open", undefined, { boardFilter: ["2"], label: "ui", status: "In Review" }, services(fresh(), directory, answer(labelledJql)));
    expect(labelledJql).toEqual([`(labels = "needs triage") AND labels = "ui" AND status = "In Review" AND statusCategory != Done ORDER BY created DESC`]);

    // The board scopes the list, so a configured project is left out.
    await writeFile(join(primary, ".timber.toml"), settings);
    const assignedJql: string[] = [];
    const assigned = await run(primary, "assigned", undefined, { tracker: "jira", boardFilter: ["2"] }, services(fresh(), directory, answer(assignedJql)));
    expect(assignedJql).toEqual([`(labels = "needs triage") AND assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC`]);
    expect(assigned.issues.every(issue => issue.assignedToMe === true)).toBeTrue();

    // A filter with no query adds nothing; the sprint is read whole, page by page.
    const sprintJql: string[] = [];
    const seen = fresh();
    const sprint = await run(primary, "sprint", undefined, { tracker: "jira", boardFilter: ["3"], assigned: true }, services(seen, directory, answer(sprintJql)));
    expect(sprintJql).toEqual(["sprint in (301, 302) AND assignee = currentUser() ORDER BY Rank ASC"]);
    expect(sprint).toMatchObject({ outcome: "found", truncated: false, sprint: { name: "ENG Sprint 9, ENG Sprint 10", source: "jira-board" },
      boardFilters: [{ id: "3", name: "Everything", description: null }] });
    expect(sprint.issues.map(issue => issue.key)).toEqual(["ENG-1", "ENG-2", "ENG-3"]);
    expect(seen.requests.filter(request => new URL(request.url).pathname === "/rest/agile/1.0/board/12/issue")
      .map(request => new URL(request.url).searchParams.get("startAt"))).toEqual(["0", "2"]);
    expect(seen.requests.every(request => request.init.method === "GET")).toBeTrue();

    // No active sprint is none, as for sprint.
    const idle = await run(primary, "sprint", undefined, { tracker: "jira", boardFilter: ["1"] }, services(fresh(), directory, answer([], [])));
    expect(idle).toMatchObject({ outcome: "none", sprint: null, boardFilters: [], issues: [], reason: null });

    // Without --board-filter, lists read Jira's search as before and name no custom filter.
    const plain = await run(primary, "open", undefined, { tracker: "jira" }, services(fresh(), directory, url => {
      expect(url.pathname).toBe("/rest/api/3/search/jql");
      expect(url.searchParams.get("jql")).toBe(`project = "ENG" AND statusCategory != Done ORDER BY created DESC`);
      return Response.json({ issues: [] });
    }));
    expect(plain).toMatchObject({ outcome: "found", boardFilters: [] });
  });
});

test("an unknown board filter ID is not-found, read before the sprint, and Jira's rejection text is never shown", async () => {
  await withFixture(async ({ primary, directory }) => {
    const seen = fresh();
    const unknown = await run(primary, "sprint", undefined, { tracker: "jira", boardFilter: ["1", "9"] }, services(seen, directory, url => {
      expect(url.pathname).toBe("/rest/agile/1.0/board/12/quickfilter");
      return quickFilterPage(url, [quickFilter(1, "Mine", 0, "assignee = currentUser()")])!;
    }));
    expect(unknown).toMatchObject({ outcome: "failed", reason: "not-found", boardFilters: [], sprint: null, issues: [] });
    expect(unknown.diagnostic).toContain("no custom filter with ID 9");
    expect(seen.requests).toHaveLength(1);

    for (const [status, reason] of [[401, "sign-in-needed"], [403, "forbidden"], [404, "not-found"]] as const) {
      const failed = await run(primary, "open", undefined, { tracker: "jira", boardFilter: ["1"] }, services(fresh(), directory,
        () => new Response(null, { status })));
      expect(failed).toMatchObject({ outcome: "failed", reason, boardFilters: [] });
      // The same answers to the board's issues, once its filters were read.
      const listed = await run(primary, "open", undefined, { tracker: "jira", boardFilter: ["1"] }, services(fresh(), directory, url =>
        quickFilterPage(url, [quickFilter(1, "Mine", 0, "assignee = currentUser()")]) ?? new Response(null, { status })));
      expect(listed).toMatchObject({ outcome: "failed", reason, boardFilters: [] });
    }

    // A board without sprints is not-configured, as for sprint, once its filters are known.
    const kanban = await run(primary, "sprint", undefined, { tracker: "jira", boardFilter: ["1"] }, services(fresh(), directory, url =>
      quickFilterPage(url, [quickFilter(1, "Mine", 0, "assignee = currentUser()")]) ?? new Response(null, { status: 400 })));
    expect(kanban).toMatchObject({ outcome: "failed", reason: "not-configured", boardFilters: [] });
    expect(kanban.diagnostic).toContain("does not use sprints");

    // An unknown status in the list or in a ticked filter is not-found, naming both.
    const status = await run(primary, "open", undefined, { tracker: "jira", boardFilter: ["1"], status: "Ready" }, services(fresh(), directory, url =>
      quickFilterPage(url, [quickFilter(1, "Mine", 0, "status = Gone")])
        ?? Response.json({ errorMessages: ["The value 'Gone' does not exist for the field 'status'."] }, { status: 400 })));
    expect(status).toMatchObject({ outcome: "failed", reason: "not-found",
      diagnostic: "Jira has no status with the --status name, or a ticked board custom filter names one it does not have; check both." });

    const rejected = await run(primary, "open", undefined, { tracker: "jira", boardFilter: ["1"] }, services(fresh(), directory, url =>
      quickFilterPage(url, [quickFilter(1, "Broken", 0, "nonsense = (")]) ?? Response.json({ errorMessages: [`secret ${jiraToken}`] }, { status: 400 })));
    expect(rejected).toMatchObject({ outcome: "failed", reason: "failed",
      diagnostic: "Jira rejected the board's custom filters with this list; check the filters on the board." });
    noSecrets(rejected);
  });
});

test("a list with --board-filter reads person fields, blockers and pull requests like the other Jira lists", async () => {
  await withFixture(async ({ primary, directory }) => {
    const blocker = { type: { name: "Blocks", inward: "is blocked by", outward: "blocks" },
      inwardIssue: { key: "ENG-9", fields: { summary: "Title ENG-9", status: { name: "To Do", statusCategory: { key: "new" } } } } };
    const record = await run(primary, "open", undefined, { tracker: "jira", boardFilter: ["1"], personField: ["Reviewer"] }, services(fresh(), directory, url => {
      const panel = jiraPanel(url, { "ENG-1": "10001" }, { 10001: { bitbucket: [bitbucketPull("1633")] } });
      if (panel !== null) return panel;
      const quick = quickFilterPage(url, [quickFilter(1, "Mine", 0, "assignee = currentUser()")]);
      if (quick !== null) return quick;
      if (url.pathname === "/rest/api/3/field") return Response.json([{ id: "customfield_1", name: "Reviewer", schema: { type: "user" } }]);
      if (url.pathname === "/rest/api/3/myself") return Response.json({ accountId: "me" });
      expect(url.pathname).toBe("/rest/agile/1.0/board/12/issue");
      expect(url.searchParams.get("fields")).toContain("customfield_1");
      return Response.json({ startAt: 0, maxResults: 50, total: 1, issues: [{ ...jiraIssue("ENG-1"), fields: { ...jiraIssue("ENG-1").fields, issuelinks: [blocker],
        customfield_1: { accountId: "me", displayName: "Me" } } }] });
    }));
    expect(record).toMatchObject({ outcome: "found", boardFilters: [{ id: "1", name: "Mine" }] });
    expect(record.issues[0]!.personFields).toEqual({ Reviewer: { me: true, names: ["Me"] } });
    expect(record.issues[0]).toMatchObject({ blocked: true, blockedBy: [{ key: "ENG-9", title: "Title ENG-9", url: "https://acme.atlassian.net/browse/ENG-9" }],
      pullRequests: [{ number: 1633, branch: "ENG-7-fix" }] });
  });
});

/** A saved filter as Jira's filter endpoints answer it with the owner expanded, shaped after Atlassian's documented examples. */
const savedFilter = (id: string, name: string, owner: string | null = "Ada", accountId = "ada-1") => ({ id, name,
  self: `https://acme.atlassian.net/rest/api/3/filter/${id}`, jql: "project = ENG",
  ...(owner === null ? {} : { owner: { accountId, displayName: owner, active: true } }) });

/** Answers the starred, owned and search reads; `search` answers one page from the offset asked for. */
const filterAnswers = (starred: object[], owned: object[], search: (startAt: number) => object): Answer => url => {
  expect(url.searchParams.get("expand") ?? "owner").toBe("owner");
  if (url.pathname === "/rest/api/3/filter/favourite") return Response.json(starred);
  if (url.pathname === "/rest/api/3/filter/my") return Response.json(owned);
  expect(url.pathname).toBe("/rest/api/3/filter/search");
  expect(url.searchParams.get("maxResults")).toBe("50");
  return Response.json(search(Number(url.searchParams.get("startAt"))));
};

test("filters lists starred, owned and shared saved filters once each, in that order, from every page", async () => {
  await withFixture(async ({ primary, directory, all }) => {
    // Saved filters need only the Jira site: no board and no project.
    await writeFile(join(primary, ".timber.toml"), `default_tracker = "jira"\n[jira]\nsite_url = "https://acme.atlassian.net"\n`);
    const before = await snapshot(directory, all);
    const seen = fresh();
    const record = await run(primary, "filters", undefined, {}, services(seen, directory, filterAnswers(
      [savedFilter("40", "zeta", "Grace", "grace-1"), savedFilter("41", "Mine starred")],
      [savedFilter("41", "Mine starred"), savedFilter("30", "beta"), savedFilter("31", "Alpha")],
      startAt => startAt === 0
        // Jira sends fewer than asked, so the next page starts where this one ended.
        ? { startAt: 0, maxResults: 50, total: 5, isLast: false, values: [savedFilter("31", "Alpha"), savedFilter("10174", "Needs My attention", "  ", "bob-1")] }
        : { startAt, maxResults: 50, total: 5, isLast: true, values: [savedFilter("12", "another one", null), savedFilter("40", "zeta", "Grace", "grace-1"),
          savedFilter("13", "Zulu")] })));
    expect(record).toMatchObject({ query: "filters", tracker: "jira", outcome: "found", sprint: null, issues: [], boardFilters: [], truncated: false,
      reason: null, diagnostic: null });
    expect(record.filters).toEqual([
      { id: "41", name: "Mine starred", owner: "Ada", mine: true, starred: true },
      { id: "40", name: "zeta", owner: "Grace", mine: false, starred: true },
      { id: "31", name: "Alpha", owner: "Ada", mine: true, starred: false },
      { id: "30", name: "beta", owner: "Ada", mine: true, starred: false },
      { id: "12", name: "another one", owner: null, mine: false, starred: false },
      // A blank display name gives way to the account ID.
      { id: "10174", name: "Needs My attention", owner: "bob-1", mine: false, starred: false },
      { id: "13", name: "Zulu", owner: "Ada", mine: false, starred: false },
    ]);
    const searches = seen.requests.filter(request => new URL(request.url).pathname === "/rest/api/3/filter/search");
    expect(searches.map(request => new URL(request.url).searchParams.get("startAt"))).toEqual(["0", "2"]);
    expect(seen.requests).toHaveLength(4);
    expect(seen.requests.every(request => request.init.method === "GET")).toBeTrue();
    noSecrets(record);
    expect(await snapshot(directory, all)).toBe(before);

    // No filter at all is found, with an empty list.
    const empty = await run(primary, "filters", undefined, { tracker: "jira" }, services(fresh(), directory,
      filterAnswers([], [], () => ({ startAt: 0, maxResults: 50, total: 0, isLast: true, values: [] }))));
    expect(empty).toMatchObject({ outcome: "found", filters: [], truncated: false });

    for (const [answer, reason] of [[() => new Response(null, { status: 401 }), "sign-in-needed"], [() => new Response(null, { status: 403 }), "forbidden"],
      [() => new Response(null, { status: 404 }), "not-found"], [() => Response.json([{ id: "x", name: "Bad" }]), "failed"],
      [filterAnswers([], [], () => ({ values: [{ id: 7, name: "Number ID" }] })), "failed"]] as const) {
      const failed = await run(primary, "filters", undefined, { tracker: "jira" }, services(fresh(), directory, answer));
      expect(failed).toMatchObject({ outcome: "failed", reason, filters: [] });
    }
  });
});

test("filters stops at 200, keeping every starred and owned filter, and marks the rest truncated", async () => {
  await withFixture(async ({ primary, directory }) => {
    const shared = (startAt: number, total: number) => ({ startAt, maxResults: 50, total, isLast: startAt + 50 >= total,
      values: Array.from({ length: Math.min(50, total - startAt) }, (_unused, index) => savedFilter(String(1000 + startAt + index), `Shared ${String(startAt + index).padStart(3, "0")}`)) });
    const seen = fresh();
    const many = await run(primary, "filters", undefined, { tracker: "jira" }, services(seen, directory,
      filterAnswers([savedFilter("7", "zz starred")], [savedFilter("8", "zz owned")], startAt => shared(startAt, 1000))));
    expect(many).toMatchObject({ outcome: "found", truncated: true });
    expect(many.filters).toHaveLength(200);
    expect(many.filters.slice(0, 3).map(filter => filter.id)).toEqual(["7", "8", "1000"]);
    expect(many.filters.at(-1)!.name).toBe("Shared 197");
    // Reading stops once more than 200 are known (two plus four pages of shared ones), not at the end of Jira's list.
    expect(seen.requests.filter(request => new URL(request.url).pathname === "/rest/api/3/filter/search")).toHaveLength(4);

    // Exactly 200 is whole.
    const exact = await run(primary, "filters", undefined, { tracker: "jira" }, services(fresh(), directory,
      filterAnswers([], [], startAt => shared(startAt, 200))));
    expect(exact).toMatchObject({ outcome: "found", truncated: false });
    expect(exact.filters).toHaveLength(200);
  });
});

test("--filter narrows open, assigned and sprint with each saved filter, beside board filters, and names the ones applied", async () => {
  await withFixture(async ({ primary, directory }) => {
    const names: Record<string, string> = { 10174: "Needs My attention", 22: "Backend" };
    /** Answers the saved filters, the board's custom filters and sprints, and both issue searches, recording each query. */
    const answer = (jqls: string[], sprints: object[] = [{ id: 301, name: "ENG Sprint 9" }]): Answer => url => {
      const panel = jiraPanel(url, {}, {});
      if (panel !== null) return panel;
      const quick = quickFilterPage(url, [quickFilter(2, "Bugs", 0, `labels = "needs triage" ORDER BY Rank`)]);
      if (quick !== null) return quick;
      const saved = /^\/rest\/api\/3\/filter\/([0-9]+)$/u.exec(url.pathname)?.[1];
      if (saved !== undefined) return Response.json(savedFilter(saved, names[saved]!));
      if (url.pathname === "/rest/agile/1.0/board/12/sprint") return Response.json({ values: sprints });
      jqls.push(url.searchParams.get("jql")!);
      if (url.pathname === "/rest/agile/1.0/board/12/issue") return Response.json({ startAt: 0, maxResults: 50, total: 1, issues: [jiraIssue("ENG-1")] });
      expect(url.pathname).toBe("/rest/api/3/search/jql");
      return Response.json({ issues: [jiraIssue("ENG-1")] });
    };

    const openJql: string[] = [];
    const seen = fresh();
    const open = await run(primary, "open", undefined, { tracker: "jira", filter: ["10174", "22", "10174"], label: "ui" }, services(seen, directory, answer(openJql)));
    expect(openJql).toEqual([`project = "ENG" AND (filter = 10174) AND (filter = 22) AND labels = "ui" AND statusCategory != Done ORDER BY created DESC`]);
    expect(open).toMatchObject({ query: "open", outcome: "found", boardFilters: [],
      filters: [{ id: "10174", name: "Needs My attention" }, { id: "22", name: "Backend" }] });
    expect(open.issues.map(issue => issue.key)).toEqual(["ENG-1"]);
    expect(seen.requests.every(request => request.init.method === "GET")).toBeTrue();

    const assignedJql: string[] = [];
    const assigned = await run(primary, "assigned", undefined, { tracker: "jira", filter: ["22"], milestone: "none" }, services(fresh(), directory, answer(assignedJql)));
    expect(assignedJql).toEqual([`project = "ENG" AND (filter = 22) AND assignee = currentUser() AND fixVersion is EMPTY AND statusCategory != Done ORDER BY updated DESC`]);
    expect(assigned.filters).toEqual([{ id: "22", name: "Backend" }]);

    const sprintJql: string[] = [];
    const sprint = await run(primary, "sprint", undefined, { tracker: "jira", filter: ["22"], assigned: true }, services(fresh(), directory, answer(sprintJql)));
    expect(sprintJql).toEqual(["sprint in (301) AND (filter = 22) AND assignee = currentUser() ORDER BY Rank ASC"]);
    expect(sprint).toMatchObject({ outcome: "found", sprint: { source: "jira-board" }, filters: [{ id: "22", name: "Backend" }] });

    // With board custom filters, the saved filters follow them; the board's own list is read.
    const bothJql: string[] = [];
    const both = await run(primary, "open", undefined, { tracker: "jira", filter: ["22"], boardFilter: ["2"] }, services(fresh(), directory, answer(bothJql)));
    expect(bothJql).toEqual([`(labels = "needs triage") AND (filter = 22) AND statusCategory != Done ORDER BY created DESC`]);
    expect(both).toMatchObject({ outcome: "found", boardFilters: [{ id: "2", name: "Bugs" }], filters: [{ id: "22", name: "Backend" }] });
    const boardAssignedJql: string[] = [];
    await run(primary, "assigned", undefined, { tracker: "jira", filter: ["22"], boardFilter: ["2"] }, services(fresh(), directory, answer(boardAssignedJql)));
    expect(boardAssignedJql).toEqual([`(labels = "needs triage") AND (filter = 22) AND assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC`]);
    const boardSprintJql: string[] = [];
    const boardSprint = await run(primary, "sprint", undefined, { tracker: "jira", filter: ["22", "10174"], boardFilter: ["2"], assigned: true },
      services(fresh(), directory, answer(boardSprintJql)));
    expect(boardSprintJql).toEqual([`(labels = "needs triage") AND (filter = 22) AND (filter = 10174) AND sprint in (301) AND assignee = currentUser() ORDER BY Rank ASC`]);
    expect(boardSprint).toMatchObject({ outcome: "found", boardFilters: [{ id: "2" }], filters: [{ id: "22" }, { id: "10174" }] });

    // No active sprint is none, and names no filter.
    const idle = await run(primary, "sprint", undefined, { tracker: "jira", filter: ["22"] }, services(fresh(), directory, answer([], [])));
    expect(idle).toMatchObject({ outcome: "none", filters: [], issues: [] });

    // A saved sprint query wraps, keeping its order last; no board and no project are needed for open.
    await writeFile(join(primary, ".timber.toml"), `default_tracker = "jira"\n[jira]\nsite_url = "https://acme.atlassian.net"\nsprint_jql = "sprint in openSprints() ORDER BY Rank"\n`);
    const savedSprintJql: string[] = [];
    const savedSprint = await run(primary, "sprint", undefined, { filter: ["22"] }, services(fresh(), directory, answer(savedSprintJql)));
    expect(savedSprintJql).toEqual(["(sprint in openSprints()) AND (filter = 22) ORDER BY Rank"]);
    expect(savedSprint).toMatchObject({ outcome: "found", sprint: { source: "jira-jql" }, filters: [{ id: "22", name: "Backend" }] });
    const bareJql: string[] = [];
    const bare = await run(primary, "open", undefined, { filter: ["10174"] }, services(fresh(), directory, answer(bareJql)));
    expect(bareJql).toEqual(["(filter = 10174) AND statusCategory != Done ORDER BY created DESC"]);
    expect(bare).toMatchObject({ outcome: "found", filters: [{ id: "10174", name: "Needs My attention" }] });
    // An empty match is found, not none.
    const nothing = await run(primary, "open", undefined, { filter: ["10174"] }, services(fresh(), directory, url =>
      url.pathname === "/rest/api/3/filter/10174" ? Response.json(savedFilter("10174", "Needs My attention")) : Response.json({ issues: [] })));
    expect(nothing).toMatchObject({ outcome: "found", issues: [], filters: [{ id: "10174" }] });

    // Without --filter, open still needs a project, and lists read as before with no filter named.
    const noProject = await run(primary, "open", undefined, {}, services(fresh(), directory, noFetch));
    expect(noProject).toMatchObject({ outcome: "failed", reason: "not-configured", filters: [] });
  });
});

test("an unknown saved filter ID is not-found, read before the sprint, and a rejected list never shows Jira's text", async () => {
  await withFixture(async ({ primary, directory }) => {
    for (const status of [400, 404]) {
      const seen = fresh();
      const unknown = await run(primary, "sprint", undefined, { tracker: "jira", filter: ["22", "99"] }, services(seen, directory, url =>
        url.pathname === "/rest/api/3/filter/22" ? Response.json(savedFilter("22", "Backend")) : Response.json({ errorMessages: [`gone ${jiraToken}`] }, { status })));
      expect(unknown).toMatchObject({ outcome: "failed", reason: "not-found", filters: [], sprint: null, issues: [],
        diagnostic: "Jira has no saved filter with ID 99, or it is not shared with this login; list them with filters." });
      expect(seen.requests.map(request => new URL(request.url).pathname).sort()).toEqual(["/rest/api/3/filter/22", "/rest/api/3/filter/99"]);
      noSecrets(unknown);
    }
    for (const [status, reason] of [[401, "sign-in-needed"], [403, "forbidden"]] as const) {
      const failed = await run(primary, "open", undefined, { tracker: "jira", filter: ["22"] }, services(fresh(), directory, () => new Response(null, { status })));
      expect(failed).toMatchObject({ outcome: "failed", reason, filters: [] });
    }
    const odd = await run(primary, "open", undefined, { tracker: "jira", filter: ["22"] }, services(fresh(), directory, () => Response.json(savedFilter("23", "Other"))));
    expect(odd).toMatchObject({ outcome: "failed", reason: "failed" });

    // An unknown board filter is named before an unknown saved filter.
    const bothUnknown = await run(primary, "open", undefined, { tracker: "jira", filter: ["99"], boardFilter: ["9"] }, services(fresh(), directory, url =>
      quickFilterPage(url, []) ?? new Response(null, { status: 400 })));
    expect(bothUnknown).toMatchObject({ reason: "not-found" });
    expect(bothUnknown.diagnostic).toContain("no custom filter with ID 9");

    /** Answers saved filter 22, and `search` for every other request. */
    const known = (search: () => Response): Answer => url => url.pathname === "/rest/api/3/filter/22" ? Response.json(savedFilter("22", "Backend")) : search();
    const rejected = await run(primary, "open", undefined, { tracker: "jira", filter: ["22"] }, services(fresh(), directory,
      known(() => Response.json({ errorMessages: [`secret ${jiraToken}`] }, { status: 400 }))));
    expect(rejected).toMatchObject({ outcome: "failed", reason: "failed", diagnostic: "Jira rejected the open issues query; check [jira].project. A ticked saved filter may be the cause too; check the filters in Jira." });
    noSecrets(rejected);
    const status = await run(primary, "open", undefined, { tracker: "jira", filter: ["22"], status: "Ready" }, services(fresh(), directory,
      known(() => Response.json({ errorMessages: ["The value 'Gone' does not exist for the field 'status'."] }, { status: 400 }))));
    expect(status).toMatchObject({ outcome: "failed", reason: "not-found",
      diagnostic: "Jira has no status with the --status name, or a ticked saved filter names one it does not have; check both." });

    // Through the board, the diagnostics name both kinds of filter.
    const board = (rejection: () => Response): Answer => url => quickFilterPage(url, [quickFilter(1, "Mine", 0, "assignee = currentUser()")])
      ?? (url.pathname === "/rest/api/3/filter/22" ? Response.json(savedFilter("22", "Backend")) : rejection());
    const boardRejected = await run(primary, "open", undefined, { tracker: "jira", filter: ["22"], boardFilter: ["1"] }, services(fresh(), directory,
      board(() => Response.json({ errorMessages: ["nope"] }, { status: 400 }))));
    expect(boardRejected.diagnostic).toBe("Jira rejected the board's custom filters or the saved filters with this list; check both.");
    const boardStatus = await run(primary, "open", undefined, { tracker: "jira", filter: ["22"], boardFilter: ["1"], status: "Ready" }, services(fresh(), directory,
      board(() => Response.json({ errorMessages: ["The value 'Gone' does not exist for the field 'status'."] }, { status: 400 }))));
    expect(boardStatus).toMatchObject({ reason: "not-found",
      diagnostic: "Jira has no status with the --status name, or a ticked board custom filter or saved filter names one it does not have; check both." });
  });
});

/** A GitHub assignee as GET /repos/{owner}/{repo}/assignees answers it: a simple user, with no display name. */
const githubAssignee = (login: string) => ({ login, id: login.length, type: "User", site_admin: false });

test("people on GitHub lists the repository's assignees from every page, marks the login, and changes nothing", async () => {
  await withFixture(async ({ primary, directory, all }) => {
    const before = await snapshot(directory, all);
    const seen = fresh();
    const record = await run(primary, "people", undefined, { tracker: "github" }, services(seen, directory, url => {
      if (url.href === "https://api.github.com/user") return Response.json({ login: "OCTO" });
      if (url.searchParams.get("page") === null) {
        expect(url.pathname).toBe("/repos/acme/widgets/assignees");
        expect(url.searchParams.get("per_page")).toBe("100");
        return Response.json([githubAssignee("zed"), githubAssignee("octo")],
          { headers: { link: '<https://api.github.com/repositories/1/assignees?per_page=100&page=2>; rel="next"' } });
      }
      expect(url.href).toBe("https://api.github.com/repositories/1/assignees?per_page=100&page=2");
      return Response.json([githubAssignee("Ada"), githubAssignee("octo")]);
    }));
    expect(record).toMatchObject({ query: "people", tracker: "github", outcome: "found", sprint: null, issues: [], boardFilters: [],
      truncated: false, reason: null, diagnostic: null });
    expect(record.people).toEqual([
      { id: "Ada", name: "Ada", me: false },
      { id: "octo", name: "octo", me: true },
      { id: "zed", name: "zed", me: false },
    ]);
    expect(seen.requests.map(request => request.init.method)).toEqual(["GET", "GET", "GET"]);
    noSecrets(record);

    // A login that cannot read its own account still lists everyone, with me unknown.
    const unknown = await run(primary, "people", undefined, { tracker: "github" }, services(fresh(), directory, url =>
      url.pathname === "/user" ? new Response(null, { status: 403 }) : Response.json([githubAssignee("octo")])));
    expect(unknown).toMatchObject({ outcome: "found", people: [{ id: "octo", name: "octo", me: null }] });

    // GitHub still has a next page after the last one Timber reads: the list is cut off and says so.
    let pages = 0;
    const cut = await run(primary, "people", undefined, { tracker: "github" }, services(fresh(), directory, url => {
      if (url.pathname === "/user") return Response.json({ login: "nobody" });
      pages++;
      return Response.json([githubAssignee(`user${pages}`)], { headers: { link: `<https://api.github.com/x?page=${pages + 1}>; rel="next"` } });
    }));
    expect(cut).toMatchObject({ outcome: "found", truncated: true });
    expect(cut.people).toHaveLength(pages);

    // A repository with no assignees is found and empty; the account is not read.
    const noneSeen = fresh();
    const none = await run(primary, "people", undefined, { tracker: "github" }, services(noneSeen, directory, () => Response.json([])));
    expect(none).toMatchObject({ outcome: "found", people: [], truncated: false });
    expect(noneSeen.requests).toHaveLength(1);

    for (const [answer, reason] of [[() => new Response(null, { status: 401 }), "sign-in-needed"], [() => new Response(null, { status: 403 }), "forbidden"],
      [() => new Response(null, { status: 404 }), "not-found"], [() => Response.json([{ id: 1 }]), "failed"], [() => Response.json({}), "failed"]] as const) {
      const failed = await run(primary, "people", undefined, { tracker: "github" }, services(fresh(), directory, answer));
      expect(failed).toMatchObject({ query: "people", outcome: "failed", reason, people: [], truncated: false });
      noSecrets(failed);
    }
    expect(await snapshot(directory, all)).toBe(before);
  });
});

/** A user as GET /rest/api/3/user/assignable/search answers, shaped after Atlassian's documented User. */
const jiraUser = (accountId: string, displayName: string, active = true) => ({ accountId, accountType: "atlassian", displayName, active,
  self: `https://acme.atlassian.net/rest/api/3/user?accountId=${accountId}` });

test("people on Jira reads every range of assignable users in [jira].project, keeps active ones once, and marks the login", async () => {
  await withFixture(async ({ primary, directory, all }) => {
    const before = await snapshot(directory, all);
    const seen = fresh();
    /** Jira filters each range after taking it, so ranges come back short or empty with more after them. */
    const ranges: Record<string, object[]> = {
      0: [jiraUser("acc-b", "Bea"), jiraUser("acc-gone", "Gone", false)],
      100: [],
      300: [jiraUser("acc-me", "Me"), jiraUser("acc-b", "Bea"), jiraUser("acc-blank", " ")],
      700: [jiraUser("acc-a", "ada")],
    };
    const answer = (last: object[] = []): Answer => url => {
      if (url.pathname === "/rest/api/3/myself") return Response.json({ accountId: "acc-me" });
      expect(url.pathname).toBe("/rest/api/3/user/assignable/search");
      expect(url.searchParams.get("project")).toBe("ENG");
      expect(url.searchParams.get("maxResults")).toBe("100");
      const start = url.searchParams.get("startAt")!;
      return Response.json(start === "900" ? last : ranges[start] ?? []);
    };
    const record = await run(primary, "people", undefined, {}, services(seen, directory, answer()));
    expect(record).toMatchObject({ query: "people", tracker: "jira", outcome: "found", issues: [], truncated: false, reason: null });
    expect(record.people).toEqual([
      { id: "acc-blank", name: "acc-blank", me: false },
      { id: "acc-a", name: "ada", me: false },
      { id: "acc-b", name: "Bea", me: false },
      { id: "acc-me", name: "Me", me: true },
    ]);
    const starts = seen.requests.map(request => new URL(request.url)).filter(url => url.pathname.endsWith("/search"))
      .map(url => Number(url.searchParams.get("startAt"))).sort((a, b) => a - b);
    expect(starts).toEqual([0, 100, 200, 300, 400, 500, 600, 700, 800, 900]);
    expect(seen.requests.every(request => request.init.method === "GET")).toBeTrue();
    noSecrets(record);

    // Someone in the last range Jira looks at means the site may have users Jira never returns.
    const cut = await run(primary, "people", undefined, {}, services(fresh(), directory, answer([jiraUser("acc-z", "Zoe")])));
    expect(cut).toMatchObject({ outcome: "found", truncated: true });

    // An account Jira will not name leaves me unknown, without failing the list.
    const unknown = await run(primary, "people", undefined, {}, services(fresh(), directory, url =>
      url.pathname === "/rest/api/3/myself" ? Response.json({}) : answer()(url, {})));
    expect(unknown.people.map(person => person.me)).toEqual([null, null, null, null]);

    for (const [response, reason] of [[() => new Response(null, { status: 401 }), "sign-in-needed"], [() => new Response(null, { status: 403 }), "forbidden"],
      [() => new Response(null, { status: 404 }), "not-found"], [() => Response.json([{ displayName: "No ID" }]), "failed"],
      [() => Response.json({ values: [] }), "failed"]] as const) {
      const failed = await run(primary, "people", undefined, {}, services(fresh(), directory, response));
      expect(failed).toMatchObject({ outcome: "failed", reason, people: [] });
      noSecrets(failed);
    }
    expect(await snapshot(directory, all)).toBe(before);
  });
});

/** Answers one page of the Linear team members query. */
const linearMembers = (nodes: object[], hasNextPage = false, endCursor: string | null = null) =>
  Response.json({ data: { teams: { nodes: [{ members: { pageInfo: { hasNextPage, endCursor }, nodes } }] } } });
const linearMember = (id: string, displayName: string, extra: object = {}) => ({ id, name: `Full ${displayName}`, displayName, isMe: false, active: true, ...extra });

test("people on Linear lists the members of [linear].team from every page, leaving out inactive accounts", async () => {
  await withFixture(async ({ primary, directory, all }) => {
    const before = await snapshot(directory, all);
    const seen = fresh();
    const record = await run(primary, "people", undefined, { tracker: "linear" }, services(seen, directory, (_url, init) => {
      const { query, variables } = graphqlBody(init);
      expect(query).toStartWith("query TimberLinearPeople(");
      expect(query).not.toContain("mutation");
      expect(variables).toMatchObject({ team: "LIN", first: 250 });
      if (variables.after === null) {
        return linearMembers([linearMember("u-me", "me", { isMe: true }), linearMember("u-off", "off", { active: false })], true, "c1");
      }
      expect(variables.after).toBe("c1");
      return linearMembers([linearMember("u-a", "Ada"), linearMember("u-blank", " "), linearMember("u-me", "me", { isMe: true })]);
    }));
    expect(record).toMatchObject({ query: "people", tracker: "linear", outcome: "found", issues: [], truncated: false, reason: null });
    expect(record.people).toEqual([
      { id: "u-a", name: "Ada", me: false },
      // A blank display name falls back to the full name.
      { id: "u-blank", name: "Full", me: false },
      { id: "u-me", name: "me", me: true },
    ]);
    expect(seen.requests).toHaveLength(2);
    noSecrets(record);

    // More members than Timber reads: the list is cut off and says so.
    let pages = 0;
    const cut = await run(primary, "people", undefined, { tracker: "linear" }, services(fresh(), directory, () =>
      linearMembers([linearMember(`u-${++pages}`, `User ${pages}`)], true, `c${pages}`)));
    expect(cut).toMatchObject({ outcome: "found", truncated: true });
    expect(cut.people).toHaveLength(4);

    for (const [response, reason] of [
      [() => Response.json({ data: { teams: { nodes: [] } } }), "not-found"],
      [() => new Response(null, { status: 401 }), "sign-in-needed"],
      [() => Response.json({ data: { teams: { nodes: [{ members: { nodes: [{ id: "u" }] } }] } } }), "failed"],
      [() => linearMembers([], true, null), "failed"],
    ] as const) {
      const failed = await run(primary, "people", undefined, { tracker: "linear" }, services(fresh(), directory, response));
      expect(failed).toMatchObject({ outcome: "failed", reason, people: [] });
      noSecrets(failed);
    }
    expect(await snapshot(directory, all)).toBe(before);
  });
});

test("people is not-configured without [jira].project or [linear].team, or a tracker, and reads no login", async () => {
  await withFixture(async ({ primary, directory }) => {
    await writeFile(join(primary, ".timber.toml"), `[jira]\nsite_url = "https://acme.atlassian.net"\nboard = 12\n[linear]\n`);
    const refuse = { githubToken: async () => { throw new Error("must not read a login"); },
      jiraCredentials: async () => { throw new Error("must not read a login"); },
      linearToken: async () => { throw new Error("must not read a login"); } };
    for (const [options, diagnostic] of [[{ tracker: "jira" }, "[jira].project"], [{ tracker: "linear" }, "[linear].team"],
      [{}, "No tracker named"]] as const) {
      const seen = fresh();
      const record = await run(primary, "people", undefined, options, services(seen, directory, noFetch, refuse));
      expect(record).toMatchObject({ query: "people", outcome: "failed", reason: "not-configured", people: [] });
      expect(record.diagnostic).toContain(diagnostic);
      expect(seen).toEqual({ requests: [], logins: 0 });
    }
  });
});
