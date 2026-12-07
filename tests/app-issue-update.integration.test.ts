import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";
import { updateIssue } from "../src/app-issue-update/read";
import type { IssueUpdateOptions, IssueUpdateRecord, IssueUpdateServices } from "../src/app-issue-update/read";
import { loadRepositoryConfig } from "../src/config";
import { resolveGithubRepository } from "../src/github/repository";
import { discoverRepository } from "../src/git/repository";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const githubToken = "ghp_SECRET_GITHUB_7c2f";
const linearToken = "lin_api_SECRET_LINEAR_41ab";
const jiraToken = "SECRET_JIRA_TOKEN_93de";
const jiraEmail = "secret.person@example.invalid";
const secrets = [githubToken, linearToken, jiraToken, jiraEmail, Buffer.from(`${jiraEmail}:${jiraToken}`).toString("base64")];

const settings = `default_tracker = "jira"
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

/** Real Git reads; every tracker request is recorded and answered by `answer`, and logins are counted. */
function services(sent: Sent[], home: string, answer: Answer, timeoutMs = 5_000, logins = { count: 0 }): IssueUpdateServices {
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

async function withFixture(run: (primary: string, directory: string) => Promise<void>) {
  await withRepository(async (primary, directory) => {
    await git(primary, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    await writeFile(join(primary, ".timber.toml"), settings);
    await mkdir(join(directory, "config"));
    await run(primary, directory);
  });
}

/** Runs one update and checks no login value or written text reaches the record. */
async function update(key: string, options: IssueUpdateOptions, answer: Answer, timeoutMs?: number) {
  let result!: { record: IssueUpdateRecord; sent: Sent[] };
  await withFixture(async (primary, directory) => {
    const sent: Sent[] = [];
    const record = await updateIssue(primary, key, options, services(sent, directory, answer, timeoutMs));
    const text = JSON.stringify(record);
    for (const secret of secrets) expect(text).not.toContain(secret);
    if (options.comment !== undefined) expect(text).not.toContain(options.comment);
    for (const field of options.field ?? []) {
      const value = field.slice(field.indexOf("=") + 1);
      if (value.length > 3) expect(text).not.toContain(value);
    }
    result = { record, sent };
  });
  return result;
}

const writes = (sent: readonly Sent[]) => sent.filter(request => request.method !== "GET"
  && !(request.url.pathname === "/graphql" && !JSON.stringify(request.body).includes("mutation")));
const path = (request: Sent) => `${request.method} ${request.url.pathname}`;

// Jira

const jiraSite = "https://acme.atlassian.net";
const jiraStatus = (name: string, key: string, id = name) => ({ id, name, statusCategory: { key } });
const fieldList = [
  { id: "customfield_1", name: "Context", schema: { type: "string", custom: "com.atlassian.jira.plugin.system.customfieldtypes:textarea" } },
  { id: "customfield_2", name: "Initial Reviewer", schema: { type: "array", items: "user" } },
  { id: "customfield_3", name: "Owner", schema: { type: "user" } },
  { id: "customfield_4", name: "Severity", schema: { type: "option", custom: "com.atlassian.jira.plugin.system.customfieldtypes:select" } },
  { id: "assignee", name: "Assignee", schema: { type: "user", system: "assignee" } },
];

/** A Jira site with one issue in `current`, offering `offered` transitions; writes answer 204 unless `refuse` names them. */
function jira(current: { name: string; key: string }, offered: { id: string; to: object }[] = [], options: {
  statuses?: object[]; refuse?: string[]; users?: object[]; hang?: string } = {}): Answer {
  return request => {
    expect(request.url.origin).toBe(jiraSite);
    expect(request.url.href).not.toContain(jiraToken);
    const at = path(request);
    if (options.hang === at) return new Promise<Response>(() => {});
    if (options.refuse?.includes(at)) return new Response("{\"errorMessages\":[\"SECRET text\"]}", { status: 400 });
    if (at === "GET /rest/api/3/issue/ENG-7") {
      expect(request.url.searchParams.get("fields")).toBe("status,project");
      return Response.json({ fields: { status: jiraStatus(current.name, current.key), project: { id: "100" } } });
    }
    if (at === "GET /rest/api/3/issue/ENG-7/transitions") return Response.json({ transitions: offered });
    if (at === "GET /rest/api/3/project/100/statuses") return Response.json([{ name: "Task", statuses: options.statuses ?? [] }]);
    if (at === "GET /rest/api/3/status/9") return Response.json({ id: "9", name: "Selected", statusCategory: { key: "new" } });
    if (at === "GET /rest/api/3/field") return Response.json(fieldList);
    if (at === "GET /rest/api/3/myself") return Response.json({ accountId: "acc-me", displayName: "Me" });
    if (at === "GET /rest/api/3/user/search") return Response.json(options.users ?? []);
    if (request.method !== "GET" && at.startsWith("POST /rest/api/3/issue/ENG-7") || at === "PUT /rest/api/3/issue/ENG-7") {
      return new Response(null, { status: at.endsWith("/comment") ? 201 : 204 });
    }
    return undefined;
  };
}
const jiraUpdate = (options: IssueUpdateOptions, answer: Answer, timeoutMs?: number) => update("eng-7", options, answer, timeoutMs);

test("a Jira move takes the transition whose target status has the name", async () => {
  const { record, sent } = await jiraUpdate({ status: "in progress" }, jira({ name: "To Do", key: "new" }, [
    { id: "21", to: jiraStatus("Done", "done") }, { id: "11", to: jiraStatus("In Progress", "indeterminate") }]));
  expect(record).toEqual({ schemaVersion: 1, key: "ENG-7", tracker: "jira", outcome: "updated",
    status: { outcome: "moved", name: "In Progress" }, labels: { added: [], removed: [] }, comment: "not-asked", fields: [],
    assignee: { outcome: "not-asked", id: null }, priority: { outcome: "not-asked", name: null }, sprint: { outcome: "not-asked", name: null },
    milestone: { outcome: "not-asked", id: null, name: null }, reason: null, diagnostic: null });
  expect(writes(sent).map(request => [path(request), request.body])).toEqual([
    ["POST /rest/api/3/issue/ENG-7/transitions", { transition: { id: "11" } }]]);
});

test("a Jira status no transition reaches is no-transition, and nothing is written", async () => {
  const { record, sent } = await jiraUpdate({ status: "In Review", field: ["Context=why", "Initial Reviewer=me"], comment: "Picked up",
    addLabel: ["bot:taken"] }, jira({ name: "To Do", key: "new" }, [{ id: "11", to: jiraStatus("In Progress", "indeterminate") }],
    { statuses: [jiraStatus("In Review", "indeterminate", "5")] }));
  expect(record).toMatchObject({ outcome: "failed", reason: "failed", status: { outcome: "no-transition", name: "In Review" },
    labels: { added: [], removed: [] }, comment: "not-attempted",
    fields: [{ name: "Context", outcome: "not-attempted" }, { name: "Initial Reviewer", outcome: "not-attempted" }] });
  expect(record.diagnostic).toContain("transition");
  expect(writes(sent)).toEqual([]);
  // A name the project does not know is no-transition too.
  const unknown = await jiraUpdate({ status: "Nowhere" }, jira({ name: "To Do", key: "new" }));
  expect(unknown.record.status).toEqual({ outcome: "no-transition", name: "Nowhere" });
  expect(writes(unknown.sent)).toEqual([]);
});

test("a Jira issue already in the status is already-there, with no transition read", async () => {
  const { record, sent } = await jiraUpdate({ status: "in progress" }, jira({ name: "In Progress", key: "indeterminate" }));
  expect(record).toMatchObject({ outcome: "updated", status: { outcome: "already-there", name: "In Progress" } });
  expect(sent.map(path)).toEqual(["GET /rest/api/3/issue/ENG-7"]);
});

test("a done Jira issue is not moved back, and its fields and comment still apply", async () => {
  const { record, sent } = await jiraUpdate({ status: "In Progress", field: ["Context=**Why** it matters"], comment: "Draft PR opened" },
    jira({ name: "Done", key: "done" }, [{ id: "31", to: jiraStatus("In Progress", "indeterminate") }]));
  expect(record).toMatchObject({ outcome: "updated", status: { outcome: "already-further", name: "In Progress" },
    fields: [{ name: "Context", outcome: "set" }], comment: "added" });
  expect(writes(sent).map(path)).toEqual(["PUT /rest/api/3/issue/ENG-7", "POST /rest/api/3/issue/ENG-7/comment"]);
  expect(sent.map(path)).not.toContain("POST /rest/api/3/issue/ENG-7/transitions");
  // A status the issue is past that no transition reaches is also already-further.
  const past = await jiraUpdate({ status: "Selected" }, jira({ name: "Done", key: "done" }, [],
    { statuses: [{ id: "9", name: "Selected" }] }));
  expect(past.record).toMatchObject({ outcome: "updated", status: { outcome: "already-further", name: "Selected" } });
  expect(writes(past.sent)).toEqual([]);
});

test("Jira rich text fields get ADF and person fields get account IDs", async () => {
  const { record, sent } = await jiraUpdate({ field: ["Context=**Why** it matters", "Initial Reviewer=me", "Owner=ada lovelace"] },
    jira({ name: "To Do", key: "new" }, [], { users: [
      { accountId: "acc-ada", displayName: "Ada Lovelace", accountType: "atlassian", active: true },
      { accountId: "acc-old", displayName: "Ada Lovelace", accountType: "atlassian", active: false },
      { accountId: "acc-app", displayName: "Ada Lovelace", accountType: "app", active: true }] }));
  expect(record.fields).toEqual([{ name: "Context", outcome: "set" }, { name: "Initial Reviewer", outcome: "set" }, { name: "Owner", outcome: "set" }]);
  const put = writes(sent);
  expect(put.map(path)).toEqual(["PUT /rest/api/3/issue/ENG-7"]);
  expect(put[0]!.body).toEqual({ fields: {
    customfield_1: { type: "doc", version: 1, content: [{ type: "paragraph", content: [
      { type: "text", text: "Why", marks: [{ type: "strong" }] }, { type: "text", text: " it matters" }] }] },
    customfield_2: [{ accountId: "acc-me" }],
    customfield_3: { accountId: "acc-ada" },
  } });
  expect(sent.find(request => path(request) === "GET /rest/api/3/user/search")!.url.searchParams.get("query")).toBe("ada lovelace");
});

test("an empty Jira field value clears it", async () => {
  const { record, sent } = await jiraUpdate({ field: ["Initial Reviewer=", "Owner=", "Context="] }, jira({ name: "To Do", key: "new" }));
  expect(record.outcome).toBe("updated");
  expect(writes(sent)[0]!.body).toEqual({ fields: { customfield_2: [], customfield_3: null, customfield_1: null } });
});

test("a Jira field Timber cannot write fails by name, and nothing is written", async () => {
  const { record, sent } = await jiraUpdate({ status: "In Progress", field: ["Severity=High", "Context=ok", "Nope=1", "Owner=nobody", "Assignee=me"],
    comment: "hello there" }, jira({ name: "To Do", key: "new" }, [{ id: "11", to: jiraStatus("In Progress", "indeterminate") }]));
  expect(record).toMatchObject({ outcome: "failed", reason: "failed", status: { outcome: "not-attempted", name: "In Progress" },
    comment: "not-attempted", fields: [{ name: "Severity", outcome: "unsupported-type" }, { name: "Context", outcome: "not-attempted" },
      { name: "Nope", outcome: "unknown-field" }, { name: "Owner", outcome: "unknown-user" }, { name: "Assignee", outcome: "unsupported-type" }] });
  expect(writes(sent)).toEqual([]);
});

test("Jira labels and a comment are written in one edit and one comment", async () => {
  const { record, sent } = await jiraUpdate({ addLabel: ["bot:taken", "bot:taken"], removeLabel: ["bot:bug"], comment: "Picked up by **bot**" },
    jira({ name: "To Do", key: "new" }));
  expect(record).toMatchObject({ outcome: "updated", labels: { added: ["bot:taken"], removed: ["bot:bug"] }, comment: "added" });
  expect(writes(sent).map(request => [path(request), request.body])).toEqual([
    ["PUT /rest/api/3/issue/ENG-7", { update: { labels: [{ add: "bot:taken" }, { remove: "bot:bug" }] } }],
    ["POST /rest/api/3/issue/ENG-7/comment", { body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [
      { type: "text", text: "Picked up by " }, { type: "text", text: "bot", marks: [{ type: "strong" }] }] }] } }]]);
});

test("a failed write stops the later parts and the record keeps what ran", async () => {
  const { record, sent } = await jiraUpdate({ status: "In Progress", addLabel: ["bot:taken"], field: ["Context=why"], comment: "hello there" },
    jira({ name: "To Do", key: "new" }, [{ id: "11", to: jiraStatus("In Progress", "indeterminate") }], { refuse: ["PUT /rest/api/3/issue/ENG-7"] }));
  expect(record).toMatchObject({ outcome: "failed", reason: "failed", status: { outcome: "moved", name: "In Progress" },
    labels: { added: [], removed: [] }, fields: [{ name: "Context", outcome: "not-attempted" }], comment: "not-attempted" });
  expect(record.diagnostic).toContain("label");
  expect(record.diagnostic).not.toContain("SECRET");
  expect(writes(sent).map(path)).toEqual(["POST /rest/api/3/issue/ENG-7/transitions", "PUT /rest/api/3/issue/ENG-7"]);
});

test("a write that runs out of time says it may have been made", async () => {
  const { record } = await jiraUpdate({ status: "In Progress", comment: "hello there" },
    jira({ name: "To Do", key: "new" }, [{ id: "11", to: jiraStatus("In Progress", "indeterminate") }],
      { hang: "POST /rest/api/3/issue/ENG-7/transitions" }), 300);
  expect(record).toMatchObject({ outcome: "failed", reason: "offline", status: { outcome: "not-attempted" }, comment: "not-attempted" });
  expect(record.diagnostic).toContain("may or may not");
});

// GitHub

const githubIssue = (state = "open", labels = [{ name: "bot:bug" }, { name: "Keep" }]) =>
  ({ number: 12, node_id: "I_12", state, labels, title: "Fix" });
const statusOptions = [{ id: "opt-ready", name: "Ready" }, { id: "opt-review", name: "In review" }, { id: "opt-done", name: "Done" }];

function github(issue: object = githubIssue(), item: { id: string; status: string | null } | null = { id: "item-1", status: "Ready" },
  fail: { status?: boolean; removal?: boolean } = {}): Answer {
  return request => {
    if (request.url.origin !== "https://api.github.com") return undefined;
    const at = path(request);
    const issuePath = "/repos/acme/widgets/issues/12";
    if (at === `GET ${issuePath}`) return Response.json(issue);
    if (at === "POST /graphql") {
      const { query, variables } = request.body as { query: string; variables: Record<string, unknown> };
      if (query.includes("TimberProjectStatusItem")) {
        expect(variables).toEqual({ owner: "acme", number: 5, issue: "I_12" });
        return Response.json({ data: {
          repositoryOwner: { projectV2: { id: "P_5", field: { id: "F_status", options: statusOptions } } },
          node: { projectItems: { nodes: [{ id: "item-other", project: { id: "P_9" }, status: { name: "Done" } },
            ...(item === null ? [] : [{ id: item.id, project: { id: "P_5" }, status: item.status === null ? null : { name: item.status } }])] } },
        } });
      }
      if (query.includes("addProjectV2ItemById")) return Response.json({ data: { addProjectV2ItemById: { item: { id: "item-new" } } } });
      if (query.includes("updateProjectV2ItemFieldValue") && fail.status) return Response.json({ errors: [{ type: "INSUFFICIENT_SCOPES" }] });
      if (query.includes("updateProjectV2ItemFieldValue")) return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "x" } } } });
      return undefined;
    }
    if (at === `PATCH ${issuePath}` || at === `POST ${issuePath}/labels` || at === `POST ${issuePath}/comments`) return Response.json({});
    if (request.method === "DELETE" && at.startsWith(`DELETE ${issuePath}/labels/`)) return fail.removal ? new Response(null, { status: 422 }) : Response.json([]);
    return undefined;
  };
}
const githubUpdate = (options: IssueUpdateOptions, answer: Answer) => update("#12", { tracker: "github", ...options }, answer);
const mutation = (request: Sent) => (request.body as { variables: object }).variables;

test("GitHub --status Done --close closes the issue and sets the project Status", async () => {
  const { record, sent } = await githubUpdate({ status: "done", close: true }, github());
  expect(record).toMatchObject({ key: "12", tracker: "github", outcome: "updated", status: { outcome: "moved", name: "Done" } });
  const changes = writes(sent);
  expect(changes.map(path)).toEqual(["PATCH /repos/acme/widgets/issues/12", "POST /graphql"]);
  expect(changes[0]!.body).toEqual({ state: "closed", state_reason: "completed" });
  expect(mutation(changes[1]!)).toEqual({ project: "P_5", item: "item-1", field: "F_status", option: "opt-done" });
});

test("other GitHub statuses only set the Status, adding the issue to the project when needed", async () => {
  const { record, sent } = await githubUpdate({ status: "In review" }, github(githubIssue(), null));
  expect(record.status).toEqual({ outcome: "moved", name: "In review" });
  const changes = writes(sent);
  expect(changes.map(path)).toEqual(["POST /graphql", "POST /graphql"]);
  expect(mutation(changes[0]!)).toEqual({ project: "P_5", content: "I_12" });
  expect(mutation(changes[1]!)).toEqual({ project: "P_5", item: "item-new", field: "F_status", option: "opt-review" });
});

test("GitHub moves skip what is already done and never reopen", async () => {
  const there = await githubUpdate({ status: "ready" }, github());
  expect(there.record.status).toEqual({ outcome: "already-there", name: "Ready" });
  expect(writes(there.sent)).toEqual([]);
  const further = await githubUpdate({ status: "In review", comment: "PR opened" }, github(githubIssue("closed")));
  expect(further.record).toMatchObject({ outcome: "updated", status: { outcome: "already-further", name: "In review" }, comment: "added" });
  expect(writes(further.sent).map(path)).toEqual(["POST /repos/acme/widgets/issues/12/comments"]);
  const missing = await githubUpdate({ status: "Shipped" }, github());
  expect(missing.record).toMatchObject({ outcome: "failed", status: { outcome: "no-transition", name: "Shipped" } });
  expect(writes(missing.sent)).toEqual([]);
});

test("GitHub labels and a comment", async () => {
  const { record, sent } = await githubUpdate({ addLabel: ["bot:taken"], removeLabel: ["BOT:BUG", "absent"], comment: "Picked up" }, github());
  expect(record).toMatchObject({ outcome: "updated", labels: { added: ["bot:taken"], removed: ["BOT:BUG", "absent"] }, comment: "added" });
  expect(writes(sent).map(request => [path(request), request.body])).toEqual([
    ["POST /repos/acme/widgets/issues/12/labels", { labels: ["bot:taken"] }],
    ["DELETE /repos/acme/widgets/issues/12/labels/bot%3Abug", undefined],
    ["POST /repos/acme/widgets/issues/12/comments", { body: "Picked up" }]]);
});

test("GitHub has no custom fields and a status needs a project", async () => {
  const fields = await githubUpdate({ field: ["Context=x"], comment: "hello there" }, github());
  expect(fields.record).toMatchObject({ outcome: "failed", fields: [{ name: "Context", outcome: "unknown-field" }], comment: "not-attempted" });
  expect(writes(fields.sent)).toEqual([]);
  await withFixture(async (primary, directory) => {
    await writeFile(join(primary, ".timber.toml"), "default_tracker = \"github\"\n");
    const sent: Sent[] = [];
    const logins = { count: 0 };
    const record = await updateIssue(primary, "12", { status: "Done" }, services(sent, directory, () => undefined, 5_000, logins));
    expect(record).toMatchObject({ tracker: "github", outcome: "failed", reason: "not-configured", status: { outcome: "not-attempted" } });
    expect([sent, logins.count]).toEqual([[], 0]);
  });
});

test("GitHub reports partial work: a close kept when the Status fails, and labels added before a failed removal", async () => {
  const closed = await githubUpdate({ status: "Done", close: true, comment: "hello there" }, github(githubIssue(), { id: "item-1", status: "Ready" }, { status: true }));
  expect(closed.record).toMatchObject({ outcome: "failed", reason: "forbidden", comment: "not-attempted" });
  expect(closed.record.diagnostic).toStartWith("The issue was closed, but its project Status was not set");
  expect(closed.record.diagnostic).toContain("gh auth refresh -s project");
  const labels = await githubUpdate({ addLabel: ["bot:taken"], removeLabel: ["bot:bug"] }, github(githubIssue(), null, { removal: true }));
  expect(labels.record).toMatchObject({ outcome: "failed", labels: { added: ["bot:taken"], removed: [] } });
});

test("a GitHub number that names a pull request is not-found, before any write", async () => {
  const { record, sent } = await githubUpdate({ comment: "hello there" }, github({ ...githubIssue(), pull_request: { url: "x" } }));
  expect(record).toMatchObject({ outcome: "failed", reason: "not-found", comment: "not-attempted" });
  expect(writes(sent)).toEqual([]);
});

// Linear

function linear(options: { labels?: Record<string, object[]> } = {}): Answer {
  return request => {
    expect(request.url.href).toBe("https://api.linear.app/graphql");
    const { query, variables } = request.body as { query: string; variables: Record<string, unknown> };
    if (query.includes("TimberLinearUpdateIssue")) {
      expect(variables).toEqual({ id: "LIN-3" });
      return Response.json({ data: { issue: { id: "uuid-3", trashed: false, state: { id: "s-todo", name: "Todo", type: "unstarted" },
        team: { id: "team-1", states: { nodes: [{ id: "s-todo", name: "Todo", type: "unstarted" }, { id: "s-prog", name: "In Progress", type: "started" },
          { id: "s-done", name: "Done", type: "completed" }, { id: "s-back", name: "Backlog", type: "backlog" }] } },
        labels: { nodes: [{ id: "lab-bug", name: "Bot:Bug" }] } } } });
    }
    if (query.includes("TimberLinearLabels(")) {
      return Response.json({ data: Object.fromEntries(Object.entries(variables).map(([name, value]) =>
        [name.replace("n", "l"), { nodes: options.labels?.[String(value)] ?? [] }])) });
    }
    if (query.includes("issueUpdate")) return Response.json({ data: { issueUpdate: { success: true } } });
    if (query.includes("commentCreate")) return Response.json({ data: { commentCreate: { success: true } } });
    return undefined;
  };
}
const linearUpdate = (options: IssueUpdateOptions, answer: Answer) => update("lin-3", { tracker: "linear", ...options }, answer);

test("Linear sets the state by name and never moves back", async () => {
  const { record, sent } = await linearUpdate({ status: "in progress" }, linear());
  expect(record).toMatchObject({ key: "LIN-3", outcome: "updated", status: { outcome: "moved", name: "In Progress" } });
  expect(writes(sent).map(mutation)).toEqual([{ id: "uuid-3", state: "s-prog" }]);
  const back = await linearUpdate({ status: "Backlog" }, linear());
  // Backlog and Todo are both not started, so the move is not backward.
  expect(back.record.status).toEqual({ outcome: "moved", name: "Backlog" });
  const none = await linearUpdate({ status: "Shipped" }, linear());
  expect(none.record).toMatchObject({ outcome: "failed", status: { outcome: "no-transition" } });
  expect(writes(none.sent)).toEqual([]);
});

test("Linear labels and a comment", async () => {
  const { record, sent } = await linearUpdate({ addLabel: ["bot:taken"], removeLabel: ["bot:bug", "absent"], comment: "Picked up" }, linear({ labels: {
    "bot:taken": [{ id: "lab-other", name: "bot:taken", team: { id: "team-2" } }, { id: "lab-ws", name: "Bot:Taken", team: null },
      { id: "lab-team", name: "bot:taken", team: { id: "team-1" } }] } }));
  expect(record).toMatchObject({ outcome: "updated", labels: { added: ["bot:taken"], removed: ["bot:bug", "absent"] }, comment: "added" });
  expect(writes(sent).map(mutation)).toEqual([{ id: "uuid-3", add: ["lab-team"], remove: ["lab-bug"] }, { id: "uuid-3", body: "Picked up" }]);
  const unknown = await linearUpdate({ addLabel: ["nope"], comment: "hello there" }, linear());
  expect(unknown.record).toMatchObject({ outcome: "failed", reason: "failed", comment: "not-attempted" });
  expect(writes(unknown.sent)).toEqual([]);
});

test("a Linear label group cannot be added", async () => {
  const { record, sent } = await linearUpdate({ addLabel: ["Area"] }, linear({ labels: { Area: [{ id: "g", name: "Area", isGroup: true, team: null }] } }));
  expect(record).toMatchObject({ outcome: "failed", reason: "failed" });
  expect(record.diagnostic).toContain("group");
  expect(writes(sent)).toEqual([]);
});

test("a Jira transition the workflow refuses fails with Timber's wording, and --close is ignored off GitHub", async () => {
  const { record } = await jiraUpdate({ status: "Done", close: true }, jira({ name: "To Do", key: "new" }, [{ id: "21", to: jiraStatus("Done", "done") }],
    { refuse: ["POST /rest/api/3/issue/ENG-7/transitions"] }));
  expect(record).toMatchObject({ outcome: "failed", reason: "failed", status: { outcome: "not-attempted", name: "Done" } });
  expect(record.diagnostic).toContain("resolution");
  // A transition target Jira sent without a category is looked up in the project's statuses.
  const { record: moved, sent } = await jiraUpdate({ status: "Selected" }, jira({ name: "To Do", key: "new" }, [{ id: "41", to: { name: "Selected" } }],
    { statuses: [{ id: "9", name: "Selected" }] }));
  expect(moved.status).toEqual({ outcome: "moved", name: "Selected" });
  expect(writes(sent).map(path)).toEqual(["POST /rest/api/3/issue/ENG-7/transitions"]);
});

test("a --field without = is not echoed", async () => {
  await withFixture(async (primary, directory) => {
    const record = await updateIssue(primary, "ENG-7", { field: ["private words here"] }, services([], directory, () => undefined));
    expect(record.fields).toEqual([{ name: "", outcome: "not-attempted" }]);
    expect(JSON.stringify(record)).not.toContain("private");
  });
});

// Input

test("refused input contacts nothing and reads no login", async () => {
  const cases: [string, IssueUpdateOptions][] = [
    ["ENG-7", {}],
    ["ENG-7", { close: true }],
    ["ENG-7", { addLabel: ["has space"] }],
    ["ENG-7", { addLabel: ["a"], removeLabel: ["A"] }],
    ["ENG-7", { field: ["no equals"] }],
    ["ENG-7", { field: ["A=1", "a=2"] }],
    ["ENG-7", { field: ["=value"] }],
    ["ENG-7", { comment: "   " }],
    ["ENG-7", { comment: "bell \u0007" }],
    ["ENG-7", { status: "line\nbreak" }],
    ["ENG-7", { tracker: "gitlab", comment: "x" }],
    ["not a key", { comment: "x" }],
    ["12", { tracker: "github", field: Array.from({ length: 21 }, (_value, index) => `F${index}=x`) }],
    ["x12", { tracker: "github", comment: "x" }],
  ];
  for (const [key, options] of cases) {
    await withFixture(async (primary, directory) => {
      const sent: Sent[] = [];
      const logins = { count: 0 };
      const record = await updateIssue(primary, key, options, services(sent, directory, () => undefined, 5_000, logins));
      expect(record.outcome).toBe("failed");
      expect(record.reason).toBe("failed");
      expect(record.diagnostic).not.toBeNull();
      expect([sent, logins.count]).toEqual([[], 0]);
    });
  }
});

/** The real CLI with stdin closed, no terminal and CI on. */
async function cli(cwd: string, args: string[]) {
  const result = await execa(process.execPath, ["--no-env-file", entry, "__app-issue-update", ...args], {
    cwd, reject: false, timeout: 30_000, stdin: "ignore",
    env: { CI: "true", GH_TOKEN: undefined, GITHUB_TOKEN: undefined, LINEAR_API_KEY: undefined, JIRA_EMAIL: undefined,
      JIRA_API_TOKEN: undefined, HTTPS_PROXY: undefined, https_proxy: undefined },
  });
  return { exitCode: result.exitCode, record: JSON.parse(result.stdout) as IssueUpdateRecord };
}

test("the CLI takes repeated options and values that start with a dash", async () => {
  await withFixture(async primary => {
    // --close without --status is refused after every option is read, so nothing is contacted.
    const result = await cli(primary, ["ENG-7", "--close", "--add-label", "a", "--add-label", "b",
      "--field", "Context=- x = y", "--field", "Owner=me", "--comment", "- item"]);
    expect(result.exitCode).toBe(1);
    expect(result.record).toMatchObject({ key: "ENG-7", tracker: "jira", outcome: "failed", reason: "failed",
      fields: [{ name: "Context", outcome: "not-attempted" }, { name: "Owner", outcome: "not-attempted" }] });
    expect(result.record.diagnostic).toContain("--close");
  });
});

// Board changes: assignee, priority, sprint, milestone and moves in any direction

const notAskedParts = { assignee: { outcome: "not-asked", id: null }, priority: { outcome: "not-asked", name: null },
  sprint: { outcome: "not-asked", name: null }, milestone: { outcome: "not-asked", id: null, name: null } };

/** The Jira site above, plus who can be assigned, the edit screen and the board's active sprints. */
function jiraBoard(current: { name: string; key: string } = { name: "To Do", key: "new" }, offered: { id: string; to: object }[] = [], options: {
  assignable?: string[]; editmeta?: unknown; sprints?: object[] | "kanban"; refuse?: string[] } = {}): Answer {
  const base = jira(current, offered, options.refuse === undefined ? {} : { refuse: options.refuse });
  return request => {
    const at = path(request);
    if (options.refuse?.includes(at)) return new Response("{}", { status: 400 });
    if (at === "GET /rest/api/3/user/assignable/search") {
      expect(request.url.searchParams.get("issueKey")).toBe("ENG-7");
      const id = request.url.searchParams.get("accountId");
      return Response.json((options.assignable ?? []).includes(id ?? "") ? [{ accountId: id, displayName: "Someone", active: true }] : []);
    }
    if (at === "GET /rest/api/3/issue/ENG-7/editmeta") {
      return Response.json(options.editmeta ?? { fields: {
        priority: { allowedValues: [{ id: "1", name: "Highest" }, { id: "3", name: "Medium" }] },
        fixVersions: { allowedValues: [{ id: "10042", name: "1.0" }, { id: "10043", name: "1.1" }] } } });
    }
    if (at === "GET /rest/agile/1.0/board/42/sprint") {
      expect(request.url.searchParams.get("state")).toBe("active");
      if (options.sprints === "kanban") return new Response("{}", { status: 400 });
      return Response.json({ values: options.sprints ?? [{ id: 7, name: "Sprint 7" }] });
    }
    if (at === "PUT /rest/api/3/issue/ENG-7/assignee" || at.startsWith("POST /rest/agile/1.0/")) return new Response(null, { status: 204 });
    return base(request);
  };
}

test("without the new options a Jira record has every new part not-asked and the same requests", async () => {
  const { record, sent } = await jiraUpdate({ status: "In Progress", addLabel: ["bot:taken"], comment: "hello there" },
    jira({ name: "To Do", key: "new" }, [{ id: "11", to: jiraStatus("In Progress", "indeterminate") }]));
  expect(record).toMatchObject({ outcome: "updated", ...notAskedParts });
  expect(sent.map(path)).toEqual(["GET /rest/api/3/issue/ENG-7", "GET /rest/api/3/issue/ENG-7/transitions",
    "POST /rest/api/3/issue/ENG-7/transitions", "PUT /rest/api/3/issue/ENG-7", "POST /rest/api/3/issue/ENG-7/comment"]);
});

test("--any-direction moves a done Jira issue back through a transition, and only through one", async () => {
  const back = await jiraUpdate({ status: "In Progress", anyDirection: true },
    jira({ name: "Done", key: "done" }, [{ id: "31", to: jiraStatus("In Progress", "indeterminate") }]));
  expect(back.record).toMatchObject({ outcome: "updated", status: { outcome: "moved", name: "In Progress" } });
  expect(writes(back.sent).map(request => [path(request), request.body])).toEqual([
    ["POST /rest/api/3/issue/ENG-7/transitions", { transition: { id: "31" } }]]);
  const none = await jiraUpdate({ status: "Selected", anyDirection: true }, jira({ name: "Done", key: "done" }, [],
    { statuses: [{ id: "9", name: "Selected" }] }));
  expect(none.record).toMatchObject({ outcome: "failed", status: { outcome: "no-transition", name: "Selected" } });
  expect(writes(none.sent)).toEqual([]);
});

test("Jira assigns a person, me, or nobody, after checking Jira lets them take the issue", async () => {
  const person = await jiraUpdate({ assignee: "557058:abc-1" }, jiraBoard(undefined, [], { assignable: ["557058:abc-1"] }));
  expect(person.record).toMatchObject({ outcome: "updated", assignee: { outcome: "set", id: "557058:abc-1" } });
  expect(writes(person.sent).map(request => [path(request), request.body])).toEqual([
    ["PUT /rest/api/3/issue/ENG-7/assignee", { accountId: "557058:abc-1" }]]);
  const me = await jiraUpdate({ assignee: "me" }, jiraBoard(undefined, [], { assignable: ["acc-me"] }));
  expect(me.record.assignee).toEqual({ outcome: "set", id: "acc-me" });
  expect(writes(me.sent)[0]!.body).toEqual({ accountId: "acc-me" });
  const nobody = await jiraUpdate({ assignee: "none" }, jiraBoard());
  expect(nobody.record.assignee).toEqual({ outcome: "set", id: null });
  expect(writes(nobody.sent)[0]!.body).toEqual({ accountId: null });
  expect(nobody.sent.map(path)).not.toContain("GET /rest/api/3/user/assignable/search");
});

test("a Jira person who cannot take the issue is unknown-person, and nothing is written", async () => {
  const { record, sent } = await jiraUpdate({ status: "In Progress", assignee: "acc-x", comment: "hello there" },
    jiraBoard(undefined, [{ id: "11", to: jiraStatus("In Progress", "indeterminate") }]));
  expect(record).toMatchObject({ outcome: "failed", reason: "failed", assignee: { outcome: "unknown-person", id: "acc-x" },
    status: { outcome: "not-attempted" }, comment: "not-attempted" });
  expect(record.diagnostic).toContain("--assignee");
  expect(writes(sent)).toEqual([]);
});

test("Jira priority and fix version come from the issue's edit screen", async () => {
  const { record, sent } = await jiraUpdate({ priority: "highest", milestone: "10043" }, jiraBoard());
  expect(record).toMatchObject({ outcome: "updated", priority: { outcome: "set", name: "Highest" },
    milestone: { outcome: "set", id: "10043", name: "1.1" } });
  expect(writes(sent).map(request => [path(request), request.body])).toEqual([
    ["PUT /rest/api/3/issue/ENG-7", { fields: { priority: { id: "1" } } }],
    ["PUT /rest/api/3/issue/ENG-7", { fields: { fixVersions: [{ id: "10043" }] } }]]);
  expect(sent.filter(request => path(request) === "GET /rest/api/3/issue/ENG-7/editmeta")).toHaveLength(1);
  const none = await jiraUpdate({ milestone: "none" }, jiraBoard());
  expect(none.record.milestone).toEqual({ outcome: "set", id: null, name: null });
  expect(writes(none.sent)[0]!.body).toEqual({ fields: { fixVersions: [] } });
});

test("an unknown Jira priority or fix version writes nothing, and an edit screen without the field fails", async () => {
  const unknown = await jiraUpdate({ priority: "Blocker", milestone: "999", addLabel: ["x"] }, jiraBoard());
  expect(unknown.record).toMatchObject({ outcome: "failed", reason: "failed", priority: { outcome: "unknown-priority", name: "Blocker" },
    milestone: { outcome: "unknown-milestone", id: "999", name: null }, labels: { added: [] } });
  expect(unknown.record.diagnostic).toContain("--priority");
  expect(unknown.record.diagnostic).toContain("--milestone");
  expect(writes(unknown.sent)).toEqual([]);
  const hidden = await jiraUpdate({ priority: "Medium" }, jiraBoard(undefined, [], { editmeta: { fields: {} } }));
  expect(hidden.record).toMatchObject({ outcome: "failed", reason: "failed", priority: { outcome: "not-attempted" } });
  expect(hidden.record.diagnostic).toContain("edit screen");
  const unreadable = await jiraUpdate({ priority: "Medium" }, jiraBoard(undefined, [], { editmeta: { fields: "nope" } }));
  expect(unreadable.record).toMatchObject({ outcome: "failed", reason: "failed" });
  expect(unreadable.record.diagnostic).toContain("could not read");
  expect(writes(unreadable.sent)).toEqual([]);
});

test("a custom select field on the Jira edit screen does not stop the priority or fix version", async () => {
  const editmeta = { fields: {
    priority: { allowedValues: [{ id: "1", name: "Highest" }, { id: "3", name: "Medium" }] },
    fixVersions: { allowedValues: [{ id: "10042", name: "1.0" }, { id: "10043", name: "1.1" }] },
    customfield_10050: { allowedValues: [{ id: "10100", value: "Red" }, { id: "10101", value: "Blue" }] },
    customfield_10051: { schema: { type: "string" } } } };
  const { record, sent } = await jiraUpdate({ priority: "Medium", milestone: "10042" }, jiraBoard(undefined, [], { editmeta }));
  expect(record).toMatchObject({ outcome: "updated", priority: { outcome: "set", name: "Medium" },
    milestone: { outcome: "set", id: "10042", name: "1.0" } });
  expect(writes(sent).map(request => [path(request), request.body])).toEqual([
    ["PUT /rest/api/3/issue/ENG-7", { fields: { priority: { id: "3" } } }],
    ["PUT /rest/api/3/issue/ENG-7", { fields: { fixVersions: [{ id: "10042" }] } }]]);
});

test("a malformed Jira priority or fix version on the edit screen still fails, and nothing is written", async () => {
  const good = [{ id: "1", name: "Highest" }];
  for (const fields of [{ priority: { allowedValues: [{ id: "1", value: "Highest" }] }, fixVersions: { allowedValues: good } },
    { priority: { allowedValues: good }, fixVersions: { allowedValues: [{ id: "", name: "1.0" }] } },
    { priority: { allowedValues: "nope" }, fixVersions: { allowedValues: good } },
    { priority: "nope", fixVersions: { allowedValues: good } }]) {
    const { record, sent } = await jiraUpdate({ priority: "Highest", milestone: "1" }, jiraBoard(undefined, [], { editmeta: { fields } }));
    expect(record).toMatchObject({ outcome: "failed", reason: "failed" });
    expect(record.diagnostic).toContain("could not read");
    expect(writes(sent)).toEqual([]);
  }
});

test("Jira --sprint moves the issue into the board's one active sprint, or to the backlog", async () => {
  const current = await jiraUpdate({ sprint: "current" }, jiraBoard());
  expect(current.record).toMatchObject({ outcome: "updated", sprint: { outcome: "set", name: "Sprint 7" } });
  expect(writes(current.sent).map(request => [path(request), request.body])).toEqual([["POST /rest/agile/1.0/sprint/7/issue", { issues: ["ENG-7"] }]]);
  const backlog = await jiraUpdate({ sprint: "none" }, jiraBoard());
  expect(backlog.record.sprint).toEqual({ outcome: "set", name: null });
  expect(writes(backlog.sent).map(request => [path(request), request.body])).toEqual([["POST /rest/agile/1.0/backlog/issue", { issues: ["ENG-7"] }]]);
  expect(backlog.sent.map(path)).not.toContain("GET /rest/agile/1.0/board/42/sprint");
});

test("Jira --sprint current with no single active sprint is no-sprint, and a Kanban board or none is not-configured", async () => {
  for (const sprints of [[], [{ id: 7, name: "A" }, { id: 8, name: "B" }]]) {
    const { record, sent } = await jiraUpdate({ sprint: "current", comment: "hello there" }, jiraBoard(undefined, [], { sprints }));
    expect(record).toMatchObject({ outcome: "failed", reason: "failed", sprint: { outcome: "no-sprint", name: null }, comment: "not-attempted" });
    expect(writes(sent)).toEqual([]);
  }
  const kanban = await jiraUpdate({ sprint: "current" }, jiraBoard(undefined, [], { sprints: "kanban" }));
  expect(kanban.record).toMatchObject({ outcome: "failed", reason: "not-configured" });
  await withFixture(async (primary, directory) => {
    await writeFile(join(primary, ".timber.toml"), settings.replace("board = 42\n", ""));
    const sent: Sent[] = [];
    const logins = { count: 0 };
    const record = await updateIssue(primary, "ENG-7", { sprint: "none" }, services(sent, directory, () => undefined, 5_000, logins));
    expect(record).toMatchObject({ outcome: "failed", reason: "not-configured", sprint: { outcome: "not-attempted" } });
    expect([sent, logins.count]).toEqual([[], 0]);
  });
});

test("Jira writes every part in order: status, labels, assignee, priority, sprint, milestone, fields, comment", async () => {
  const { record, sent } = await jiraUpdate({ status: "In Progress", addLabel: ["a"], assignee: "acc-1", priority: "Medium", sprint: "current",
    milestone: "10042", field: ["Context=why"], comment: "hello there" },
  jiraBoard(undefined, [{ id: "11", to: jiraStatus("In Progress", "indeterminate") }], { assignable: ["acc-1"] }));
  expect(record).toMatchObject({ outcome: "updated", status: { outcome: "moved" }, assignee: { outcome: "set" }, priority: { outcome: "set" },
    sprint: { outcome: "set" }, milestone: { outcome: "set" }, fields: [{ outcome: "set" }], comment: "added" });
  expect(writes(sent).map(request => [path(request), JSON.stringify(request.body).slice(0, 14)])).toEqual([
    ["POST /rest/api/3/issue/ENG-7/transitions", "{\"transition\":"], ["PUT /rest/api/3/issue/ENG-7", "{\"update\":{\"la"],
    ["PUT /rest/api/3/issue/ENG-7/assignee", "{\"accountId\":\""], ["PUT /rest/api/3/issue/ENG-7", "{\"fields\":{\"pr"],
    ["POST /rest/agile/1.0/sprint/7/issue", "{\"issues\":[\"EN"], ["PUT /rest/api/3/issue/ENG-7", "{\"fields\":{\"fi"],
    ["PUT /rest/api/3/issue/ENG-7", "{\"fields\":{\"cu"], ["POST /rest/api/3/issue/ENG-7/comment", "{\"body\":{\"type"]]);
});

test("a refused Jira assignee stops the later parts and keeps what ran", async () => {
  const { record } = await jiraUpdate({ addLabel: ["a"], assignee: "acc-1", milestone: "10042" },
    jiraBoard(undefined, [], { assignable: ["acc-1"], refuse: ["PUT /rest/api/3/issue/ENG-7/assignee"] }));
  expect(record).toMatchObject({ outcome: "failed", reason: "failed", labels: { added: ["a"] }, assignee: { outcome: "not-attempted", id: "acc-1" },
    milestone: { outcome: "not-attempted" } });
  expect(record.diagnostic).toContain("assignee");
});

// GitHub board changes

const today = new Date();
const daysFromToday = (days: number) => new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate() + days)).toISOString().slice(0, 10);

/** The GitHub repository above, plus assignees, milestones and the project's Priority and iteration fields. */
function githubBoard(issue: object = githubIssue(), options: { assignable?: string[]; milestones?: Record<string, string>;
  priority?: object | null; iterations?: object[] | null; item?: boolean; assigned?: string[]; refuse?: string[] } = {}): Answer {
  const base = github(issue);
  return request => {
    const at = path(request);
    if (options.refuse?.includes(at)) return new Response("{}", { status: 422 });
    if (at === "GET /user") return Response.json({ login: "Octo" });
    const assignee = /^GET \/repos\/acme\/widgets\/assignees\/(.+)$/u.exec(at);
    if (assignee) return (options.assignable ?? []).includes(decodeURIComponent(assignee[1]!)) ? new Response(null, { status: 204 }) : new Response("{}", { status: 404 });
    const milestone = /^GET \/repos\/acme\/widgets\/milestones\/(\d+)$/u.exec(at);
    if (milestone) {
      const title = options.milestones?.[milestone[1]!];
      return title === undefined ? new Response("{}", { status: 404 }) : Response.json({ number: Number(milestone[1]), title });
    }
    if (at === "PATCH /repos/acme/widgets/issues/12") {
      const body = request.body as { assignees?: string[] };
      if (body.assignees !== undefined) return Response.json({ assignees: (options.assigned ?? body.assignees).map(login => ({ login })) });
    }
    if (at === "POST /graphql") {
      const { query, variables } = request.body as { query: string; variables: Record<string, unknown> };
      if (query.includes("TimberProjectBoardFields")) {
        expect(variables).toEqual({ owner: "acme", number: 5, issue: "I_12" });
        return Response.json({ data: {
          repositoryOwner: { projectV2: { id: "P_5", priority: options.priority === undefined
            ? { id: "F_prio", options: [{ id: "opt-p1", name: "P1" }, { id: "opt-p2", name: "P2" }] } : options.priority,
          fields: { nodes: [{}, options.iterations === null ? {} : { id: "F_iter", configuration: { iterations: options.iterations ?? [
            { id: "it-old", title: "Iteration 1", startDate: daysFromToday(-20), duration: 14 },
            { id: "it-now", title: "Iteration 2", startDate: daysFromToday(-3), duration: 14 }] } }] } } },
          node: { projectItems: { nodes: options.item === false ? [] : [{ id: "item-1", project: { id: "P_5" } }] } },
        } });
      }
      if (query.includes("TimberSetProjectField")) return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "item-1" } } } });
      if (query.includes("TimberClearProjectField")) return Response.json({ data: { clearProjectV2ItemFieldValue: { projectV2Item: { id: "item-1" } } } });
    }
    return base(request);
  };
}

test("without the new options a GitHub update sends the same requests", async () => {
  const { record, sent } = await githubUpdate({ status: "In review", addLabel: ["bot:taken"] }, github());
  expect(record).toMatchObject({ outcome: "updated", ...notAskedParts });
  expect(sent.map(path)).toEqual(["GET /repos/acme/widgets/issues/12", "POST /graphql", "POST /graphql", "POST /repos/acme/widgets/issues/12/labels"]);
});

test("GitHub --any-direction reopens a closed issue before setting its Status", async () => {
  const { record, sent } = await githubUpdate({ status: "In review", anyDirection: true }, github(githubIssue("closed")));
  expect(record).toMatchObject({ outcome: "updated", status: { outcome: "moved", name: "In review" } });
  const changes = writes(sent);
  expect(changes.map(path)).toEqual(["PATCH /repos/acme/widgets/issues/12", "POST /graphql"]);
  expect(changes[0]!.body).toEqual({ state: "open", state_reason: "reopened" });
  expect(mutation(changes[1]!)).toEqual({ project: "P_5", item: "item-1", field: "F_status", option: "opt-review" });
  // With --close the issue stays closed, as before.
  const closed = await githubUpdate({ status: "Done", close: true, anyDirection: true }, github(githubIssue("closed")));
  expect(writes(closed.sent).map(path)).toEqual(["POST /graphql"]);
  const failed = await githubUpdate({ status: "In review", anyDirection: true },
    github(githubIssue("closed"), { id: "item-1", status: "Done" }, { status: true }));
  expect(failed.record).toMatchObject({ outcome: "failed", reason: "forbidden" });
  expect(failed.record.diagnostic).toStartWith("The issue was reopened, but its project Status was not set");
});

test("GitHub assigns a login, me, or nobody, replacing who was there", async () => {
  // An enterprise managed user login holds an underscore.
  const managed = await githubUpdate({ assignee: "mona_octo" }, githubBoard(undefined, { assignable: ["mona_octo"] }));
  expect(managed.record.assignee).toEqual({ outcome: "set", id: "mona_octo" });
  const person = await githubUpdate({ assignee: "ada-l" }, githubBoard(undefined, { assignable: ["ada-l"] }));
  expect(person.record).toMatchObject({ outcome: "updated", assignee: { outcome: "set", id: "ada-l" } });
  expect(writes(person.sent).map(request => [path(request), request.body])).toEqual([["PATCH /repos/acme/widgets/issues/12", { assignees: ["ada-l"] }]]);
  const me = await githubUpdate({ assignee: "me" }, githubBoard(undefined, { assignable: ["Octo"] }));
  expect(me.record.assignee).toEqual({ outcome: "set", id: "Octo" });
  const nobody = await githubUpdate({ assignee: "none" }, githubBoard());
  expect(nobody.record.assignee).toEqual({ outcome: "set", id: null });
  expect(writes(nobody.sent)[0]!.body).toEqual({ assignees: [] });
});

test("a GitHub login that cannot be assigned writes nothing, and one GitHub drops fails", async () => {
  const unknown = await githubUpdate({ assignee: "stranger", comment: "hello there" }, githubBoard());
  expect(unknown.record).toMatchObject({ outcome: "failed", reason: "failed", assignee: { outcome: "unknown-person", id: "stranger" }, comment: "not-attempted" });
  expect(writes(unknown.sent)).toEqual([]);
  const dropped = await githubUpdate({ assignee: "ada-l" }, githubBoard(undefined, { assignable: ["ada-l"], assigned: [] }));
  expect(dropped.record).toMatchObject({ outcome: "failed", reason: "failed", assignee: { outcome: "not-attempted" } });
  expect(dropped.record.diagnostic).toContain("assignee");
});

test("GitHub sets or clears the milestone by number", async () => {
  const set = await githubUpdate({ milestone: "3" }, githubBoard(undefined, { milestones: { 3: "v1.0" } }));
  expect(set.record).toMatchObject({ outcome: "updated", milestone: { outcome: "set", id: "3", name: "v1.0" } });
  expect(writes(set.sent).map(request => [path(request), request.body])).toEqual([["PATCH /repos/acme/widgets/issues/12", { milestone: 3 }]]);
  const cleared = await githubUpdate({ milestone: "none" }, githubBoard());
  expect(writes(cleared.sent)[0]!.body).toEqual({ milestone: null });
  const unknown = await githubUpdate({ milestone: "4" }, githubBoard());
  expect(unknown.record).toMatchObject({ outcome: "failed", milestone: { outcome: "unknown-milestone", id: "4", name: null } });
  expect(writes(unknown.sent)).toEqual([]);
});

test("GitHub priority is the project's Priority field, single select or text", async () => {
  const select = await githubUpdate({ priority: "p1" }, githubBoard());
  expect(select.record.priority).toEqual({ outcome: "set", name: "P1" });
  expect(mutation(writes(select.sent)[0]!)).toEqual({ project: "P_5", item: "item-1", field: "F_prio", value: { singleSelectOptionId: "opt-p1" } });
  const text = await githubUpdate({ priority: "Soon" }, githubBoard(undefined, { priority: { id: "F_text", dataType: "TEXT" }, item: false }));
  expect(text.record.priority).toEqual({ outcome: "set", name: "Soon" });
  const changes = writes(text.sent);
  expect(mutation(changes[0]!)).toEqual({ project: "P_5", content: "I_12" });
  expect(mutation(changes[1]!)).toEqual({ project: "P_5", item: "item-new", field: "F_text", value: { text: "Soon" } });
  const unknown = await githubUpdate({ priority: "P9" }, githubBoard());
  expect(unknown.record).toMatchObject({ outcome: "failed", priority: { outcome: "unknown-priority", name: "P9" } });
  expect(writes(unknown.sent)).toEqual([]);
  const missing = await githubUpdate({ priority: "P1" }, githubBoard(undefined, { priority: null }));
  expect(missing.record).toMatchObject({ outcome: "failed", reason: "not-configured" });
  expect(writes(missing.sent)).toEqual([]);
});

test("GitHub --sprint sets the current iteration or clears it, and a status move shares the item it adds", async () => {
  const current = await githubUpdate({ sprint: "current" }, githubBoard());
  expect(current.record.sprint).toEqual({ outcome: "set", name: "Iteration 2" });
  expect(mutation(writes(current.sent)[0]!)).toEqual({ project: "P_5", item: "item-1", field: "F_iter", value: { iterationId: "it-now" } });
  const cleared = await githubUpdate({ sprint: "none" }, githubBoard());
  expect(mutation(writes(cleared.sent)[0]!)).toEqual({ project: "P_5", item: "item-1", field: "F_iter" });
  const notOnBoard = await githubUpdate({ sprint: "none" }, githubBoard(undefined, { item: false }));
  expect(notOnBoard.record.sprint).toEqual({ outcome: "set", name: null });
  expect(writes(notOnBoard.sent)).toEqual([]);
  const both = await githubUpdate({ status: "In review", sprint: "current" }, (request => {
    const body = request.body as { query?: string } | undefined;
    // Neither read finds an item, so the status move adds it once and the iteration reuses it.
    if (body?.query?.includes("TimberProjectStatusItem")) return github(githubIssue(), null)(request);
    return githubBoard(undefined, { item: false })(request);
  }) as Answer);
  expect(both.record).toMatchObject({ outcome: "updated", sprint: { outcome: "set" } });
  expect(writes(both.sent).map(request => Object.keys(mutation(request)).join(","))).toEqual([
    "project,content", "project,item,field,option", "project,item,field,value"]);
  expect(mutation(writes(both.sent)[2]!)).toMatchObject({ item: "item-new" });
});

test("GitHub --sprint current without a current iteration is no-sprint; without an iteration field or project it is not-configured", async () => {
  const none = await githubUpdate({ sprint: "current" }, githubBoard(undefined, { iterations: [
    { id: "it-old", title: "Iteration 1", startDate: daysFromToday(-30), duration: 14 }] }));
  expect(none.record).toMatchObject({ outcome: "failed", reason: "failed", sprint: { outcome: "no-sprint", name: null } });
  expect(writes(none.sent)).toEqual([]);
  const noField = await githubUpdate({ sprint: "current" }, githubBoard(undefined, { iterations: null }));
  expect(noField.record).toMatchObject({ outcome: "failed", reason: "not-configured" });
  await withFixture(async (primary, directory) => {
    await writeFile(join(primary, ".timber.toml"), "default_tracker = \"github\"\n");
    for (const options of [{ sprint: "current" }, { priority: "P1" }]) {
      const sent: Sent[] = [];
      const logins = { count: 0 };
      const record = await updateIssue(primary, "12", options, services(sent, directory, () => undefined, 5_000, logins));
      expect(record).toMatchObject({ outcome: "failed", reason: "not-configured" });
      expect([sent, logins.count]).toEqual([[], 0]);
    }
  });
});

test("an unreadable GitHub project answer fails before any write", async () => {
  const { record, sent } = await githubUpdate({ priority: "P1", comment: "hello there" }, request => {
    if ((request.body as { query?: string } | undefined)?.query?.includes("TimberProjectBoardFields")) return Response.json({ data: { repositoryOwner: "?" } });
    return githubBoard()(request);
  });
  expect(record).toMatchObject({ outcome: "failed", reason: "failed", comment: "not-attempted" });
  expect(writes(sent)).toEqual([]);
});

// Linear board changes

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** The Linear workspace above, plus team members, priorities, the active cycle and projects. */
function linearBoard(options: { members?: string[]; cycle?: object | null; projects?: Record<string, string[]>; refuse?: string } = {}): Answer {
  const base = linear();
  return request => {
    const { query, variables } = request.body as { query: string; variables: Record<string, unknown> };
    if (query.includes("TimberLinearViewer")) return Response.json({ data: { viewer: { id: uuid(9) } } });
    if (query.includes("TimberLinearAssignee")) {
      expect(variables.team).toBe("team-1");
      const id = String(variables.user);
      return Response.json({ data: { team: { members: { nodes: (options.members ?? []).includes(id) ? [{ id, active: true }] : [] } } } });
    }
    if (query.includes("TimberLinearPriorities")) {
      return Response.json({ data: { issuePriorityValues: [{ priority: 0, label: "No priority" }, { priority: 1, label: "Urgent" },
        { priority: 2, label: "High" }, { priority: 3, label: "Medium" }, { priority: 4, label: "Low" }] } });
    }
    if (query.includes("TimberLinearCycle")) {
      return Response.json({ data: { team: { activeCycle: options.cycle === undefined ? { id: "cyc-1", name: null, number: 12 } : options.cycle } } });
    }
    if (query.includes("TimberLinearProject")) {
      const id = String(variables.project);
      const teams = options.projects?.[id];
      return Response.json({ data: { projects: { nodes: teams === undefined ? [] : [{ id, name: "Launch", teams: { nodes: teams.map(team => ({ id: team })) } }] } } });
    }
    if (query.includes("TimberLinearSet")) {
      if (options.refuse !== undefined && query.includes(options.refuse)) return Response.json({ data: { issueUpdate: { success: false } } });
      return Response.json({ data: { issueUpdate: { success: true } } });
    }
    return base(request);
  };
}

test("without the new options a Linear update sends the same requests", async () => {
  const { record, sent } = await linearUpdate({ status: "In Progress", comment: "Picked up" }, linear());
  expect(record).toMatchObject({ outcome: "updated", ...notAskedParts });
  expect(sent.map(request => (request.body as { query: string }).query.match(/(query|mutation) (\w+)/u)![2])).toEqual([
    "TimberLinearUpdateIssue", "TimberLinearMove", "TimberLinearComment"]);
});

test("Linear --any-direction moves a started issue back", async () => {
  const { record, sent } = await linearUpdate({ status: "Todo", anyDirection: true }, (request => {
    const body = request.body as { query: string };
    if (body.query.includes("TimberLinearUpdateIssue")) {
      return Response.json({ data: { issue: { id: "uuid-3", trashed: false, state: { id: "s-done", name: "Done", type: "completed" },
        team: { id: "team-1", states: { nodes: [{ id: "s-todo", name: "Todo", type: "unstarted" }, { id: "s-done", name: "Done", type: "completed" }] } },
        labels: { nodes: [] } } } });
    }
    return linear()(request);
  }) as Answer);
  expect(record.status).toEqual({ outcome: "moved", name: "Todo" });
  expect(writes(sent).map(mutation)).toEqual([{ id: "uuid-3", state: "s-todo" }]);
});

test("Linear assigns a team member, me, or nobody", async () => {
  const person = await linearUpdate({ assignee: uuid(1) }, linearBoard({ members: [uuid(1)] }));
  expect(person.record).toMatchObject({ outcome: "updated", assignee: { outcome: "set", id: uuid(1) } });
  expect(writes(person.sent).map(mutation)).toEqual([{ id: "uuid-3", assigneeId: uuid(1) }]);
  const me = await linearUpdate({ assignee: "me" }, linearBoard({ members: [uuid(9)] }));
  expect(me.record.assignee).toEqual({ outcome: "set", id: uuid(9) });
  const nobody = await linearUpdate({ assignee: "none" }, linearBoard());
  expect(writes(nobody.sent).map(mutation)).toEqual([{ id: "uuid-3", assigneeId: null }]);
  const stranger = await linearUpdate({ assignee: uuid(2), comment: "hello there" }, linearBoard({ members: [uuid(1)] }));
  expect(stranger.record).toMatchObject({ outcome: "failed", assignee: { outcome: "unknown-person", id: uuid(2) }, comment: "not-attempted" });
  expect(writes(stranger.sent)).toEqual([]);
});

test("Linear priority by its label, and the active cycle", async () => {
  const { record, sent } = await linearUpdate({ priority: "high", sprint: "current" }, linearBoard());
  expect(record).toMatchObject({ outcome: "updated", priority: { outcome: "set", name: "High" }, sprint: { outcome: "set", name: "Cycle 12" } });
  expect(writes(sent).map(mutation)).toEqual([{ id: "uuid-3", priority: 2 }, { id: "uuid-3", cycleId: "cyc-1" }]);
  const cleared = await linearUpdate({ sprint: "none" }, linearBoard());
  expect(writes(cleared.sent).map(mutation)).toEqual([{ id: "uuid-3", cycleId: null }]);
  const unknown = await linearUpdate({ priority: "Critical", sprint: "current" }, linearBoard({ cycle: null }));
  expect(unknown.record).toMatchObject({ outcome: "failed", priority: { outcome: "unknown-priority", name: "Critical" },
    sprint: { outcome: "no-sprint", name: null } });
  expect(writes(unknown.sent)).toEqual([]);
});

test("a Linear milestone is a project of the issue's team", async () => {
  const set = await linearUpdate({ milestone: uuid(5) }, linearBoard({ projects: { [uuid(5)]: ["team-2", "team-1"] } }));
  expect(set.record.milestone).toEqual({ outcome: "set", id: uuid(5), name: "Launch" });
  expect(writes(set.sent).map(mutation)).toEqual([{ id: "uuid-3", projectId: uuid(5) }]);
  const other = await linearUpdate({ milestone: uuid(5) }, linearBoard({ projects: { [uuid(5)]: ["team-2"] } }));
  expect(other.record).toMatchObject({ outcome: "failed", milestone: { outcome: "unknown-milestone" } });
  expect(writes(other.sent)).toEqual([]);
  const none = await linearUpdate({ milestone: "none" }, linearBoard());
  expect(writes(none.sent).map(mutation)).toEqual([{ id: "uuid-3", projectId: null }]);
});

test("a Linear part Linear refuses stops the later parts, and an unreadable answer writes nothing", async () => {
  const refused = await linearUpdate({ priority: "High", milestone: "none" }, linearBoard({ refuse: "priority" }));
  expect(refused.record).toMatchObject({ outcome: "failed", reason: "failed", priority: { outcome: "not-attempted" }, milestone: { outcome: "not-attempted" } });
  expect(refused.record.diagnostic).toContain("priority");
  const unreadable = await linearUpdate({ sprint: "current" }, (request => {
    if ((request.body as { query: string }).query.includes("TimberLinearCycle")) return Response.json({ data: { team: { activeCycle: { id: 3 } } } });
    return linearBoard()(request);
  }) as Answer);
  expect(unreadable.record).toMatchObject({ outcome: "failed", reason: "failed" });
  expect(writes(unreadable.sent)).toEqual([]);
});

test("refused board options contact nothing and read no login", async () => {
  const cases: [string, IssueUpdateOptions][] = [
    ["ENG-7", { anyDirection: true, comment: "x" }],
    ["ENG-7", { assignee: "has space" }],
    ["ENG-7", { assignee: "" }],
    ["12", { tracker: "github", assignee: "-bad" }],
    ["12", { tracker: "github", assignee: "a/b" }],
    ["LIN-3", { tracker: "linear", assignee: "ada" }],
    ["ENG-7", { priority: "" }],
    ["ENG-7", { priority: "bad\nname" }],
    ["ENG-7", { sprint: "next" }],
    ["ENG-7", { milestone: "v1" }],
    ["12", { tracker: "github", milestone: "0" }],
    ["LIN-3", { tracker: "linear", milestone: "10042" }],
  ];
  for (const [key, options] of cases) {
    await withFixture(async (primary, directory) => {
      const sent: Sent[] = [];
      const logins = { count: 0 };
      const record = await updateIssue(primary, key, options, services(sent, directory, () => undefined, 5_000, logins));
      expect(record).toMatchObject({ outcome: "failed", reason: "failed" });
      expect(record.diagnostic).not.toBeNull();
      expect([sent, logins.count]).toEqual([[], 0]);
      // Refused values are never echoed.
      expect(record.assignee.id).toBeNull();
      expect(record.milestone.id).toBeNull();
    });
  }
});

test("the CLI takes the board options", async () => {
  await withFixture(async primary => {
    // An unknown sprint value is refused after every option is read, so nothing is contacted.
    const result = await cli(primary, ["ENG-7", "--status", "To Do", "--any-direction", "--assignee", "me", "--priority", "High",
      "--sprint", "later", "--milestone", "none"]);
    expect(result.exitCode).toBe(1);
    expect(result.record).toMatchObject({ outcome: "failed", reason: "failed", assignee: { outcome: "not-attempted" },
      priority: { outcome: "not-attempted" }, sprint: { outcome: "not-attempted" }, milestone: { outcome: "not-attempted" } });
    expect(result.record.diagnostic).toContain("--sprint");
    const loose = await cli(primary, ["ENG-7", "--any-direction", "--comment", "hello there"]);
    expect(loose.exitCode).toBe(1);
    expect(loose.record.diagnostic).toContain("--any-direction needs --status");
  });
});
