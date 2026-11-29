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
    reason: null, diagnostic: null });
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
