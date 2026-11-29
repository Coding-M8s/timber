import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "./git";
import type { AppIssuesServices } from "../../src/app-issues/read";
import { loadRepositoryConfig } from "../../src/config";
import { readIssueLink } from "../../src/git/issue-link";
import { discoverRepository } from "../../src/git/repository";
import { listWorktreeInventory } from "../../src/git/worktrees";

export const githubToken = "ghp_SECRET_GITHUB_7c2f";
export const jiraToken = "SECRET_JIRA_TOKEN_93de";
export const jiraEmail = "secret.person@example.invalid";
export const secrets = [githubToken, jiraToken, jiraEmail, Buffer.from(`${jiraEmail}:${jiraToken}`).toString("base64")];

export interface Sent { method: string; url: URL; body: unknown }

/**
 * One GitHub issue in the double; `labels` and `assignees` change as the double is written to.
 * `blockedBy` names the issues blocking it, which may be closed; null makes its link read unanswered.
 */
export interface GithubIssue { number: number; title?: string; labels: string[]; assignees: string[]; state?: "open" | "closed";
  blockedBy?: number[] | null }

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * A stateful GitHub double for acme/widgets: lists open issues newest first,
 * filtered by label without case as GitHub does, reads and writes labels and
 * comments, and answers `/user` with `me`. The linked pull request read
 * answers no pull requests and each issue's `blockedBy`. `refuse` makes one write path answer 403.
 */
export function githubDouble(issues: GithubIssue[], options: { refuse?: (request: Sent) => boolean } = {}) {
  const sent: Sent[] = [];
  const rest = (issue: GithubIssue) => ({ number: issue.number, node_id: `I_${issue.number}`, state: issue.state ?? "open",
    title: issue.title ?? `Fix thing ${issue.number}`, html_url: `https://github.com/acme/widgets/issues/${issue.number}`,
    assignee: issue.assignees[0] === undefined ? null : { login: issue.assignees[0] },
    assignees: issue.assignees.map(login => ({ login })), labels: issue.labels.map(name => ({ name })) });
  const fetch = async (url: string, init: RequestInit) => {
    const request: Sent = { method: init.method ?? "GET", url: new URL(url), body: init.body === undefined ? undefined : JSON.parse(String(init.body)) };
    sent.push(request);
    if (options.refuse?.(request)) return json({ message: "no" }, 403);
    const path = request.url.pathname;
    if (path === "/user") return json({ login: "me" });
    if (path === "/graphql") {
      const query = (request.body as { query: string }).query;
      if (!query.startsWith("query TimberIssuePullRequests(")) throw new Error("unexpected GraphQL query");
      const answers = Object.fromEntries([...query.matchAll(/i([0-9]+): issue\(number: \1\)/gu)].map(([, number]) => {
        const found = issues.find(value => value.number === Number(number));
        if (found?.blockedBy === null) return [`i${number}`, null];
        const nodes = (found?.blockedBy ?? []).map(blocker => issues.find(value => value.number === blocker) ?? { number: blocker, state: "open" })
          .map(blocker => ({ number: blocker.number, title: `Fix thing ${blocker.number}`, url: `https://github.com/acme/widgets/issues/${blocker.number}`,
            state: (blocker.state ?? "open").toUpperCase() }));
        return [`i${number}`, { closedByPullRequestsReferences: { totalCount: 0, nodes: [] }, blockedBy: { totalCount: nodes.length, nodes } }];
      }));
      return json({ data: { r0: answers } });
    }
    if (path === "/repos/acme/widgets/issues" && request.method === "GET") {
      const label = request.url.searchParams.get("labels")?.toLowerCase();
      return json(issues.filter(issue => (issue.state ?? "open") === "open")
        .filter(issue => label === undefined || issue.labels.some(name => name.toLowerCase() === label))
        .sort((a, b) => b.number - a.number).map(rest));
    }
    const match = /^\/repos\/acme\/widgets\/issues\/([0-9]+)(\/labels(?:\/(.+))?|\/comments)?$/u.exec(path);
    const issue = match === null ? undefined : issues.find(value => value.number === Number(match[1]));
    if (issue === undefined) throw new Error(`unexpected request ${request.method} ${url}`);
    if (match![2] === undefined && request.method === "GET") return json(rest(issue));
    if (match![2] === "/labels" && request.method === "POST") {
      issue.labels.push(...(request.body as { labels: string[] }).labels);
      return json(issue.labels.map(name => ({ name })));
    }
    if (match![3] !== undefined && request.method === "DELETE") {
      const name = decodeURIComponent(match![3]);
      issue.labels = issue.labels.filter(label => label !== name);
      return json(issue.labels.map(name => ({ name })));
    }
    if (match![2] === "/comments" && request.method === "POST") return json({ id: 1 }, 201);
    throw new Error(`unexpected request ${request.method} ${url}`);
  };
  return { sent, fetch, writes: () => sent.filter(request => request.method !== "GET") };
}

/** Real Git reads; trackers answer through `fetch`. */
export function issueServices(home: string, fetch: (url: string, init: RequestInit) => Promise<Response>,
  timeoutMs = 5_000): AppIssuesServices {
  const env = { XDG_CONFIG_HOME: join(home, "config"), JIRA_EMAIL: jiraEmail, JIRA_API_TOKEN: jiraToken };
  return {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository, env),
    listWorktreeInventory: repository => listWorktreeInventory(repository),
    readIssueLink: (repository, tree) => readIssueLink(repository, tree),
    githubRepository: async () => ({ owner: "acme", name: "widgets" }),
    timeoutMs,
    now: () => new Date(2026, 10, 20, 12),
    trackers: { env, fetch, githubToken: async () => githubToken, linearToken: async () => "lin_unused", jiraCredentials: async () => null },
  };
}

/** Write `.timber/bots/<name>.md` in the primary checkout. */
export async function writeBot(primary: string, name: string, text: string): Promise<void> {
  await mkdir(join(primary, ".timber", "bots"), { recursive: true });
  await writeFile(join(primary, ".timber", "bots", `${name}.md`), text);
}

/** A local bare origin on `trunk`, so the default base resolves and the remote can be checked offline. */
export async function addOrigin(primary: string, directory: string): Promise<string> {
  const bare = join(directory, "origin.git");
  await git(directory, "clone", "-q", "--bare", primary, bare);
  await git(primary, "remote", "add", "origin", bare);
  await git(primary, "fetch", "-q", "origin");
  await git(primary, "remote", "set-head", "origin", "trunk");
  await mkdir(join(directory, "config"), { recursive: true });
  return bare;
}
