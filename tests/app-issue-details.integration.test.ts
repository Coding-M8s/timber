import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";
import type { IssueDetailsRecord } from "../src/app-issue-details/details";
import { readIssueDetails } from "../src/app-issue-details/read";
import type { IssueDetailsServices } from "../src/app-issue-details/read";
import { loadRepositoryConfig } from "../src/config";
import { resolveGithubRepository } from "../src/github/repository";
import { discoverRepository } from "../src/git/repository";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const githubToken = "ghp_SECRET_GITHUB_7c2f";
const linearToken = "lin_api_SECRET_LINEAR_41ab";
const jiraToken = "SECRET_JIRA_TOKEN_93de";
const jiraEmail = "secret.person@example.invalid";
const secrets = [githubToken, linearToken, jiraToken, jiraEmail, Buffer.from(`${jiraEmail}:${jiraToken}`).toString("base64")];

const jiraSettings = `[jira]
site_url = "https://acme.atlassian.net"
project = "ENG"
`;
const settings = `default_tracker = "jira"
${jiraSettings}[github]
project = "acme/5"
[linear]
team = "LIN"
`;

interface Sent { method: string; url: URL; body: unknown }
/** Answers one request; undefined means the test did not expect it. */
type Answer = (request: Sent) => Response | Promise<Response> | undefined;

function services(sent: Sent[], home: string, answer: Answer, timeoutMs = 5_000, logins = { count: 0 }): IssueDetailsServices {
  const env = { XDG_CONFIG_HOME: join(home, "config"), JIRA_EMAIL: jiraEmail, JIRA_API_TOKEN: jiraToken };
  return {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository, env),
    githubRepository: (repository, config) => resolveGithubRepository(repository, config),
    timeoutMs,
    trackers: {
      env,
      fetch: async (url, init) => {
        const request = { method: init.method ?? "GET", url: new URL(url), body: init.body === undefined ? undefined : JSON.parse(String(init.body)) };
        sent.push(request);
        const response = await answer(request);
        if (response === undefined) throw new Error(`unexpected request ${request.method} ${url}`);
        return response;
      },
      githubToken: async () => { logins.count++; return githubToken; },
      linearToken: async () => { logins.count++; return linearToken; },
      jiraCredentials: async () => { logins.count++; return null; },
    },
  };
}

async function withFixture(run: (primary: string, directory: string) => Promise<void>, config = settings) {
  await withRepository(async (primary, directory) => {
    await git(primary, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    await writeFile(join(primary, ".timber.toml"), config);
    await mkdir(join(directory, "config"));
    await run(primary, directory);
  });
}

/** Only reads: GETs and GraphQL queries. */
const isRead = (request: Sent) => request.method === "GET"
  || (request.method === "POST" && request.url.pathname.endsWith("/graphql") && !JSON.stringify(request.body).includes("mutation"));

/** Reads one issue's details and checks no login value reaches the record and nothing is written. */
async function details(key: string, tracker: string | undefined, answer: Answer, options: { config?: string; timeoutMs?: number } = {}) {
  let result!: { record: IssueDetailsRecord; sent: Sent[] };
  await withFixture(async (primary, directory) => {
    const sent: Sent[] = [];
    const record = await readIssueDetails(primary, key, tracker === undefined ? {} : { tracker }, services(sent, directory, answer, options.timeoutMs));
    const text = JSON.stringify(record);
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(sent.filter(request => !isRead(request))).toEqual([]);
    result = { record, sent };
  }, options.config);
  return result;
}

const failed = (record: IssueDetailsRecord) => ({ outcome: record.outcome, reason: record.reason, issue: record.issue });

// GitHub

const comment = (id: number, author: object | null = { login: `user${id}`, name: null }) =>
  ({ id: `IC_${id}`, createdAt: `2026-01-0${id}T10:00:00Z`, body: `Comment **${id}**`, author });

function github(options: { issue?: object | null; project?: object | null; projectErrors?: object[]; items?: object[] } = {}): Answer {
  return request => {
    expect(`${request.method} ${request.url.href}`).toBe("POST https://api.github.com/graphql");
    const { query, variables } = request.body as { query: string; variables: Record<string, unknown> };
    if (query.includes("TimberIssueDetails(")) {
      expect(variables).toEqual({ owner: "acme", name: "widgets", number: 12 });
      expect(query).toContain("comments(last: 50)");
      return Response.json({ data: { repository: { issue: options.issue === undefined ? {
        url: "https://github.com/acme/widgets/issues/12", title: "Fix the login", body: "## Steps\n\n1. Open", state: "OPEN",
        assignees: { nodes: [{ login: "octo" }, { login: "cat" }] },
        comments: { totalCount: 60, nodes: [comment(1, { login: "ana", name: "Ana Lee" }), comment(2, null), comment(3)] },
      } : options.issue } } });
    }
    if (query.includes("TimberIssueProjectDetails(")) {
      expect(variables).toEqual({ owner: "acme", name: "widgets", number: 12, projectOwner: "acme", project: 5 });
      if (options.projectErrors) return Response.json({ errors: options.projectErrors });
      return Response.json({ data: {
        repositoryOwner: { projectV2: options.project === undefined ? { id: "P_5", field: { options: [{ name: "Todo" }, { name: "In Progress" },
          { name: "Review" }, { name: "Done" }] } } : options.project },
        repository: { issue: { projectItems: { nodes: options.items ?? [
          { project: { id: "P_9" }, status: { name: "Done" }, priority: { name: "P0" } },
          { project: { id: "P_5" }, status: { name: "Review" }, priority: { name: "P1" } }] } } },
      } });
    }
    return undefined;
  };
}

test("a GitHub issue without a project has Open and Closed, no priority, and its latest comments", async () => {
  const { record, sent } = await details("#12", "github", github(), { config: "[github]\n" });
  expect(record).toEqual({ schemaVersion: 1, key: "12", tracker: "github", outcome: "found", reason: null, diagnostic: null, issue: {
    tracker: "github", key: "12", url: "https://github.com/acme/widgets/issues/12", title: "Fix the login",
    status: { name: "Open", category: "open" }, assignee: "octo", description: "## Steps\n\n1. Open",
    projectStatus: null, priority: null, milestone: null,
    allowedStatuses: [{ name: "Open", category: "open" }, { name: "Closed", category: "closed" }],
    comments: [
      { id: "IC_1", author: { id: "ana", name: "Ana Lee" }, createdAt: "2026-01-01T10:00:00.000Z", body: "Comment **1**" },
      { id: "IC_2", author: null, createdAt: "2026-01-02T10:00:00.000Z", body: "Comment **2**" },
      { id: "IC_3", author: { id: "user3", name: "user3" }, createdAt: "2026-01-03T10:00:00.000Z", body: "Comment **3**" }],
    moreComments: true,
  } });
  expect(sent).toHaveLength(1);
});

test("a GitHub issue on [github].project has the board's Status options, its Status and its Priority", async () => {
  const { record, sent } = await details("12", "github", github({ issue: { url: "https://github.com/acme/widgets/issues/12", title: "Fix",
    body: null, state: "CLOSED", assignees: { nodes: [] }, comments: { totalCount: 0, nodes: [] } } }));
  expect(record.issue).toMatchObject({ status: { name: "Closed", category: "closed" }, assignee: null, description: null,
    projectStatus: "Review", priority: { name: "P1" }, comments: [], moreComments: false,
    allowedStatuses: [{ name: "Todo", category: "open" }, { name: "In Progress", category: "in-progress" },
      { name: "Review", category: "in-progress" }, { name: "Done", category: "closed" }] });
  expect(sent).toHaveLength(2);
});

test("a GitHub issue off the board, or a board without Priority, has no Status or priority", async () => {
  const off = await details("12", "github", github({ items: [{ project: { id: "P_9" }, status: { name: "Done" }, priority: { name: "P0" } }] }));
  expect(off.record.issue).toMatchObject({ projectStatus: null, priority: null });
  const none = await details("12", "github", github({ items: [{ project: { id: "P_5" }, status: { name: "Todo" }, priority: null }] }));
  expect(none.record.issue).toMatchObject({ projectStatus: "Todo", priority: null });
});

test("GitHub board problems fail the read with Timber's wording", async () => {
  const noStatus = await details("12", "github", github({ project: { id: "P_5", field: {} } }));
  expect(noStatus.record).toMatchObject({ outcome: "failed", reason: "not-configured", issue: null });
  expect(noStatus.record.diagnostic).toContain("no single select field named Status");
  const scope = await details("12", "github", github({ projectErrors: [{ type: "INSUFFICIENT_SCOPES", message: "SECRET text" }] }));
  expect(failed(scope.record)).toEqual({ outcome: "failed", reason: "forbidden", issue: null });
  expect(scope.record.diagnostic).toContain("read:project");
  expect(scope.record.diagnostic).not.toContain("SECRET");
  const gone = await details("12", "github", github({ project: null }));
  expect(failed(gone.record)).toEqual({ outcome: "failed", reason: "not-found", issue: null });
});

test("a missing GitHub issue, a rejected login and an unreadable answer fail", async () => {
  const missing = await details("12", "github", () => Response.json({ data: { repository: { issue: null } },
    errors: [{ type: "NOT_FOUND", message: "Could not resolve to an Issue" }] }));
  expect(failed(missing.record)).toEqual({ outcome: "failed", reason: "not-found", issue: null });
  expect(missing.sent).toHaveLength(1);
  const login = await details("12", "github", () => new Response("SECRET", { status: 401 }));
  expect(failed(login.record)).toEqual({ outcome: "failed", reason: "sign-in-needed", issue: null });
  const junk = await details("12", "github", () => Response.json({ data: { repository: { issue: { title: 7 } } } }));
  expect(failed(junk.record)).toEqual({ outcome: "failed", reason: "failed", issue: null });
});

// Jira

const adf = (text: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text, marks: [{ type: "strong" }] }] }] });
const jiraStatus = (name: string, key: string) => ({ name, statusCategory: { key } });

function jira(options: { issue?: object; comments?: object; transitions?: object[]; status?: number } = {}): Answer {
  return request => {
    expect(request.url.origin).toBe("https://acme.atlassian.net");
    expect(request.method).toBe("GET");
    if (options.status !== undefined) return new Response("{\"errorMessages\":[\"SECRET\"]}", { status: options.status });
    const at = request.url.pathname;
    if (at === "/rest/api/3/issue/ENG-7") {
      expect(request.url.searchParams.get("fields")).toBe("summary,status,assignee,description,priority");
      return Response.json(options.issue ?? { key: "ENG-7", fields: { summary: "Fix login", status: jiraStatus("In Progress", "indeterminate"),
        assignee: { displayName: "Ana Lee" }, description: adf("Why"), priority: { name: "High" } } });
    }
    if (at === "/rest/api/3/issue/ENG-7/transitions") {
      return Response.json({ transitions: options.transitions ?? [
        { id: "11", name: "Start review", to: jiraStatus("In Review", "indeterminate") },
        { id: "21", name: "Finish", to: jiraStatus("Done", "done") },
        { id: "22", name: "Close as done", to: jiraStatus("Done", "done") },
        { id: "31", name: "Back", to: jiraStatus("To Do", "new") }] });
    }
    if (at === "/rest/api/3/issue/ENG-7/comment") {
      expect(Object.fromEntries(request.url.searchParams)).toEqual({ orderBy: "-created", maxResults: "50" });
      return Response.json(options.comments ?? { total: 75, startAt: 0, maxResults: 50, comments: [
        { id: "10002", author: { accountId: "acc-2", displayName: "Bo" }, body: adf("second"), created: "2026-01-02T10:00:00.000+0100" },
        { id: "10001", body: adf("first"), created: "2026-01-01T10:00:00.000+0000" }] });
    }
    return undefined;
  };
}

test("a Jira issue has Markdown from ADF, its priority, its transitions' target statuses and the latest comments oldest first", async () => {
  const { record, sent } = await details("eng-7", undefined, jira());
  expect(record).toEqual({ schemaVersion: 1, key: "ENG-7", tracker: "jira", outcome: "found", reason: null, diagnostic: null, issue: {
    tracker: "jira", key: "ENG-7", url: "https://acme.atlassian.net/browse/ENG-7", title: "Fix login",
    status: { name: "In Progress", category: "in-progress" }, assignee: "Ana Lee", description: "**Why**",
    projectStatus: null, priority: { name: "High" }, milestone: null,
    allowedStatuses: [{ name: "In Review", category: "in-progress" }, { name: "Done", category: "closed" }, { name: "To Do", category: "open" }],
    comments: [
      { id: "10001", author: null, createdAt: "2026-01-01T10:00:00.000Z", body: "**first**" },
      { id: "10002", author: { id: "acc-2", name: "Bo" }, createdAt: "2026-01-02T09:00:00.000Z", body: "**second**" }],
    moreComments: true,
  } });
  expect(sent).toHaveLength(3);
});

test("a Jira issue without description, priority or more comments", async () => {
  const { record } = await details("ENG-7", "jira", jira({
    issue: { key: "ENG-7", fields: { summary: "Fix", status: jiraStatus("Done", "done"), assignee: null, description: null, priority: null } },
    comments: { total: 1, comments: [{ id: "1", author: { accountId: "acc-1" }, body: null, created: "not a time" }] }, transitions: [] }));
  expect(record.issue).toMatchObject({ description: null, priority: null, assignee: null, allowedStatuses: [], moreComments: false,
    comments: [{ id: "1", author: { id: "acc-1", name: "acc-1" }, createdAt: null, body: "" }] });
});

test("Jira failures are classified, and Jira without a site reads no login", async () => {
  for (const [status, reason] of [[404, "not-found"], [403, "forbidden"], [401, "sign-in-needed"], [500, "failed"]] as const) {
    const { record } = await details("ENG-7", "jira", jira({ status }));
    expect(failed(record)).toEqual({ outcome: "failed", reason, issue: null });
    expect(record.diagnostic).not.toContain("SECRET");
  }
  const junk = await details("ENG-7", "jira", jira({ transitions: [{ to: {} }] }));
  expect(failed(junk.record)).toEqual({ outcome: "failed", reason: "failed", issue: null });
  const unset = await details("ENG-7", "jira", () => undefined, { config: "[github]\n" });
  expect(failed(unset.record)).toEqual({ outcome: "failed", reason: "sign-in-needed", issue: null });
  expect(unset.sent).toEqual([]);
});

// Linear

/** Linear's `first` and `last` ends of one comment list, in the order Linear sends it. */
function connections(nodes: readonly object[]) {
  const end = (part: readonly object[], next: boolean, previous: boolean) => ({ pageInfo: { hasNextPage: next, hasPreviousPage: previous }, nodes: part });
  return { head: end(nodes.slice(0, 50), nodes.length > 50, false), tail: end(nodes.slice(-50), false, nodes.length > 50) };
}

function linear(issue: object | null = {}, extra: object = {}): Answer {
  return request => {
    expect(`${request.method} ${request.url.href}`).toBe("POST https://api.linear.app/graphql");
    const { query, variables } = request.body as { query: string; variables: Record<string, unknown> };
    expect(query).toContain("TimberLinearIssueDetails(");
    expect(variables).toEqual({ id: "LIN-3" });
    return Response.json({ data: { issue: issue === null ? null : {
      identifier: "LIN-3", url: "https://linear.app/acme/issue/LIN-3/fix", title: "Fix", description: "Some *text*", trashed: false,
      priority: 2, priorityLabel: "High", state: { name: "Todo", type: "unstarted" }, assignee: null,
      team: { states: { nodes: [{ name: "Done", type: "completed", position: 4 }, { name: "Backlog", type: "backlog", position: 0 },
        { name: "In Review", type: "started", position: 9 }, { name: "Canceled", type: "canceled", position: 5 },
        { name: "In Progress", type: "started", position: 2 }, { name: "Todo", type: "unstarted", position: 1 }] } },
      ...connections([
        { id: "c2", createdAt: "2026-01-02T10:00:00.000Z", body: "later", user: { id: "u1", displayName: "ana" } },
        { id: "c1", createdAt: "2026-01-01T10:00:00.000Z", body: "earlier", user: null }]),
      ...issue } }, ...extra });
  };
}

test("a Linear issue has its team's states in order, its priority and its comments oldest first", async () => {
  const { record, sent } = await details("lin-3", "linear", linear());
  expect(record).toEqual({ schemaVersion: 1, key: "LIN-3", tracker: "linear", outcome: "found", reason: null, diagnostic: null, issue: {
    tracker: "linear", key: "LIN-3", url: "https://linear.app/acme/issue/LIN-3/fix", title: "Fix",
    status: { name: "Todo", category: "open" }, assignee: null, description: "Some *text*",
    projectStatus: null, priority: { name: "High" }, milestone: null,
    allowedStatuses: [{ name: "Backlog", category: "open" }, { name: "Todo", category: "open" },
      { name: "In Progress", category: "in-progress" }, { name: "In Review", category: "in-progress" },
      { name: "Done", category: "closed" }, { name: "Canceled", category: "closed" }],
    comments: [
      { id: "c1", author: null, createdAt: "2026-01-01T10:00:00.000Z", body: "earlier" },
      { id: "c2", author: { id: "u1", name: "ana" }, createdAt: "2026-01-02T10:00:00.000Z", body: "later" }],
    moreComments: false,
  } });
  expect(sent).toHaveLength(1);
  const plain = await details("LIN-3", "linear", linear({ priority: 0, priorityLabel: "No priority", description: null, ...connections([]) }));
  expect(plain.record.issue).toMatchObject({ priority: null, description: null, comments: [], moreComments: false });
});

test("Linear's latest 50 comments are listed whichever way Linear orders them", async () => {
  const all = Array.from({ length: 120 }, (_value, index) => ({ id: `c${index}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(), body: `n${index}`, user: null }));
  for (const order of [all, [...all].reverse()]) {
    const { record } = await details("LIN-3", "linear", linear(connections(order)));
    expect(record.issue?.moreComments).toBe(true);
    expect(record.issue?.comments.map(comment => comment.id)).toEqual(all.slice(70).map(comment => comment.id));
  }
});

test("a missing, deleted or hidden Linear issue fails", async () => {
  const missing = await details("LIN-3", "linear", () => Response.json({ errors: [{ message: "Entity not found: Issue", path: ["issue"],
    extensions: { code: "INPUT_ERROR" } }] }, { status: 400 }));
  expect(failed(missing.record)).toEqual({ outcome: "failed", reason: "not-found", issue: null });
  const trashed = await details("LIN-3", "linear", linear({ trashed: true }));
  expect(failed(trashed.record)).toEqual({ outcome: "failed", reason: "not-found", issue: null });
  const login = await details("LIN-3", "linear", () => Response.json({ errors: [{ extensions: { code: "AUTHENTICATION_ERROR" } }] }, { status: 400 }));
  expect(failed(login.record)).toEqual({ outcome: "failed", reason: "sign-in-needed", issue: null });
  const odd = await details("LIN-3", "linear", linear({ state: { name: "Weird", type: "unknown" } }));
  expect(failed(odd.record)).toEqual({ outcome: "failed", reason: "failed", issue: null });
});

// Input and limits

test("no tracker, an unknown tracker or a bad key contacts nothing and reads no login", async () => {
  const cases: [string, string | undefined, string | undefined, IssueDetailsRecord["reason"]][] = [
    ["ENG-7", undefined, "[github]\n", "not-configured"],
    ["ENG-7", "gitlab", undefined, "failed"],
    ["not a key", undefined, undefined, "failed"],
    ["x12", "github", undefined, "failed"],
    ["12", "linear", undefined, "failed"],
  ];
  for (const [key, tracker, config, reason] of cases) {
    await withFixture(async (primary, directory) => {
      const sent: Sent[] = [];
      const logins = { count: 0 };
      const record = await readIssueDetails(primary, key, tracker === undefined ? {} : { tracker }, services(sent, directory, () => undefined, 5_000, logins));
      expect(failed(record)).toEqual({ outcome: "failed", reason, issue: null });
      expect(record.diagnostic).not.toBeNull();
      expect([sent, logins.count]).toEqual([[], 0]);
    }, config);
  }
});

test("a tracker that does not answer in time is offline", async () => {
  const { record } = await details("LIN-3", "linear", () => new Promise<Response>(() => {}), { timeoutMs: 50 });
  expect(failed(record)).toEqual({ outcome: "failed", reason: "offline", issue: null });
});

/** The real CLI with stdin closed, no terminal and CI on. */
async function cli(cwd: string, args: string[]) {
  return execa(process.execPath, ["--no-env-file", entry, "__app-issue", ...args], {
    cwd, reject: false, timeout: 30_000, stdin: "ignore",
    env: { CI: "true", GH_TOKEN: undefined, GITHUB_TOKEN: undefined, LINEAR_API_KEY: undefined, JIRA_EMAIL: undefined,
      JIRA_API_TOKEN: undefined, HTTPS_PROXY: undefined, https_proxy: undefined },
  });
}

test("the CLI reads details by key with --details, and --tracker needs it", async () => {
  await withFixture(async primary => {
    const refused = await cli(primary, ["ENG-7", "--details", "--tracker", "gitlab"]);
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout)).toMatchObject({ schemaVersion: 1, key: "ENG-7", tracker: null, outcome: "failed", reason: "failed" });
    const usage = await cli(primary, ["ENG-7", "--tracker", "jira"]);
    expect(usage.exitCode).toBe(1);
    expect(usage.stdout).toBe("");
    expect(usage.stderr).toContain("--tracker requires --details");
  });
});
