import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git, withRepository } from "./helpers/git";
import { githubDouble, issueServices, secrets, writeBot, type GithubIssue, type Sent } from "./helpers/bot-trackers";
import { defaultAppBotServices, runAppBot } from "../src/commands/app-bot";
import type { BotCheckRecord } from "../src/bots/check";
import type { AppIssuesServices } from "../src/app-issues/read";
import { writeIssueLink } from "../src/git/issue-link";
import { discoverRepository } from "../src/git/repository";
import { listWorktrees } from "../src/git/worktrees";
import type { CommandContext } from "../src/services";

const GITHUB = `default_tracker = "github"
[jira]
site_url = "https://acme.atlassian.net"
project = "ENG"
`;
const FIXER = "---\nlevel: start\ntrigger:\n  label: bot:bug\nclaim: { label: bot:taken }\n---\nFix it.\n";

async function check(primary: string, name: string, skip: string[], services: AppIssuesServices) {
  let out = "";
  const context = { cwd: primary, io: { stdout: (text: string) => { out += text; }, stderr: () => {} } } as unknown as CommandContext;
  const code = await runAppBot("check", [name], context, undefined, undefined, { options: { skip }, check: () => services });
  expect(out.endsWith("\n")).toBe(true);
  const record = JSON.parse(out) as BotCheckRecord;
  for (const secret of secrets) expect(out).not.toContain(secret);
  expect(code).toBe(record.outcome === "failed" ? 1 : 0);
  return record;
}

async function withGithub(issues: GithubIssue[], bot: string, run: (fixture: { primary: string; directory: string;
  double: ReturnType<typeof githubDouble> }) => Promise<void>) {
  await withRepository(async (primary, directory) => {
    await mkdir(join(directory, "config"));
    await writeFile(join(primary, ".timber.toml"), GITHUB);
    await writeBot(primary, "fixer", bot);
    await run({ primary, directory, double: githubDouble(issues) });
  });
}

test("check lists only open, unclaimed issues with the trigger label, newest first, and changes nothing", async () => {
  const issues: GithubIssue[] = [
    { number: 10, labels: ["bot:bug"], assignees: [] },
    { number: 11, labels: ["Bot:Bug", "bot:taken"], assignees: [] },
    { number: 12, labels: ["bot:bug"], assignees: ["someone"] },
    { number: 13, labels: ["bot:bug"], assignees: ["me"] },
    { number: 14, labels: ["other"], assignees: [] },
    { number: 15, labels: ["bot:bug"], assignees: [], state: "closed" },
    { number: 16, labels: ["bot:bug"], assignees: [] },
    { number: 17, labels: ["bot:bug"], assignees: [] },
  ];
  await withGithub(issues, FIXER, async ({ primary, directory, double }) => {
    // Issue 17 already has a worktree here, so a second take would collide with it.
    const tree = join(directory, "tree 17");
    await git(primary, "worktree", "add", "-q", "-b", "GH-17-fix", tree);
    const repository = await discoverRepository(primary);
    await writeIssueLink(repository, (await listWorktrees(repository)).find(value => value.path === tree)!,
      { tracker: "github", key: "17", url: "https://github.com/acme/widgets/issues/17" });
    const refs = await git(primary, "for-each-ref");

    const record = await check(primary, "fixer", ["#16"], issueServices(directory, double.fetch));
    expect(record).toMatchObject({ schemaVersion: 1, bot: "fixer", outcome: "found", matches: [], truncated: false, reason: null, diagnostic: null });
    expect(record.digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(record.workflowDigest).toMatch(/^[0-9a-f]{64}$/u);
    // Assigned to me is not someone else, so a label claim may still take it.
    expect(record.candidates).toEqual([
      { key: "13", title: "Fix thing 13", url: "https://github.com/acme/widgets/issues/13" },
      { key: "10", title: "Fix thing 10", url: "https://github.com/acme/widgets/issues/10" },
    ]);
    expect(record.skipped).toEqual([
      { key: "17", reason: "claimed" }, { key: "16", reason: "skip-list" }, { key: "12", reason: "claimed" }, { key: "11", reason: "claimed" },
    ]);
    const listed = double.sent.find(request => request.url.pathname === "/repos/acme/widgets/issues")!;
    expect(listed.url.searchParams.get("labels")).toBe("bot:bug");
    expect(listed.url.searchParams.get("per_page")).toBe("100");
    expect(double.writes().filter(request => request.url.pathname !== "/graphql")).toEqual([]);
    expect(await git(primary, "for-each-ref")).toBe(refs);
  });
});

test("an assignee claim counts every assignee, me too, so a taken issue is never offered again", async () => {
  const bot = "---\nlevel: start\ntrigger:\n  label: bot:bug\n---\nFix it.\n";
  await withGithub([
    { number: 1, labels: ["bot:bug"], assignees: [] }, { number: 2, labels: ["bot:bug"], assignees: ["me"] },
    { number: 3, labels: ["bot:bug"], assignees: ["someone"] },
  ], bot, async ({ primary, directory, double }) => {
    const record = await check(primary, "fixer", [], issueServices(directory, double.fetch));
    expect(record.candidates.map(issue => issue.key)).toEqual(["1"]);
    expect(record.skipped).toEqual([{ key: "3", reason: "claimed" }, { key: "2", reason: "claimed" }]);
  });
});

test("blocked issues are skipped as blocked, by an open blocker, the blocked label, or links that cannot be read", async () => {
  await withGithub([
    { number: 1, labels: ["bot:bug"], assignees: [], state: "closed" },
    { number: 2, labels: ["bot:bug"], assignees: [] },
    { number: 3, labels: ["bot:bug"], assignees: [], blockedBy: [2] },
    { number: 4, labels: ["bot:bug"], assignees: [], blockedBy: [1] },
    { number: 5, labels: ["bot:bug", "Blocked"], assignees: [] },
    { number: 6, labels: ["bot:bug"], assignees: [], blockedBy: null },
    { number: 7, labels: ["bot:bug", "bot:taken"], assignees: [], blockedBy: [2] },
  ], FIXER, async ({ primary, directory, double }) => {
    const record = await check(primary, "fixer", [], issueServices(directory, double.fetch));
    // A closed blocker no longer counts; a blocked issue is blocked before it is claimed.
    expect(record.candidates.map(issue => issue.key)).toEqual(["4", "2"]);
    expect(record.skipped).toEqual([{ key: "7", reason: "blocked" }, { key: "6", reason: "blocked" }, { key: "5", reason: "blocked" },
      { key: "3", reason: "blocked" }]);
    // A notify bot does not report blocked issues as matches either.
    await writeBot(primary, "watcher", "---\nlevel: notify\ntrigger:\n  label: bot:bug\n---\n");
    const watcher = await check(primary, "watcher", [], issueServices(directory, double.fetch));
    expect(watcher.matches.map(issue => issue.key)).toEqual(["4", "2"]);
    expect(watcher.skipped.map(issue => issue.reason)).toEqual(["blocked", "blocked", "blocked", "blocked"]);
  });
});

test("nothing claimable is none; bad input and bots fail before any request", async () => {
  await withGithub([{ number: 1, labels: ["bot:bug", "bot:taken"], assignees: [] }], FIXER, async ({ primary, directory, double }) => {
    expect(await check(primary, "fixer", [], issueServices(directory, double.fetch)))
      .toMatchObject({ outcome: "none", candidates: [], skipped: [{ key: "1", reason: "claimed" }] });
    const before = double.sent.length;
    await writeBot(primary, "broken", "---\nlevel: start\n---\n");
    await writeBot(primary, "asker", "---\nslack:\n  mode: answer\n  callers: [U012ABCDE]\n---\nAnswer questions.\n");
    await writeBot(primary, "watcher-bot", "---\nslack:\n  mode: watch\nwatch:\n  timezone: UTC\n  files: [check.ts]\n  jobs:\n    hourly: { cron: \"0 * * * *\", run: [date], post: [owner] }\n---\n");
    for (const [name, skip, text] of [
      ["asker", [], "asker is an answer bot; it answers in Slack and has no trigger."],
      ["watcher-bot", [], "watcher-bot is a watch bot; it runs on a schedule and takes no issue."],
      ["missing", [], "No bot file .timber/bots/missing.md."],
      ["broken", [], "The bot file is invalid: trigger is required"],
      ["../x", [], "A bot name uses only"],
      ["fixer", ["ENG-1"], "A GitHub issue is its number"],
      ["fixer", Array.from({ length: 101 }, (_, index) => String(index + 1)), "At most 100 --skip keys"],
    ] as const) {
      const record = await check(primary, name, [...skip], issueServices(directory, double.fetch));
      expect(record).toMatchObject({ outcome: "failed", candidates: [], matches: [], skipped: [], reason: "failed" });
      expect(record.diagnostic).toContain(text);
    }
    // A person field is Jira's only.
    await writeBot(primary, "watcher", "---\nlevel: notify\ntrigger:\n  label: x\n  field: { Reviewer: me }\n---\n");
    expect((await check(primary, "watcher", [], issueServices(directory, double.fetch))).diagnostic).toContain("only Jira has");
    expect(double.sent.length).toBe(before);
  });
});

test("a tracker failure fails the check with the list's reason", async () => {
  await withGithub([], FIXER, async ({ primary, directory }) => {
    const record = await check(primary, "fixer", [], issueServices(directory, async () => new Response(null, { status: 401 })));
    expect(record).toMatchObject({ outcome: "failed", reason: "sign-in-needed", candidates: [] });
    expect(record.digest).toMatch(/^[0-9a-f]{64}$/u);
  });
});

/** A Jira double: one person field list, the account me-1, and the issues of one search, recording every request. */
function jiraDouble(issues: object[]) {
  const sent: Sent[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const request: Sent = { method: init.method ?? "GET", url: new URL(url), body: init.body };
    sent.push(request);
    const path = request.url.pathname;
    if (path === "/rest/api/3/field") {
      return Response.json([
        { id: "customfield_100", name: "Initial Reviewer", schema: { type: "array", items: "user" } },
        { id: "customfield_200", name: "Bot Owner", schema: { type: "user" } },
      ]);
    }
    if (path === "/rest/api/3/myself") return Response.json({ accountId: "me-1", displayName: "Me" });
    if (path === "/rest/api/3/search/jql") {
      if (request.url.searchParams.get("jql")!.includes("development")) return Response.json({ issues: [] });
      return Response.json({ issues });
    }
    throw new Error(`unexpected request ${request.method} ${url}`);
  };
  return { sent, fetch };
}

const jiraIssue = (key: string, fields: Record<string, unknown> = {}) => ({ key, fields: { summary: `Title ${key}`,
  status: { name: "In Review", statusCategory: { key: "indeterminate" } }, assignee: null, labels: [], issuelinks: [], project: { id: "1000", key: "ENG" }, ...fields } });

test("a notify bot returns the issues in its status whose person field holds me, and a field claim skips a set field", async () => {
  await withRepository(async (primary, directory) => {
    await mkdir(join(directory, "config"));
    await writeFile(join(primary, ".timber.toml"), GITHUB.replace("github", "jira"));
    await writeBot(primary, "watcher", "---\nlevel: notify\ntrigger:\n  column: In Review\n  field: { Initial Reviewer: me }\n---\n");
    await writeBot(primary, "reviewer", "---\nlevel: start\ntrigger:\n  column: In Review\nclaim: { field: Bot Owner }\n---\nReview it.\n");
    const me = [{ accountId: "me-1", displayName: "Me" }];
    const double = jiraDouble([
      jiraIssue("ENG-4", { customfield_100: me, customfield_200: null }),
      jiraIssue("ENG-3", { customfield_100: [{ accountId: "u-2", displayName: "Bo" }], customfield_200: { accountId: "u-2", displayName: "Bo" } }),
      jiraIssue("ENG-2", { customfield_100: null, customfield_200: null }),
      jiraIssue("ENG-1", { customfield_100: me, customfield_200: null, assignee: { displayName: "Ada", accountId: "u-9" } }),
    ]);
    const watcher = await check(primary, "watcher", [], issueServices(directory, double.fetch));
    expect(watcher).toMatchObject({ outcome: "found", candidates: [], skipped: [] });
    expect(watcher.matches).toEqual([
      { key: "ENG-4", title: "Title ENG-4", url: "https://acme.atlassian.net/browse/ENG-4" },
      { key: "ENG-1", title: "Title ENG-1", url: "https://acme.atlassian.net/browse/ENG-1" },
    ]);
    const search = double.sent.find(request => request.url.pathname === "/rest/api/3/search/jql")!;
    expect(search.url.searchParams.get("jql")).toContain('status = "In Review"');
    expect(double.sent.every(request => request.method === "GET")).toBe(true);

    const reviewer = await check(primary, "reviewer", ["eng-2"], issueServices(directory, double.fetch));
    expect(reviewer.matches).toEqual([]);
    expect(reviewer.candidates.map(issue => issue.key)).toEqual(["ENG-4"]);
    expect(reviewer.skipped).toEqual([{ key: "ENG-3", reason: "claimed" }, { key: "ENG-2", reason: "skip-list" }, { key: "ENG-1", reason: "claimed" }]);
  });
});

test("list gives every valid bot the workflow digest check and take compare, and it follows .timber.toml", async () => {
  await withRepository(async (primary, directory) => {
    await mkdir(join(directory, "config"));
    const env = { XDG_CONFIG_HOME: join(directory, "config") };
    const settings = `${GITHUB}[workflows.review]\npost_create = ["echo one"]\n`;
    await writeFile(join(primary, ".timber.toml"), settings);
    await writeBot(primary, "fixer", FIXER);
    await writeBot(primary, "reviewer", FIXER.replace("claim:", "workflow: review\nclaim:"));
    await writeBot(primary, "lost", FIXER.replace("claim:", "workflow: gone\nclaim:"));
    await writeBot(primary, "broken", "---\nlevel: start\n---\n");
    const list = async () => {
      let out = "";
      const context = { cwd: primary, io: { stdout: (text: string) => { out += text; }, stderr: () => {} } } as unknown as CommandContext;
      await runAppBot("list", [], context, defaultAppBotServices(env));
      return Object.fromEntries((JSON.parse(out).bots as { name: string; workflowDigest: string }[]).map(bot => [bot.name, bot.workflowDigest]));
    };
    const first = await list();
    expect(first.fixer).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.reviewer).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.reviewer).not.toBe(first.fixer);
    expect([first.lost, first.broken]).toEqual(["", ""]);
    expect((await check(primary, "lost", [], issueServices(directory, githubDouble([]).fetch))).diagnostic).toContain("does not define");
    // A changed hook changes the digest of every bot, since ordinary hooks run for all of them.
    await writeFile(join(primary, ".timber.toml"), settings.replace("echo one", "echo two"));
    const second = await list();
    expect(second.reviewer).not.toBe(first.reviewer);
    expect(second.fixer).toBe(first.fixer);
    await writeFile(join(primary, ".timber.toml"), `${settings}[hooks]\npost_create = ["make"]\n`);
    expect((await list()).fixer).not.toBe(first.fixer);
    expect((await check(primary, "fixer", [], issueServices(directory, githubDouble([]).fetch))).workflowDigest).toBe((await list()).fixer!);
  });
});

test("options for another action are refused", async () => {
  const context = { cwd: "/", io: { stdout: () => {}, stderr: () => {} } } as unknown as CommandContext;
  await expect(runAppBot("check", ["fixer"], context, undefined, undefined, { options: { digest: "a" } })).rejects.toThrow("does not take --digest");
  await expect(runAppBot("list", [], context, undefined, undefined, { options: { skip: ["1"] } })).rejects.toThrow("does not take --skip");
  await expect(runAppBot("check", [], context)).rejects.toThrow("Use __app-bot check <name>");
});
