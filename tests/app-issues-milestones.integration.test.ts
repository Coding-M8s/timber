import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git, withRepository } from "./helpers/git";
import { snapshot } from "./helpers/snapshot";
import { narrowJql } from "../src/app-issues/jira";
import { milestoneOrder } from "../src/app-issues/lists";
import { readAppIssues } from "../src/app-issues/read";
import type { AppIssuesOptions, AppIssuesRecord, AppIssuesServices } from "../src/app-issues/read";
import { loadRepositoryConfig } from "../src/config";
import { resolveGithubRepository } from "../src/github/repository";
import { readIssueLink } from "../src/git/issue-link";
import { discoverRepository } from "../src/git/repository";
import { listWorktreeInventory } from "../src/git/worktrees";

const githubToken = "ghp_SECRET_GITHUB_5d1e";
const linearToken = "lin_api_SECRET_LINEAR_8f02";
const jiraToken = "SECRET_JIRA_TOKEN_77aa";
const jiraEmail = "secret.person@example.invalid";
const secrets = [githubToken, linearToken, jiraToken, jiraEmail];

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

const projectId = "0b5b6d0e-4a2c-4f7e-9d61-3c2a9e1f8b40";
const otherProjectId = "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";

interface Seen { requests: { url: string; init: RequestInit }[]; logins: number }
type Answer = (url: URL, init: RequestInit) => Response | Promise<Response>;
const fresh = (): Seen => ({ requests: [], logins: 0 });
const noFetch: Answer = () => { throw new Error("must not fetch"); };
const graphqlBody = (init: RequestInit) => JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };

/** Real Git reads; trackers answer through `answer`, and link reads after the list answer with nothing linked. */
function services(seen: Seen, home: string, answer: Answer, overrides: Partial<AppIssuesServices["trackers"]> = {}): AppIssuesServices {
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
        seen.requests.push({ url, init });
        const parsed = new URL(url);
        if (parsed.href === "https://api.github.com/graphql" && graphqlBody(init).query.startsWith("query TimberIssuePullRequests(")) {
          return Response.json({ data: {} });
        }
        if (parsed.href === "https://api.linear.app/graphql" && /^query TimberLinear(PullRequests|Blockers)\(/u.test(graphqlBody(init).query)) {
          return Response.json({ data: { issues: { nodes: [] } } });
        }
        if (parsed.pathname === "/rest/api/3/search/jql" && parsed.searchParams.get("jql")!.includes("development")) return Response.json({ issues: [] });
        if (parsed.href === "https://api.github.com/user") return Response.json({ login: "octo" });
        if (parsed.pathname === "/rest/api/3/myself") return Response.json({ accountId: "me" });
        return answer(parsed, init);
      },
      githubToken: async () => { seen.logins++; return githubToken; },
      linearToken: async () => { seen.logins++; return linearToken; },
      jiraCredentials: async () => { seen.logins++; return null; },
      ...overrides,
    },
  };
}

async function withFixture(run: (fixture: { primary: string; directory: string; all: string[] }) => Promise<void>) {
  await withRepository(async (primary, directory) => {
    await git(primary, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    await writeFile(join(primary, ".timber.toml"), settings);
    await mkdir(join(directory, "config"));
    await run({ primary, directory, all: [primary] });
  });
}

const run = (primary: string, query: string, options: AppIssuesOptions, service: AppIssuesServices) =>
  readAppIssues(primary, query, query === "search" ? "widget" : undefined, options, service);
const noSecrets = (record: AppIssuesRecord) => { for (const secret of secrets) expect(JSON.stringify(record)).not.toContain(secret); };
const refuse = { githubToken: async () => { throw new Error("must not read a login"); },
  jiraCredentials: async () => { throw new Error("must not read a login"); },
  linearToken: async () => { throw new Error("must not read a login"); } };

const githubMilestone = (number: number, title: string) => ({ number, title, state: "open", url: `https://api.github.com/repos/acme/widgets/milestones/${number}` });
const restIssue = (number: number, milestone: unknown) => ({ number, state: "open", title: `Issue ${number}`,
  html_url: `https://github.com/acme/widgets/issues/${number}`, assignee: null, assignees: [], labels: [], milestone });
const version = (id: string, name: string, extra: object = {}) => ({ id, name, released: false, archived: false, ...extra });
const jiraIssue = (key: string, fixVersions: unknown) => ({ key, fields: { summary: `Title ${key}`,
  status: { name: "To Do", statusCategory: { key: "new" } }, assignee: null, labels: [], issuelinks: [], fixVersions } });
const linearNode = (key: string, project: unknown) => ({ id: `id-${key}`, identifier: key, url: `https://linear.app/acme/issue/${key}/x`,
  title: `Title ${key}`, state: { name: "Todo", type: "unstarted" }, assignee: null, labels: { pageInfo: { hasNextPage: false }, nodes: [] }, project });

test("every listed issue carries its GitHub milestone, Jira fix version or Linear project, and null when none or unreadable", async () => {
  await withFixture(async ({ primary, directory, all }) => {
    const before = await snapshot(directory, all);
    const github = await run(primary, "open", { tracker: "github" }, services(fresh(), directory, () => Response.json([
      restIssue(3, githubMilestone(2, "v0.5 Issues board")), restIssue(2, null), restIssue(1, { number: "x" }), restIssue(4, undefined)])));
    expect(github.issues.map(issue => [issue.key, issue.milestone])).toEqual([
      ["3", { id: "2", name: "v0.5 Issues board" }], ["2", null], ["1", null], ["4", null]]);

    const jira = await run(primary, "open", {}, services(fresh(), directory, url => {
      expect(url.searchParams.get("fields")!.split(",")).toContain("fixVersions");
      return Response.json({ issues: [
        jiraIssue("ENG-1", [version("10001", "1.0")]),
        // Several: the earliest unreleased by release date, one without a date after dated ones.
        jiraIssue("ENG-2", [version("10009", "Done", { released: true, releaseDate: "2026-01-01" }), version("10003", "Undated"),
          version("10004", "Later", { releaseDate: "2027-02-01" }), version("10005", "Sooner", { releaseDate: "2026-12-15" }),
          version("10007", "Null date", { releaseDate: null }),
          version("10006", "Archived", { archived: true, releaseDate: "2026-12-01" })]),
        // All released: the first in Jira's order.
        jiraIssue("ENG-3", [version("10010", "Old", { released: true }), version("10011", "Older", { released: true })]),
        jiraIssue("ENG-4", []), jiraIssue("ENG-5", [{ id: 5 }]), jiraIssue("ENG-6", undefined)] });
    }));
    expect(jira.issues.map(issue => [issue.key, issue.milestone])).toEqual([
      ["ENG-1", { id: "10001", name: "1.0" }], ["ENG-2", { id: "10005", name: "Sooner" }], ["ENG-3", { id: "10010", name: "Old" }],
      ["ENG-4", null], ["ENG-5", null], ["ENG-6", null]]);

    const linear = await run(primary, "open", { tracker: "linear" }, services(fresh(), directory, (_url, init) => {
      expect(graphqlBody(init).query).toContain("project { id name }");
      return Response.json({ data: { issues: { pageInfo: { hasNextPage: false }, nodes: [linearNode("LIN-1", { id: projectId, name: "Board" }),
        linearNode("LIN-2", null), linearNode("LIN-3", { id: 7 })] } } });
    }));
    expect(linear.issues.map(issue => [issue.key, issue.milestone])).toEqual([
      ["LIN-1", { id: projectId, name: "Board" }], ["LIN-2", null], ["LIN-3", null]]);
    for (const record of [github, jira, linear]) {
      expect(record).toMatchObject({ outcome: "found", milestones: [] });
      noSecrets(record);
    }
    expect(await snapshot(directory, all)).toBe(before);
  });
});

test("--milestone narrows GitHub open, assigned and sprint lists, and an unknown number is not-found", async () => {
  await withFixture(async ({ primary, directory }) => {
    for (const [query, value] of [["open", "3"], ["assigned", "3"], ["open", "none"], ["assigned", "none"]] as const) {
      const record = await run(primary, query, { tracker: "github", milestone: value }, services(fresh(), directory, url => {
        expect(url.pathname).toBe("/repos/acme/widgets/issues");
        expect(url.searchParams.get("milestone")).toBe(value);
        return Response.json([restIssue(9, value === "none" ? null : githubMilestone(3, "v1"))]);
      }));
      expect(record).toMatchObject({ outcome: "found", issues: [{ key: "9" }] });
    }

    // GitHub answers 422 for a milestone number the repository does not have.
    const unknown = await run(primary, "open", { tracker: "github", milestone: "99" }, services(fresh(), directory, () =>
      Response.json({ message: "Validation Failed" }, { status: 422 })));
    expect(unknown).toMatchObject({ outcome: "failed", reason: "not-found", issues: [] });
    expect(unknown.diagnostic).toContain("--milestone");
    expect(unknown.diagnostic).not.toContain("Validation Failed");

    // An empty milestone is found with no issues, not none.
    const empty = await run(primary, "open", { tracker: "github", milestone: "3" }, services(fresh(), directory, () => Response.json([])));
    expect(empty).toMatchObject({ outcome: "found", issues: [] });

    // A milestone sprint keeps its issues only when --milestone names that milestone.
    await writeFile(join(primary, ".timber.toml"), `[github]\nmilestone = "v1"\n`);
    const sprintAnswer: Answer = url => {
      if (url.pathname.endsWith("/milestones")) return Response.json([githubMilestone(3, "v1")]);
      expect(url.searchParams.get("milestone")).toBe("3");
      return Response.json([restIssue(9, githubMilestone(3, "v1"))]);
    };
    const same = await run(primary, "sprint", { tracker: "github", milestone: "3" }, services(fresh(), directory, sprintAnswer));
    expect(same).toMatchObject({ outcome: "found", sprint: { name: "v1", source: "github-milestone" }, issues: [{ key: "9" }] });
    for (const other of ["4", "none"]) {
      const seen = fresh();
      const record = await run(primary, "sprint", { tracker: "github", milestone: other, assigned: true }, services(seen, directory, sprintAnswer));
      expect(record).toMatchObject({ outcome: "found", sprint: { name: "v1" }, issues: [] });
      expect(seen.requests.map(request => new URL(request.url).pathname)).toEqual(["/repos/acme/widgets/milestones"]);
    }
  });
});

test("--milestone filters a GitHub project's iteration and Status lists by each item's milestone in the selected repository", async () => {
  await withFixture(async ({ primary, directory }) => {
    const item = (number: number, milestone: unknown, repo = "acme/widgets") => ({ fieldValueByName: { iterationId: "now" },
      status: { name: "Todo" }, content: { number, url: `https://github.com/${repo}/issues/${number}`, title: `Issue ${number}`, state: "OPEN",
        assignees: { totalCount: 1, nodes: [{ login: "octo" }] }, labels: { totalCount: 0, nodes: [] }, milestone } });
    const answer: Answer = (_url, init) => {
      const { query } = graphqlBody(init);
      if (query.includes("TimberProjectIterations")) {
        return Response.json({ data: { repositoryOwner: { projectV2: { fields: { nodes: [{ name: "Iteration", configuration: { iterations: [
          { id: "now", title: "Sprint 2", startDate: "2026-11-16", duration: 14 }] } }] } } } } });
      }
      expect(query).toContain("milestone { number title }");
      return Response.json({ data: { repositoryOwner: { projectV2: {
        field: { name: "Status", options: [{ name: "Todo" }] },
        items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [item(1, { number: 3, title: "v1" }), item(2, null),
          // The same number in another repository is another milestone; an unreadable one matches neither.
          item(3, { number: 3, title: "v1" }, "other/repo"), item(4, { number: "x" }), item(5, { number: 4, title: "v2" })] } } } } });
    };
    const keys = (record: AppIssuesRecord) => record.issues.map(issue => `${issue.url.split("/")[4]}#${issue.key}`);
    expect(keys(await run(primary, "sprint", { tracker: "github", milestone: "3" }, services(fresh(), directory, answer)))).toEqual(["widgets#1"]);
    expect(keys(await run(primary, "sprint", { tracker: "github", milestone: "3", assigned: true }, services(fresh(), directory, answer))))
      .toEqual(["widgets#1"]);
    expect(keys(await run(primary, "sprint", { tracker: "github", milestone: "none" }, services(fresh(), directory, answer)))).toEqual(["widgets#2"]);
    expect(keys(await run(primary, "open", { tracker: "github", status: "Todo", milestone: "4" }, services(fresh(), directory, answer))))
      .toEqual(["widgets#5"]);
    const all = await run(primary, "sprint", { tracker: "github" }, services(fresh(), directory, answer));
    expect(all.issues.map(issue => issue.milestone)).toEqual([{ id: "3", name: "v1" }, null, { id: "3", name: "v1" }, null, { id: "4", name: "v2" }]);
  });
});

test("--milestone adds a fixVersion clause to every Jira list, and an unknown version is not-found", async () => {
  await withFixture(async ({ primary, directory }) => {
    const jqls: string[] = [];
    const answer: Answer = url => {
      if (url.pathname === "/rest/agile/1.0/board/12/sprint") return Response.json({ values: [{ id: 301, name: "Sprint 9" }] });
      if (url.pathname === "/rest/agile/1.0/board/12/quickfilter") return Response.json({ isLast: true, values: [{ id: 1, name: "Mine", jql: "assignee = x" }] });
      jqls.push(url.searchParams.get("jql")!);
      return Response.json({ issues: [jiraIssue("ENG-1", [version("10042", "1.0")])], total: 1 });
    };
    for (const [query, options] of [["open", {}], ["assigned", {}], ["sprint", {}], ["sprint", { assigned: true }],
      ["open", { boardFilter: ["1"] }], ["sprint", { boardFilter: ["1"] }]] as const) {
      expect(await run(primary, query, { ...options, milestone: "10042" }, services(fresh(), directory, answer))).toMatchObject({ outcome: "found" });
    }
    expect(await run(primary, "open", { label: "bot", status: "Ready", milestone: "none" }, services(fresh(), directory, answer)))
      .toMatchObject({ outcome: "found" });
    expect(jqls).toEqual([
      'project = "ENG" AND fixVersion = 10042 AND statusCategory != Done ORDER BY created DESC',
      'project = "ENG" AND assignee = currentUser() AND fixVersion = 10042 AND statusCategory != Done ORDER BY updated DESC',
      "sprint in (301) AND fixVersion = 10042 ORDER BY Rank ASC",
      "sprint in (301) AND assignee = currentUser() AND fixVersion = 10042 ORDER BY Rank ASC",
      "(assignee = x) AND fixVersion = 10042 AND statusCategory != Done ORDER BY created DESC",
      "(assignee = x) AND sprint in (301) AND fixVersion = 10042 ORDER BY Rank ASC",
      'project = "ENG" AND labels = "bot" AND status = "Ready" AND fixVersion is EMPTY AND statusCategory != Done ORDER BY created DESC',
    ]);

    // A saved sprint query is wrapped and keeps its own ORDER BY last.
    await writeFile(join(primary, ".timber.toml"), `default_tracker = "jira"\n[jira]\nsite_url = "https://acme.atlassian.net"\nsprint_jql = "sprint in openSprints() order by rank"\n`);
    jqls.length = 0;
    const saved = await run(primary, "sprint", { milestone: "10042", assigned: true }, services(fresh(), directory, answer));
    expect(saved).toMatchObject({ outcome: "found", sprint: { name: null, source: "jira-jql" } });
    expect(jqls).toEqual(["(sprint in openSprints()) AND assignee = currentUser() AND fixVersion = 10042 order by rank"]);
    expect(narrowJql("", ["fixVersion is EMPTY"])).toBe("fixVersion is EMPTY");

    // Jira rejects a version ID it does not know; its text is matched, never shown.
    await writeFile(join(primary, ".timber.toml"), settings);
    const unknown = await run(primary, "open", { milestone: "99999" }, services(fresh(), directory, () => Response.json(
      { errorMessages: ["The value '99999' does not exist for the field 'fixVersion'."] }, { status: 400 })));
    expect(unknown).toMatchObject({ outcome: "failed", reason: "not-found" });
    expect(unknown.diagnostic).toContain("--milestone");
    expect(unknown.diagnostic).not.toContain("99999");
    const other = await run(primary, "open", { milestone: "99999" }, services(fresh(), directory, () => Response.json(
      { errorMessages: ["Something else."] }, { status: 400 })));
    expect(other).toMatchObject({ outcome: "failed", reason: "failed" });
  });
});

test("--milestone filters Linear lists and the active cycle by project, sent as a variable", async () => {
  await withFixture(async ({ primary, directory }) => {
    const filters: unknown[] = [];
    const answer: Answer = (_url, init) => {
      const { query, variables } = graphqlBody(init);
      filters.push(variables.filter);
      const issues = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [linearNode("LIN-1", { id: projectId, name: "Board" })] };
      if (query.includes("TimberLinearCycle")) {
        expect(query).not.toContain(projectId);
        return Response.json({ data: { teams: { nodes: [{ activeCycle: { name: "Now", number: 1, issues } }] } } });
      }
      return Response.json({ data: query.includes("assignedIssues") ? { viewer: { assignedIssues: issues } } : { issues } });
    };
    const open = { state: { type: { nin: ["completed", "canceled", "duplicate"] } }, team: { key: { eq: "LIN" } } };
    for (const [query, options] of [["open", {}], ["assigned", {}], ["sprint", {}], ["sprint", { assigned: true }]] as const) {
      expect(await run(primary, query, { tracker: "linear", ...options, milestone: projectId }, services(fresh(), directory, answer)))
        .toMatchObject({ outcome: "found", issues: [{ key: "LIN-1" }] });
    }
    await run(primary, "open", { tracker: "linear", milestone: "none" }, services(fresh(), directory, answer));
    await run(primary, "sprint", { tracker: "linear" }, services(fresh(), directory, answer));
    expect(filters).toEqual([
      { ...open, project: { id: { eq: projectId } } },
      { ...open, project: { id: { eq: projectId } } },
      { project: { id: { eq: projectId } } },
      { assignee: { isMe: { eq: true } }, project: { id: { eq: projectId } } },
      { ...open, project: { null: true } },
      undefined,
    ]);
  });
});

test("milestones lists each tracker's open milestones with due date and open count, in due date order", async () => {
  await withFixture(async ({ primary, directory, all }) => {
    const before = await snapshot(directory, all);
    const seen = fresh();
    const github = await run(primary, "milestones", { tracker: "github" }, services(seen, directory, url => {
      expect(url.pathname).toBe("/repos/acme/widgets/milestones");
      expect(url.searchParams.get("state")).toBe("open");
      if (!url.searchParams.has("page")) {
        return Response.json([{ ...githubMilestone(2, "b later"), due_on: "2026-12-20T08:00:00Z", open_issues: 4 },
          { ...githubMilestone(5, "undated"), due_on: null, open_issues: 0 }],
        { headers: { link: '<https://api.github.com/repos/acme/widgets/milestones?state=open&per_page=100&page=2>; rel="next"' } });
      }
      return Response.json([{ ...githubMilestone(1, "a sooner"), due_on: "2026-12-10T08:00:00Z", open_issues: 7 }]);
    }));
    expect(github).toMatchObject({ query: "milestones", tracker: "github", outcome: "found", sprint: null, issues: [], people: [], truncated: false,
      reason: null, diagnostic: null });
    expect(github.milestones).toEqual([
      { id: "1", name: "a sooner", dueOn: "2026-12-10", openIssues: 7 },
      { id: "2", name: "b later", dueOn: "2026-12-20", openIssues: 4 },
      { id: "5", name: "undated", dueOn: null, openIssues: 0 },
    ]);
    expect(seen.requests.map(request => request.init.method)).toEqual(["GET", "GET"]);

    const jira = await run(primary, "milestones", {}, services(fresh(), directory, url => {
      expect(url.pathname).toBe("/rest/api/3/project/ENG/version");
      expect(url.searchParams.get("status")).toBe("unreleased");
      expect(url.searchParams.get("expand")).toBe("issuesstatus");
      if (url.searchParams.get("startAt") === "0") {
        return Response.json({ isLast: false, maxResults: 50, startAt: 0, values: [
          version("10001", "1.0", { releaseDate: "2026-12-01", issuesStatusForFixVersion: { unmapped: 1, toDo: 2, inProgress: 3, done: 9 } }),
          version("10002", "Archived", { archived: true })] });
      }
      expect(url.searchParams.get("startAt")).toBe("2");
      return Response.json({ isLast: true, values: [version("10003", "Next", { releaseDate: null })] });
    }));
    expect(jira.milestones).toEqual([
      { id: "10001", name: "1.0", dueOn: "2026-12-01", openIssues: 6 },
      { id: "10003", name: "Next", dueOn: null, openIssues: null },
    ]);

    const linear = await run(primary, "milestones", { tracker: "linear" }, services(fresh(), directory, (_url, init) => {
      const { query, variables } = graphqlBody(init);
      if (query.includes("TimberLinearProjects")) {
        expect(variables).toMatchObject({ team: "LIN" });
        return Response.json({ data: { teams: { nodes: [{ projects: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
          { id: otherProjectId, name: "Later", targetDate: null }, { id: projectId, name: "Board", targetDate: "2026-12-31" }] } }] } } });
      }
      expect(query).toContain("TimberLinearProjectIssues");
      expect(variables.filter).toEqual({ team: { key: { eq: "LIN" } }, state: { type: { nin: ["completed", "canceled", "duplicate"] } },
        project: { null: false } });
      return Response.json({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
        { project: { id: projectId } }, { project: { id: projectId } }, { project: { id: "elsewhere" } }] } } });
    }));
    expect(linear.milestones).toEqual([
      { id: projectId, name: "Board", dueOn: "2026-12-31", openIssues: 2 },
      { id: otherProjectId, name: "Later", dueOn: null, openIssues: 0 },
    ]);
    for (const record of [github, jira, linear]) noSecrets(record);
    expect(await snapshot(directory, all)).toBe(before);
  });
});

test("milestones marks a cut-off list truncated, and Linear counts are null when the open issues do not fit", async () => {
  await withFixture(async ({ primary, directory }) => {
    let pages = 0;
    const github = await run(primary, "milestones", { tracker: "github" }, services(fresh(), directory, () => {
      pages++;
      return Response.json([{ ...githubMilestone(pages, `m${pages}`), due_on: null, open_issues: 1 }],
        { headers: { link: `<https://api.github.com/x?page=${pages + 1}>; rel="next"` } });
    }));
    expect(github).toMatchObject({ outcome: "found", truncated: true });
    expect(github.milestones).toHaveLength(pages);

    const linear = await run(primary, "milestones", { tracker: "linear" }, services(fresh(), directory, (_url, init) => {
      const { query, variables } = graphqlBody(init);
      if (query.includes("TimberLinearProjects")) {
        return Response.json({ data: { teams: { nodes: [{ projects: { pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ id: projectId, name: "Board", targetDate: null }] } }] } } });
      }
      return Response.json({ data: { issues: { pageInfo: { hasNextPage: true, endCursor: `c${String(variables.after)}` },
        nodes: [{ project: { id: projectId } }] } } });
    }));
    expect(linear).toMatchObject({ outcome: "found", truncated: false, milestones: [{ id: projectId, openIssues: null }] });
  });
});

test("milestones and --milestone fail with the usual reasons, and unreadable answers fail the milestones list", async () => {
  await withFixture(async ({ primary, directory }) => {
    for (const [tracker, answer, reason] of [
      ["github", () => new Response(null, { status: 401 }), "sign-in-needed"],
      ["github", () => new Response(null, { status: 404 }), "not-found"],
      ["github", () => Response.json([{ number: 1 }]), "failed"],
      ["jira", () => new Response(null, { status: 403 }), "forbidden"],
      ["jira", () => new Response(null, { status: 404 }), "not-found"],
      ["jira", () => Response.json({ values: [{ id: 1 }] }), "failed"],
      ["linear", () => Response.json({ data: { teams: { nodes: [] } } }), "not-found"],
      ["linear", () => Response.json({ data: { teams: { nodes: [{ projects: { nodes: [{ id: 1 }] } }] } } }), "failed"],
    ] as const) {
      const record = await run(primary, "milestones", { tracker }, services(fresh(), directory, answer));
      expect(record).toMatchObject({ query: "milestones", outcome: "failed", reason, milestones: [], issues: [] });
      noSecrets(record);
    }
  });
});

test("milestones needs [jira].project or [linear].team, and bad --milestone input is refused before any login", async () => {
  await withFixture(async ({ primary, directory }) => {
    await writeFile(join(primary, ".timber.toml"), `[jira]\nsite_url = "https://acme.atlassian.net"\nboard = 12\n[linear]\n`);
    for (const [options, diagnostic] of [[{ tracker: "jira" }, "[jira].project"], [{ tracker: "linear" }, "[linear].team"],
      [{}, "No tracker named"]] as const) {
      const seen = fresh();
      const record = await run(primary, "milestones", options, services(seen, directory, noFetch, refuse));
      expect(record).toMatchObject({ query: "milestones", outcome: "failed", reason: "not-configured", milestones: [] });
      expect(record.diagnostic).toContain(diagnostic);
      expect(seen).toEqual({ requests: [], logins: 0 });
    }
    await writeFile(join(primary, ".timber.toml"), settings);
    for (const [query, options, diagnostic] of [
      ["search", { tracker: "github", milestone: "1" }, "--milestone applies only to"],
      ["people", { tracker: "github", milestone: "1" }, "--milestone does not apply"],
      ["milestones", { tracker: "github", milestone: "1" }, "--milestone does not apply"],
      ["milestones", { tracker: "github", limit: "5" }, "--limit does not apply"],
      ["milestones", { tracker: "github", unblocked: true }, "--unblocked does not apply"],
      ["open", { tracker: "github", milestone: "v1" }, "GitHub milestone number"],
      ["open", { tracker: "github", milestone: "0" }, "GitHub milestone number"],
      ["open", { tracker: "jira", milestone: "10042 OR 1=1" }, "Jira version ID"],
      ["open", { tracker: "linear", milestone: "Board" }, "Linear project ID"],
      ["open", { tracker: "linear", milestone: projectId.toUpperCase() }, "Linear project ID"],
    ] as const) {
      const seen = fresh();
      const record = await run(primary, query, options, services(seen, directory, noFetch, refuse));
      expect(record).toMatchObject({ outcome: "failed", reason: "failed", milestones: [] });
      expect(record.diagnostic).toContain(diagnostic);
      expect(seen).toEqual({ requests: [], logins: 0 });
    }
  });
});

test("a GitHub project sprint with a milestone number reads the remote before any login, so a bad remote fails first", async () => {
  await withFixture(async ({ primary, directory }) => {
    await git(primary, "remote", "set-url", "origin", "https://example.invalid/acme/widgets.git");
    const seen = fresh();
    const record = await run(primary, "sprint", { tracker: "github", milestone: "3" }, services(seen, directory, noFetch, refuse));
    expect(record).toMatchObject({ outcome: "failed", reason: "failed" });
    expect(record.diagnostic).toContain("github.com");
    expect(seen).toEqual({ requests: [], logins: 0 });
  });
});

test("milestones sort by due date, then name without case, then ID", () => {
  const one = (id: string, name: string, dueOn: string | null) => ({ id, name, dueOn, openIssues: null });
  expect(milestoneOrder([one("4", "z", null), one("3", "b", "2026-01-02"), one("2", "B", "2026-01-02"), one("1", "a", "2026-01-03"),
    one("5", "A", null)]).map(milestone => milestone.id)).toEqual(["2", "3", "1", "5", "4"]);
});
