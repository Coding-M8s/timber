import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git, withRepository } from "./helpers/git";
import { snapshot } from "./helpers/snapshot";
import { readAppIssues } from "../src/app-issues/read";
import type { AppIssuesOptions, AppIssuesRecord, AppIssuesServices } from "../src/app-issues/read";
import { loadRepositoryConfig } from "../src/config";
import { resolveGithubRepository } from "../src/github/repository";
import { readIssueLink } from "../src/git/issue-link";
import { discoverRepository } from "../src/git/repository";
import { listWorktreeInventory } from "../src/git/worktrees";

const githubToken = "ghp_SECRET_GITHUB_9a3c";
const linearToken = "lin_api_SECRET_LINEAR_41d7";
const jiraToken = "SECRET_JIRA_TOKEN_c0de";
const jiraEmail = "secret.person@example.invalid";
const secrets = [githubToken, linearToken, jiraToken, jiraEmail];

const withProject = `default_tracker = "github"
[jira]
site_url = "https://acme.atlassian.net"
project = "ENG"
[github]
project = "Acme/5"
[linear]
team = "LIN"
`;
const withoutProject = `default_tracker = "github"
`;

type Answer = (url: URL, init: RequestInit) => Response | Promise<Response>;
const graphqlBody = (init: RequestInit) => JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };

/** Real Git reads; every tracker request but the account goes to `answer`, and `requests` counts them. */
function services(requests: string[], home: string, answer: Answer): AppIssuesServices {
  const env = { XDG_CONFIG_HOME: join(home, "config"), JIRA_EMAIL: jiraEmail, JIRA_API_TOKEN: jiraToken };
  return {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository, env),
    listWorktreeInventory: repository => listWorktreeInventory(repository),
    readIssueLink: (repository, tree) => readIssueLink(repository, tree),
    githubRepository: (repository, config) => resolveGithubRepository(repository, config),
    timeoutMs: 5_000,
    now: () => new Date(2026, 10, 20, 12),
    trackers: {
      env,
      fetch: async (url, init) => {
        const parsed = new URL(url);
        const body = parsed.pathname === "/graphql" ? graphqlBody(init).query.split("(")[0]! : `${init.method} ${parsed.pathname}`;
        requests.push(body);
        if (parsed.href === "https://api.github.com/user") return Response.json({ login: "octo" });
        if (parsed.pathname === "/rest/api/3/myself") return Response.json({ accountId: "me" });
        if (parsed.pathname === "/rest/api/3/search/jql" && parsed.searchParams.get("jql")!.includes("development")) return Response.json({ issues: [] });
        if (parsed.href === "https://api.linear.app/graphql" && /^query TimberLinear(PullRequests|Blockers)\(/u.test(graphqlBody(init).query)) {
          return Response.json({ data: { issues: { nodes: [] } } });
        }
        return answer(parsed, init);
      },
      githubToken: async () => githubToken,
      linearToken: async () => linearToken,
      jiraCredentials: async () => null,
    },
  };
}

async function withFixture(settings: string, run: (fixture: { primary: string; directory: string; all: string[] }) => Promise<void>) {
  await withRepository(async (primary, directory) => {
    await git(primary, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    await writeFile(join(primary, ".timber.toml"), settings);
    await mkdir(join(directory, "config"));
    await run({ primary, directory, all: [primary] });
  });
}

const run = (primary: string, query: string, options: AppIssuesOptions, service: AppIssuesServices) =>
  readAppIssues(primary, query, undefined, options, service);
const noSecrets = (record: AppIssuesRecord) => { for (const secret of secrets) expect(JSON.stringify(record)).not.toContain(secret); };
const priorities = (record: AppIssuesRecord) => record.issues.map(issue => [issue.key, issue.priority]);

const restIssue = (number: number) => ({ number, state: "open", title: `Issue ${number}`,
  html_url: `https://github.com/acme/widgets/issues/${number}`, assignee: null, assignees: [], labels: [], milestone: null });

/** Answers the batched link query for every issue it names, with no pull requests or blockers, and each issue's project items. */
function githubLinks(init: RequestInit, items: Record<string, unknown> = {}, pulls: Record<string, object[]> = {}): Response {
  const { query } = graphqlBody(init);
  expect(query).toStartWith("query TimberIssuePullRequests(");
  const answers: Record<string, unknown> = {};
  for (const [, number] of query.matchAll(/i([0-9]+): issue\(number: \1\)/gu)) {
    const nodes = pulls[number!] ?? [];
    answers[`i${number}`] = { closedByPullRequestsReferences: { totalCount: nodes.length, nodes },
      blockedBy: { totalCount: 0, nodes: [] }, ...(number! in items ? { projectItems: items[number!] } : {}) };
  }
  return Response.json({ data: { r0: answers } });
}

const item = (owner: string, number: number, priority: unknown, status: unknown = null) => ({ project: { number, owner: { login: owner } }, status, priority });
const statuses = (record: AppIssuesRecord) => record.issues.map(issue => [issue.key, issue.projectStatus]);

test("Jira list issues carry the priority name from the search's own fields, and null when none, blank or unreadable", async () => {
  await withFixture(withProject, async ({ primary, directory, all }) => {
    const before = await snapshot(directory, all);
    const requests: string[] = [];
    const jiraIssue = (key: string, priority: unknown) => ({ key, fields: { summary: `Title ${key}`,
      status: { name: "To Do", statusCategory: { key: "new" } }, assignee: null, labels: [], issuelinks: [], fixVersions: [], priority } });
    const record = await run(primary, "open", { tracker: "jira" }, services(requests, directory, url => {
      expect(url.pathname).toBe("/rest/api/3/search/jql");
      expect(url.searchParams.get("fields")!.split(",")).toContain("priority");
      return Response.json({ issues: [jiraIssue("ENG-1", { id: "2", name: "High" }), jiraIssue("ENG-2", null), jiraIssue("ENG-3", { name: " " }),
        jiraIssue("ENG-4", { name: 5 }), jiraIssue("ENG-5", undefined)] });
    }));
    expect(record.outcome).toBe("found");
    expect(priorities(record)).toEqual([["ENG-1", { name: "High" }], ["ENG-2", null], ["ENG-3", null], ["ENG-4", null], ["ENG-5", null]]);
    // The list search and the development panel search; no request per issue.
    expect(requests.filter(request => request.includes("/issue/"))).toEqual([]);
    noSecrets(record);
    expect(await snapshot(directory, all)).toBe(before);
  });
});

test("Linear list issues carry the priority label, and null for No priority or an unreadable value", async () => {
  await withFixture(withProject, async ({ primary, directory }) => {
    const requests: string[] = [];
    const node = (key: string, extra: object) => ({ id: `id-${key}`, identifier: key, url: `https://linear.app/acme/issue/${key}/x`,
      title: `Title ${key}`, state: { name: "Todo", type: "unstarted" }, assignee: null, labels: { pageInfo: { hasNextPage: false }, nodes: [] },
      project: null, ...extra });
    const record = await run(primary, "open", { tracker: "linear" }, services(requests, directory, (_url, init) => {
      expect(graphqlBody(init).query).toContain("priority priorityLabel");
      return Response.json({ data: { issues: { pageInfo: { hasNextPage: false }, nodes: [
        node("LIN-1", { priority: 1, priorityLabel: "Urgent" }), node("LIN-2", { priority: 0, priorityLabel: "No priority" }),
        node("LIN-3", { priority: 3, priorityLabel: "" }), node("LIN-4", { priority: "high", priorityLabel: "High" }), node("LIN-5", {})] } } });
    }));
    expect(record.outcome).toBe("found");
    expect(priorities(record)).toEqual([["LIN-1", { name: "Urgent" }], ["LIN-2", null], ["LIN-3", null], ["LIN-4", null], ["LIN-5", null]]);
    expect(requests).toEqual(["query TimberLinearOpen", "query TimberLinearPullRequests", "query TimberLinearBlockers"]);
    noSecrets(record);
  });
});

test("without [github].project every GitHub issue has a null priority and the link query reads no project items", async () => {
  await withFixture(withoutProject, async ({ primary, directory }) => {
    const requests: string[] = [];
    const record = await run(primary, "open", {}, services(requests, directory, (url, init) => {
      if (url.pathname === "/graphql") {
        expect(graphqlBody(init).query).not.toContain("projectItems");
        return githubLinks(init);
      }
      return Response.json([restIssue(2), restIssue(1)]);
    }));
    expect(record.outcome).toBe("found");
    expect(priorities(record)).toEqual([["2", null], ["1", null]]);
    expect(statuses(record)).toEqual([["2", null], ["1", null]]);
    expect(requests).toEqual(["GET /repos/acme/widgets/issues", "query TimberIssuePullRequests"]);
  });
});

test("with [github].project a GitHub REST list reads each issue's Priority in the link query, matching --details", async () => {
  await withFixture(withProject, async ({ primary, directory }) => {
    const requests: string[] = [];
    const record = await run(primary, "open", {}, services(requests, directory, (url, init) => {
      if (url.pathname === "/graphql") {
        const { query } = graphqlBody(init);
        expect(query).toContain('priority: fieldValueByName(name: "Priority")');
        return githubLinks(init, {
          // A single select value, on the configured project (owner compared without case) beside another.
          1: { nodes: [item("other", 5, { name: "Low" }), item("acme", 5, { name: "P1" })] },
          // A text field.
          2: { nodes: [item("acme", 5, { text: "Urgent" })] },
          // Only on another project of the same owner, or one of another owner with the same number.
          3: { nodes: [item("acme", 6, { name: "P0" }), item("other", 5, { name: "P0" })] },
          // On the project without a value, with a blank one, or with a field of another type.
          4: { nodes: [item("acme", 5, null)] },
          5: { nodes: [item("acme", 5, { text: "  " })] },
          6: { nodes: [item("acme", 5, {})] },
          // Unreadable items.
          7: { nodes: "x" },
          // 8 answers without project items.
        }, { 1: [{ number: 9, url: "https://github.com/acme/widgets/pull/9", state: "OPEN", isDraft: false, isCrossRepository: false, headRefName: "fix-9" }] });
      }
      return Response.json([1, 2, 3, 4, 5, 6, 7, 8].map(restIssue));
    }));
    expect(record.outcome).toBe("found");
    expect(priorities(record)).toEqual([["1", { name: "P1" }], ["2", { name: "Urgent" }], ["3", null], ["4", null], ["5", null], ["6", null],
      ["7", null], ["8", null]]);
    expect(record.issues[0]!.pullRequests).toEqual([{ number: 9, url: "https://github.com/acme/widgets/pull/9", branch: "fix-9", fromFork: false, draft: false }]);
    // No request beyond the list and its one link query.
    expect(requests).toEqual(["GET /repos/acme/widgets/issues", "query TimberIssuePullRequests"]);
    noSecrets(record);
  });
});

test("with [github].project every GitHub issues API list carries each issue's Status from the configured project, adding no request", async () => {
  await withFixture(withProject, async ({ primary, directory, all }) => {
    const before = await snapshot(directory, all);
    const items = {
      // Beside another project's item, with a Priority too.
      1: { nodes: [item("other", 5, null, { name: "Done" }), item("acme", 5, { name: "P1" }, { name: "In progress" })] },
      // Status without Priority, and Priority without Status.
      2: { nodes: [item("acme", 5, null, { name: "Todo" })] },
      3: { nodes: [item("acme", 5, { name: "P2" })] },
      // Only on other projects.
      4: { nodes: [item("acme", 6, null, { name: "Todo" }), item("other", 5, null, { name: "Todo" })] },
      // A project with no single select field named Status answers {} for another field type, else null.
      5: { nodes: [item("acme", 5, null, {})] },
      6: { nodes: [item("acme", 5, null, { name: " " })] },
      7: { nodes: "x" },
    };
    const expected = [["1", "In progress"], ["2", "Todo"], ["3", null], ["4", null], ["5", null], ["6", null], ["7", null]];
    const issues = [1, 2, 3, 4, 5, 6, 7].map(restIssue);
    const link = "query TimberIssuePullRequests";
    const listing = "GET /repos/acme/widgets/issues";
    const lists = [
      { query: "open", options: {}, requests: [listing, link] },
      { query: "open", options: { milestone: "3" }, requests: [listing, link] },
      { query: "assigned", options: {}, requests: ["GET /user", listing, link] },
      { query: "search", options: {}, text: "issue", requests: [listing, link] },
    ];
    for (const { query, options, text, requests: expectedRequests } of lists) {
      const requests: string[] = [];
      const record = await readAppIssues(primary, query, text, { tracker: "github", ...options }, services(requests, directory, (url, init) => {
        if (url.pathname !== "/graphql") {
          return Response.json(issues.map(issue => ({ ...issue, milestone: { number: 3, title: "v1" } })));
        }
        expect(graphqlBody(init).query).toContain('status: fieldValueByName(name: "Status")');
        return githubLinks(init, items);
      }));
      expect({ query, outcome: record.outcome }).toEqual({ query, outcome: "found" });
      expect(statuses(record).sort()).toEqual(expected);
      expect(Object.fromEntries(priorities(record))).toMatchObject({ 1: { name: "P1" }, 2: null, 3: { name: "P2" } });
      // The list's own requests and its one link query, nothing for the Status.
      expect(requests).toEqual(expectedRequests);
    }
    expect(await snapshot(directory, all)).toBe(before);
  });
});

test("a milestone sprint exists only without [github].project, so its projectStatus is null and no project item is read", async () => {
  await withFixture(`${withoutProject}[github]
milestone = "v1"
`, async ({ primary, directory }) => {
    const requests: string[] = [];
    const record = await run(primary, "sprint", {}, services(requests, directory, (url, init) => {
      if (url.pathname === "/graphql") {
        expect(graphqlBody(init).query).not.toContain("projectItems");
        return githubLinks(init);
      }
      return Response.json(url.pathname.endsWith("/milestones") ? [{ number: 3, title: "v1" }] : [restIssue(1)]);
    }));
    expect(record.outcome).toBe("found");
    expect(statuses(record)).toEqual([["1", null]]);
    expect(requests).toEqual(["GET /repos/acme/widgets/milestones", "GET /repos/acme/widgets/issues", "query TimberIssuePullRequests"]);
  });
});

test("a GitHub login that cannot read Projects, or any refusal of the project part, still reads pull requests and blockers, with null priorities and statuses", async () => {
  await withFixture(withProject, async ({ primary, directory }) => {
    for (const refusal of [{ errors: [{ type: "INSUFFICIENT_SCOPES", message: "Your token has not been granted the required scopes." }] },
      { data: null, errors: [{ message: "Something else went wrong." }] }]) {
      const requests: string[] = [];
      const record = await run(primary, "open", {}, services(requests, directory, (url, init) => {
        if (url.pathname === "/graphql") {
          if (graphqlBody(init).query.includes("projectItems")) {
            return Response.json(refusal);
          }
          return githubLinks(init, {}, { 1: [{ number: 9, url: "https://github.com/acme/widgets/pull/9", state: "OPEN", isDraft: true,
            isCrossRepository: false, headRefName: "fix-9" }] });
        }
        return Response.json([restIssue(1), restIssue(2)]);
      }));
      expect(record.outcome).toBe("found");
      expect(priorities(record)).toEqual([["1", null], ["2", null]]);
      expect(statuses(record)).toEqual([["1", null], ["2", null]]);
      expect(record.issues.map(issue => [issue.key, issue.pullRequests?.length ?? null, issue.blockedBy])).toEqual([["1", 1, []], ["2", 0, []]]);
      expect(requests).toEqual(["GET /repos/acme/widgets/issues", "query TimberIssuePullRequests", "query TimberIssuePullRequests"]);
    }
  });
});

test("GitHub project lists read Priority with each item, so the link query reads no project items", async () => {
  await withFixture(withProject, async ({ primary, directory }) => {
    const entry = (number: number, priority: unknown) => ({ fieldValueByName: { iterationId: "now" }, status: { name: "Todo" }, priority,
      content: { number, url: `https://github.com/acme/widgets/issues/${number}`, title: `Issue ${number}`, state: "OPEN",
        assignees: { totalCount: 0, nodes: [] }, labels: { totalCount: 0, nodes: [] }, milestone: null } });
    const answer: Answer = (_url, init) => {
      const { query } = graphqlBody(init);
      if (query.includes("TimberIssuePullRequests")) {
        expect(query).not.toContain("projectItems");
        return githubLinks(init);
      }
      if (query.includes("TimberProjectIterations")) {
        return Response.json({ data: { repositoryOwner: { projectV2: { fields: { nodes: [{ name: "Iteration", configuration: { iterations: [
          { id: "now", title: "Sprint 2", startDate: "2026-11-16", duration: 14 }] } }] } } } } });
      }
      expect(query).toContain('priority: fieldValueByName(name: "Priority")');
      return Response.json({ data: { repositoryOwner: { projectV2: { field: { name: "Status", options: [{ name: "Todo" }] },
        items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [entry(1, { name: "P1" }), entry(2, { text: "Soon" }), entry(3, null),
          entry(4, {}), entry(5, "x")] } } } } });
    };
    const expected = [["1", { name: "P1" }], ["2", { name: "Soon" }], ["3", null], ["4", null], ["5", null]];
    for (const [query, options] of [["sprint", {}], ["open", { status: "Todo" }]] as const) {
      const requests: string[] = [];
      const record = await run(primary, query, options, services(requests, directory, answer));
      expect({ query, outcome: record.outcome }).toEqual({ query, outcome: "found" });
      expect(priorities(record).sort()).toEqual(expected);
      expect(requests.filter(request => request === "query TimberIssuePullRequests")).toHaveLength(1);
    }
  });
});

test("an issue missing from the link answer, or a link read cut short, has a null priority without failing the list", async () => {
  await withFixture(withProject, async ({ primary, directory }) => {
    const record = await run(primary, "open", {}, services([], directory, url => url.pathname === "/graphql"
      ? new Response(null, { status: 502 }) : Response.json([restIssue(1)])));
    expect(record).toMatchObject({ outcome: "found", reason: null });
    expect(priorities(record)).toEqual([["1", null]]);
    expect(statuses(record)).toEqual([["1", null]]);
    expect(record.issues[0]!.pullRequests).toBeNull();
  });
});
