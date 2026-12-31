import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";
import { cleanBody, cleanTitle, createIssue, cutLine, maxBodyLength } from "../src/app-issue-create/read";
import type { IssueCreateOptions, IssueCreateRecord, IssueCreateServices } from "../src/app-issue-create/read";
import { loadRepositoryConfig } from "../src/config";
import { resolveGithubRepository } from "../src/github/repository";
import { readIssueLink } from "../src/git/issue-link";
import { discoverRepository } from "../src/git/repository";
import { listWorktreeInventory } from "../src/git/worktrees";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const githubToken = "ghp_SECRET_GITHUB_7c2f";
const linearToken = "lin_api_SECRET_LINEAR_41ab";
const jiraToken = "SECRET_JIRA_TOKEN_93de";
const jiraEmail = "secret.person@example.invalid";
const secrets = [githubToken, linearToken, jiraToken, jiraEmail, Buffer.from(`${jiraEmail}:${jiraToken}`).toString("base64")];
const bodyText = "Slack says: the build is SECRET-BODY broken\n\nhttps://acme.slack.com/archives/C1/p2";

const fullSettings = `default_tracker = "jira"
[jira]
site_url = "https://acme.atlassian.net"
project = "ENG"
board = 42
[github]
project = "acme/5"
[linear]
team = "LIN"
`;

interface Sent { method: string; url: URL; body: unknown }
/** Answers one request; undefined means the test did not expect it. */
type Answer = (request: Sent) => Response | Promise<Response> | undefined;

function services(sent: Sent[], home: string, answer: Answer, logins: { count: number }, timeoutMs: number): IssueCreateServices {
  const env = { XDG_CONFIG_HOME: join(home, "config"), JIRA_EMAIL: jiraEmail, JIRA_API_TOKEN: jiraToken };
  return {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository, env),
    listWorktreeInventory: repository => listWorktreeInventory(repository),
    readIssueLink: (repository, tree) => readIssueLink(repository, tree),
    githubRepository: (repository, config) => resolveGithubRepository(repository, config),
    timeoutMs,
    now: () => new Date("2026-12-05T12:00:00Z"),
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

/** Runs one create in a real repository and checks no login value or body text reaches the record. */
async function create(options: Partial<IssueCreateOptions>, answer: Answer, extra: { settings?: string; timeoutMs?: number } = {}) {
  let result!: { record: IssueCreateRecord; sent: Sent[]; logins: number };
  await withRepository(async (primary, directory) => {
    await git(primary, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    await writeFile(join(primary, ".timber.toml"), extra.settings ?? fullSettings);
    await mkdir(join(directory, "config"));
    const sent: Sent[] = [];
    const logins = { count: 0 };
    const record = await createIssue(primary, { title: "Build is broken", ...options },
      services(sent, directory, answer, logins, extra.timeoutMs ?? 5_000));
    const text = JSON.stringify(record);
    for (const secret of [...secrets, "SECRET-BODY"]) expect(text).not.toContain(secret);
    result = { record, sent, logins: logins.count };
  });
  return result;
}

const path = (request: Sent) => `${request.method} ${request.url.pathname}`;
const notAsked = { labels: [], assignee: { outcome: "not-asked", id: null }, priority: { outcome: "not-asked", name: null },
  sprint: { outcome: "not-asked", name: null }, milestone: { outcome: "not-asked", id: null, name: null } };

// Title and body rules

test("the title is the first line with visible text, cleaned and cut to 255 with …", () => {
  expect(cleanTitle("\n  \n\tFix\u0007 the\u200b build\t\nsecond line")).toBe("Fix the build");
  expect(cleanTitle("👩\u200d💻 works")).toBe("👩\u200d💻 works");
  const long = cleanTitle("é".repeat(300));
  expect([...long].length).toBe(255);
  expect(long.endsWith("é…")).toBe(true);
  expect(cleanTitle("x".repeat(255))).toBe("x".repeat(255));
  for (const empty of ["", "  \n\t\n", "\u200b\u0007"]) expect(() => cleanTitle(empty)).toThrow("title is empty");
});

test("the body keeps line breaks and emoji, drops control characters, and a long one is cut with a closing line", () => {
  expect(cleanBody("a\r\nb\rc\u0000d\u200b 👩\u200d💻\t")).toEqual({ body: "a\nb\ncd 👩\u200d💻", cut: false });
  expect(cleanBody(" \n\t ")).toEqual({ body: null, cut: false });
  expect(cleanBody("x".repeat(maxBodyLength))).toEqual({ body: "x".repeat(maxBodyLength), cut: false });
  const cut = cleanBody("😀".repeat(maxBodyLength + 1));
  expect(cut.cut).toBe(true);
  expect([...cut.body!].length).toBe(maxBodyLength);
  expect(cut.body!.endsWith(`😀\n\n${cutLine}`)).toBe(true);
});

// GitHub

const githubIssueAt = "/repos/acme/widgets/issues";

function github(options: { created?: unknown; createStatus?: number; assignable?: string[]; labelStatus?: number } = {}): Answer {
  return request => {
    expect(request.url.origin).toBe("https://api.github.com");
    const at = path(request);
    if (at === `POST ${githubIssueAt}`) {
      if (options.createStatus !== undefined) return new Response("{\"message\":\"SECRET-BODY\"}", { status: options.createStatus });
      return Response.json(options.created ?? { number: 41, html_url: "https://github.com/acme/widgets/issues/41" }, { status: 201 });
    }
    if (at === `GET ${githubIssueAt}/41`) return Response.json({ node_id: "I_41", state: "open", labels: [] });
    if (at === `POST ${githubIssueAt}/41/labels`) return new Response("[]", { status: options.labelStatus ?? 200 });
    if (at.startsWith("GET /repos/acme/widgets/assignees/")) {
      return new Response(null, { status: (options.assignable ?? []).includes(at.split("/").pop()!) ? 204 : 404 });
    }
    if (at === `PATCH ${githubIssueAt}/41`) {
      const { assignees } = request.body as { assignees?: string[] };
      return Response.json(assignees === undefined ? {} : { assignees: assignees.map(login => ({ login })) });
    }
    return undefined;
  };
}

test("GitHub creates the issue with the title and body and sends nothing after it when no part is asked", async () => {
  const { record, sent } = await create({ tracker: "github", body: bodyText }, github());
  expect(record).toEqual({ schemaVersion: 1, tracker: "github", outcome: "created", key: "41", url: "https://github.com/acme/widgets/issues/41",
    title: "Build is broken", type: null, bodyCut: false, ...notAsked, reason: null, diagnostic: null } as IssueCreateRecord);
  expect(sent.map(path)).toEqual([`POST ${githubIssueAt}`]);
  expect(sent[0]!.body).toEqual({ title: "Build is broken", body: bodyText });
});

test("GitHub without a body sends only the title", async () => {
  const { sent } = await create({ tracker: "github" }, github());
  expect(sent[0]!.body).toEqual({ title: "Build is broken" });
});

test("GitHub labels and an assignee are set on the new issue through the update writers", async () => {
  const { record, sent } = await create({ tracker: "github", label: ["bug", "slack"], assignee: "octo" }, github({ assignable: ["octo"] }));
  expect(record).toMatchObject({ outcome: "created", key: "41", labels: ["bug", "slack"], assignee: { outcome: "set", id: "octo" }, reason: null });
  expect(sent.map(path)).toEqual([`POST ${githubIssueAt}`, `GET ${githubIssueAt}/41`, "GET /repos/acme/widgets/assignees/octo",
    `POST ${githubIssueAt}/41/labels`, `PATCH ${githubIssueAt}/41`]);
});

test("a part that fails after the GitHub issue exists is reported, and the issue is kept as created", async () => {
  const unknown = await create({ tracker: "github", label: ["bug"], assignee: "ghost" }, github());
  expect(unknown.record).toMatchObject({ outcome: "created", key: "41", url: "https://github.com/acme/widgets/issues/41",
    labels: [], assignee: { outcome: "unknown-person", id: "ghost" }, reason: "failed" });
  expect(unknown.record.diagnostic).toContain("The issue was created, but not every part was set");
  expect(unknown.sent.filter(request => request.method !== "GET").map(path)).toEqual([`POST ${githubIssueAt}`]);

  const refused = await create({ tracker: "github", label: ["bug"] }, github({ labelStatus: 422 }));
  expect(refused.record).toMatchObject({ outcome: "created", key: "41", labels: [], reason: "failed" });
});

test("GitHub create failures are classified, and an unreadable answer may have made the issue", async () => {
  const forbidden = await create({ tracker: "github" }, github({ createStatus: 403 }));
  expect(forbidden.record).toMatchObject({ outcome: "failed", reason: "forbidden", key: null, url: null, title: "Build is broken" });
  const disabled = await create({ tracker: "github" }, github({ createStatus: 410 }));
  expect(disabled.record).toMatchObject({ outcome: "failed", reason: "not-found" });
  const refused = await create({ tracker: "github" }, github({ createStatus: 422 }));
  expect(refused.record).toMatchObject({ outcome: "failed", reason: "failed", diagnostic: "GitHub refused the new issue." });
  const login = await create({ tracker: "github" }, github({ createStatus: 401 }));
  expect(login.record).toMatchObject({ outcome: "failed", reason: "sign-in-needed" });
  const unreadable = await create({ tracker: "github" }, github({ created: { number: "x" } }));
  expect(unreadable.record).toMatchObject({ outcome: "failed", reason: "failed", key: null });
  expect(unreadable.record.diagnostic).toContain("may or may not have been created");
});

test("a server error or lost connection after the create was sent says the issue may exist", async () => {
  const server = await create({ tracker: "github" }, github({ createStatus: 502 }));
  expect(server.record).toMatchObject({ outcome: "failed", reason: "failed", key: null });
  expect(server.record.diagnostic).toContain("may or may not have been created");
  const dropped = await create({ tracker: "github" }, request => {
    if (path(request) === `POST ${githubIssueAt}`) throw new TypeError("socket closed");
    return undefined;
  });
  expect(dropped.record).toMatchObject({ outcome: "failed", reason: "offline" });
  expect(dropped.record.diagnostic).toContain("may or may not have been created");
});

test("a long --body-file is cut to 30,000 characters with the closing line, on GitHub and as Jira ADF", async () => {
  await withRepository(async (_primary, directory) => {
    const file = join(directory, "slack.md");
    await writeFile(file, `**Slack** message\n\n${"word ".repeat(8_000)}`);
    const sentBody = (sent: Sent[]) => sent.find(request => request.method === "POST")!.body as Record<string, unknown>;
    const onGithub = await create({ tracker: "github", bodyFile: file }, github());
    expect(onGithub.record).toMatchObject({ outcome: "created", bodyCut: true });
    const body = sentBody(onGithub.sent).body as string;
    expect([...body].length).toBeGreaterThan(maxBodyLength - 5);
    expect([...body].length).toBeLessThanOrEqual(maxBodyLength);
    expect(body.startsWith("**Slack** message\n\nword word")).toBe(true);
    expect(body.endsWith(`word\n\n${cutLine}`)).toBe(true);

    const onJira = await create({ bodyFile: file }, jira());
    expect(onJira.record).toMatchObject({ outcome: "created", key: "ENG-7", bodyCut: true });
    const adf = (sentBody(onJira.sent).fields as { description: { content: { type: string; content: { type: string; text: string; marks?: unknown[] }[] }[] } }).description;
    expect(adf.content.map(block => block.type)).toEqual(["paragraph", "paragraph", "paragraph"]);
    expect(adf.content[0]!.content).toEqual([{ type: "text", text: "Slack", marks: [{ type: "strong" }] }, { type: "text", text: " message" }]);
    expect(adf.content[2]!.content).toEqual([{ type: "text", text: cutLine }]);
  });
});

test("a create that runs out of time says the issue may exist", async () => {
  const { record } = await create({ tracker: "github" }, request => path(request) === `POST ${githubIssueAt}` ? new Promise<Response>(() => {}) : undefined,
    { timeoutMs: 2_000 });
  expect(record).toMatchObject({ outcome: "failed", reason: "offline", key: null });
  expect(record.diagnostic).toContain("may or may not have been created");
});

test("GitHub --milestone takes a number as an ID, or a name looked up in the open milestones before anything is made", async () => {
  const milestones = (request: Sent) => path(request) === "GET /repos/acme/widgets/milestones"
    ? Response.json([{ number: 3, title: "Launch", due_on: null, open_issues: 2 }]) : undefined;
  const byName = await create({ tracker: "github", milestone: "launch" }, request => milestones(request)
    ?? (path(request) === "GET /repos/acme/widgets/milestones/3" ? Response.json({ number: 3, title: "Launch" }) : undefined)
    ?? github()(request));
  expect(byName.record).toMatchObject({ outcome: "created", milestone: { outcome: "set", id: "3", name: "Launch" }, reason: null });
  expect(byName.sent.map(path)).toEqual(["GET /repos/acme/widgets/milestones", `POST ${githubIssueAt}`, `GET ${githubIssueAt}/41`,
    "GET /repos/acme/widgets/milestones/3", `PATCH ${githubIssueAt}/41`]);

  const unknown = await create({ tracker: "github", milestone: "Someday" }, request => milestones(request) ?? github()(request));
  expect(unknown.record).toMatchObject({ outcome: "failed", reason: "failed", key: null, milestone: { outcome: "unknown-milestone", id: null } });
  expect(unknown.sent.map(path)).toEqual(["GET /repos/acme/widgets/milestones"]);
});

test("GitHub --priority and --sprint need [github].project before anything is contacted", async () => {
  for (const option of [{ priority: "High" }, { sprint: "current" }]) {
    const { record, sent, logins } = await create({ tracker: "github", ...option }, () => undefined, { settings: "[github]\n" });
    expect(record).toMatchObject({ outcome: "failed", reason: "not-configured", key: null });
    expect([sent, logins]).toEqual([[], 0]);
  }
});

// Jira

const jiraSite = "https://acme.atlassian.net";
const jiraTypes = [{ id: "1", name: "Bug", subtask: false }, { id: "2", name: "Sub-task", subtask: true }, { id: "3", name: "task", subtask: false }];

function jira(options: { types?: object[]; createStatus?: number; projectStatus?: number } = {}): Answer {
  return request => {
    expect(request.url.origin).toBe(jiraSite);
    const at = path(request);
    if (at === "GET /rest/api/3/project/ENG") {
      if (options.projectStatus !== undefined) return new Response("{}", { status: options.projectStatus });
      return Response.json({ id: "100", key: "ENG", issueTypes: options.types ?? jiraTypes });
    }
    if (at === "POST /rest/api/3/issue") {
      if (options.createStatus !== undefined) return new Response("{\"errors\":{\"summary\":\"SECRET-BODY\"}}", { status: options.createStatus });
      return Response.json({ id: "10007", key: "ENG-7", self: `${jiraSite}/rest/api/3/issue/10007` }, { status: 201 });
    }
    if (at === "GET /rest/api/3/issue/ENG-7") return Response.json({ fields: { status: { name: "To Do", statusCategory: { key: "new" } }, project: { id: "100" } } });
    if (at === "GET /rest/api/3/issue/ENG-7/editmeta") {
      return Response.json({ fields: { priority: { allowedValues: [{ id: "3", name: "Medium" }] } } });
    }
    if (at === "PUT /rest/api/3/issue/ENG-7") return new Response(null, { status: 204 });
    return undefined;
  };
}

test("Jira creates a Task in [jira].project with the body as ADF and a browse URL", async () => {
  const { record, sent } = await create({ body: "**Broken** since today" }, jira());
  expect(record).toEqual({ schemaVersion: 1, tracker: "jira", outcome: "created", key: "ENG-7", url: `${jiraSite}/browse/ENG-7`,
    title: "Build is broken", type: "task", bodyCut: false, ...notAsked, reason: null, diagnostic: null } as IssueCreateRecord);
  expect(sent.map(path)).toEqual(["GET /rest/api/3/project/ENG", "POST /rest/api/3/issue"]);
  expect(sent[1]!.body).toEqual({ fields: { project: { key: "ENG" }, issuetype: { id: "3" }, summary: "Build is broken",
    description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Broken", marks: [{ type: "strong" }] },
      { type: "text", text: " since today" }] }] } } });
});

test("Jira --type picks a type by name, and without Task the first standard type is used", async () => {
  const bug = await create({ type: "BUG" }, jira());
  expect(bug.record).toMatchObject({ outcome: "created", type: "Bug" });
  expect((bug.sent[1]!.body as { fields: { issuetype: unknown } }).fields.issuetype).toEqual({ id: "1" });
  const first = await create({}, jira({ types: [{ id: "2", name: "Sub-task", subtask: true }, { id: "5", name: "Story", subtask: false }] }));
  expect(first.record).toMatchObject({ outcome: "created", type: "Story" });
  const unknown = await create({ type: "Epic" }, jira());
  expect(unknown.record).toMatchObject({ outcome: "failed", reason: "failed", key: null, type: null });
  expect(unknown.sent.map(path)).toEqual(["GET /rest/api/3/project/ENG"]);
});

test("Jira sets the priority on the new issue, and an unknown one keeps the issue", async () => {
  const set = await create({ priority: "medium", label: ["slack"] }, jira());
  expect(set.record).toMatchObject({ outcome: "created", key: "ENG-7", labels: ["slack"], priority: { outcome: "set", name: "Medium" } });
  const unknown = await create({ priority: "Blocker" }, jira());
  expect(unknown.record).toMatchObject({ outcome: "created", key: "ENG-7", priority: { outcome: "unknown-priority", name: "Blocker" }, reason: "failed" });
});

test("Jira failures: no project setting or no site reads no login, and a refused or unreadable create fails", async () => {
  const noProject = await create({}, () => undefined, { settings: `default_tracker = "jira"\n[jira]\nsite_url = "${jiraSite}"\n` });
  expect(noProject.record).toMatchObject({ outcome: "failed", reason: "not-configured" });
  expect([noProject.sent, noProject.logins]).toEqual([[], 0]);
  const noSite = await create({}, () => undefined, { settings: "default_tracker = \"jira\"\n" });
  expect(noSite.record).toMatchObject({ outcome: "failed", reason: "not-configured" });
  expect(noSite.sent).toEqual([]);
  const missing = await create({}, jira({ projectStatus: 404 }));
  expect(missing.record).toMatchObject({ outcome: "failed", reason: "not-found" });
  const refused = await create({}, jira({ createStatus: 400 }));
  expect(refused.record).toMatchObject({ outcome: "failed", reason: "failed", key: null });
  const unreadable = await create({}, jira({ types: "nope" as never }));
  expect(unreadable.record).toMatchObject({ outcome: "failed", reason: "failed" });
  const noSprintBoard = await create({ sprint: "current" }, () => undefined,
    { settings: `default_tracker = "jira"\n[jira]\nsite_url = "${jiraSite}"\nproject = "ENG"\n` });
  expect(noSprintBoard.record).toMatchObject({ outcome: "failed", reason: "not-configured" });
  expect(noSprintBoard.sent).toEqual([]);
});

// Linear

function linear(options: { teams?: object[]; created?: unknown } = {}): Answer {
  return request => {
    expect(request.url.href).toBe("https://api.linear.app/graphql");
    const { query, variables } = request.body as { query: string; variables: Record<string, unknown> };
    if (query.includes("TimberLinearCreateTeam")) {
      expect(variables).toEqual({ team: "LIN" });
      return Response.json({ data: { teams: { nodes: options.teams ?? [{ id: "team-1" }] } } });
    }
    if (query.includes("TimberLinearCreateIssue")) {
      return Response.json(options.created ?? { data: { issueCreate: { success: true, issue: { identifier: "LIN-3", url: "https://linear.app/acme/issue/LIN-3/build" } } } });
    }
    if (query.includes("TimberLinearUpdateIssue")) {
      return Response.json({ data: { issue: { id: "uuid-3", trashed: false, state: { id: "s-todo", name: "Todo", type: "unstarted" },
        team: { id: "team-1", states: { nodes: [{ id: "s-todo", name: "Todo", type: "unstarted" }] } }, labels: { nodes: [] } } } });
    }
    if (query.includes("TimberLinearPriorities")) return Response.json({ data: { issuePriorityValues: [{ priority: 2, label: "High" }] } });
    if (query.includes("TimberLinearSet")) return Response.json({ data: { issueUpdate: { success: true } } });
    return undefined;
  };
}

test("Linear creates the issue in [linear].team with the Markdown body", async () => {
  const { record, sent } = await create({ tracker: "linear", body: bodyText }, linear());
  expect(record).toEqual({ schemaVersion: 1, tracker: "linear", outcome: "created", key: "LIN-3", url: "https://linear.app/acme/issue/LIN-3/build",
    title: "Build is broken", type: null, bodyCut: false, ...notAsked, reason: null, diagnostic: null } as IssueCreateRecord);
  expect(sent).toHaveLength(2);
  expect((sent[1]!.body as { variables: unknown }).variables).toEqual({ input: { teamId: "team-1", title: "Build is broken", description: bodyText } });
});

test("Linear sets a priority on the new issue", async () => {
  const { record } = await create({ tracker: "linear", priority: "high" }, linear());
  expect(record).toMatchObject({ outcome: "created", key: "LIN-3", priority: { outcome: "set", name: "High" } });
});

test("Linear failures: no team setting, an unknown team, a refused or unreadable create", async () => {
  const noTeam = await create({ tracker: "linear" }, () => undefined, { settings: "[linear]\n" });
  expect(noTeam.record).toMatchObject({ outcome: "failed", reason: "not-configured" });
  expect([noTeam.sent, noTeam.logins]).toEqual([[], 0]);
  const unknown = await create({ tracker: "linear" }, linear({ teams: [] }));
  expect(unknown.record).toMatchObject({ outcome: "failed", reason: "not-found" });
  const refused = await create({ tracker: "linear" }, linear({ created: { data: { issueCreate: { success: false, issue: null } } } }));
  expect(refused.record).toMatchObject({ outcome: "failed", reason: "failed", diagnostic: "Linear refused the new issue." });
  const errors = await create({ tracker: "linear" }, linear({ created: { errors: [{ message: "SECRET-BODY", extensions: { code: "INVALID_INPUT" } }] } }));
  expect(errors.record).toMatchObject({ outcome: "failed", reason: "failed", diagnostic: "Linear refused the new issue." });
  const unreadable = await create({ tracker: "linear" }, linear({ created: { data: { issueCreate: { success: true, issue: { identifier: 3 } } } } }));
  expect(unreadable.record).toMatchObject({ outcome: "failed", reason: "failed" });
  expect(unreadable.record.diagnostic).toContain("may or may not have been created");
});

// Refused input

test("refused input contacts nothing and reads no login", async () => {
  const cases: Partial<IssueCreateOptions>[] = [
    { title: " \n\u200b" },
    { body: "x", bodyFile: "/nonexistent" },
    { bodyFile: "/nonexistent/timber-body" },
    { tracker: "github", type: "Bug" },
    { type: "line\nbreak" },
    { tracker: "gitlab" },
    { label: ["has space"] },
    { assignee: "none" },
    { assignee: "not a person" },
    { sprint: "none" },
    { milestone: "none" },
    { milestone: "bad\u0007" },
  ];
  for (const options of cases) {
    const { record, sent, logins } = await create(options, () => undefined);
    expect(record).toMatchObject({ outcome: "failed", reason: "failed", key: null });
    expect(record.diagnostic).not.toBeNull();
    expect([sent, logins]).toEqual([[], 0]);
  }
  const noTracker = await create({}, () => undefined, { settings: "" });
  expect(noTracker.record).toMatchObject({ outcome: "failed", reason: "not-configured", tracker: null });
});

// The CLI

async function cli(cwd: string, args: string[]) {
  const result = await execa(process.execPath, ["--no-env-file", entry, "__app-issue-create", ...args], {
    cwd, reject: false, timeout: 30_000, stdin: "ignore",
    env: { CI: "true", GH_TOKEN: undefined, GITHUB_TOKEN: undefined, LINEAR_API_KEY: undefined, JIRA_EMAIL: undefined,
      JIRA_API_TOKEN: undefined, HTTPS_PROXY: undefined, https_proxy: undefined },
  });
  return { exitCode: result.exitCode, stdout: result.stdout, record: result.stdout === "" ? null : JSON.parse(result.stdout) as IssueCreateRecord };
}

test("the CLI reads --body-file and repeated --label, and needs --title", async () => {
  await withRepository(async primary => {
    await writeFile(join(primary, ".timber.toml"), "[jira]\nsite_url = \"https://acme.atlassian.net\"\nproject = \"ENG\"\n");
    const file = join(primary, "body.md");
    await writeFile(file, "x".repeat(40_000));
    // --type off Jira is refused after every option is read, so nothing is contacted.
    const refused = await cli(primary, ["--tracker", "linear", "--title", "- a dash\nsecond", "--body-file", file, "--label", "a", "--label", "b", "--type", "Bug"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.record).toMatchObject({ tracker: "linear", outcome: "failed", reason: "failed", title: "- a dash" });
    expect(refused.record!.diagnostic).toContain("--type");
    // Without [linear].team the file is read and cut, and nothing is contacted.
    const read = await cli(primary, ["--tracker", "linear", "--title", "Long one", "--body-file", file]);
    expect(read.exitCode).toBe(1);
    expect(read.record).toMatchObject({ tracker: "linear", outcome: "failed", reason: "not-configured", title: "Long one", bodyCut: true });
    const missing = await cli(primary, ["--tracker", "github"]);
    expect([missing.exitCode, missing.record]).toEqual([1, null]);
  });
});
