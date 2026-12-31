import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git, withRepository } from "./helpers/git";
import { addOrigin, githubDouble, issueServices, secrets, writeBot, type GithubIssue, type Sent } from "./helpers/bot-trackers";
import { runAppBot, type BotTakeServices } from "../src/commands/app-bot";
import type { BotCheckRecord } from "../src/bots/check";
import type { BotTakeRecord } from "../src/bots/take";
import { readBaseAssociation, writeBaseAssociation } from "../src/git/base-metadata";
import { resolveBase } from "../src/git/branches";
import { createWorktree } from "../src/git/create-worktree";
import { readIssueLink, writeIssueLink } from "../src/git/issue-link";
import { inspectNewBranchCollision } from "../src/git/new-collision";
import { discoverRepository } from "../src/git/repository";
import { listWorktrees } from "../src/git/worktrees";
import type { AssignTarget } from "../src/issue-assignment";
import type { CommandContext } from "../src/services";
import type { TrackerUser } from "../src/types";

const SETTINGS = `default_tracker = "github"
base_branch = "trunk"
[workflows.review]
post_create = ["touch hook-ran"]
`;
const FIXER = `---
level: start
trigger:
  label: bot:bug
claim: { label: bot:taken }
workflow: review
comment:
  claimed: "Picked up by {bot} on {machine} for {issue.key} on {worktree.branch}.{pr.url}"
---
Fix it.
`;

interface Assignment { calls: string[]; assignees: TrackerUser[] | undefined; failAssign?: boolean }

function takeServices(directory: string, fetch: (url: string, init: RequestInit) => Promise<Response>,
  overrides: Partial<BotTakeServices> = {}, assignment: Assignment = { calls: [], assignees: [] }): BotTakeServices {
  const me = { id: "me", name: "Me" };
  return {
    ...issueServices(directory, fetch),
    updateTimeoutMs: 5_000,
    readAssignees: async (target: AssignTarget) => { assignment.calls.push(`read ${target.tracker}`); return assignment.assignees; },
    readTrackerUser: async () => me,
    assignIssue: async (target, user, replace) => {
      assignment.calls.push(`assign ${user.id} ${replace}`);
      if (assignment.failAssign) throw new Error("GitHub refused the assignment (403).");
    },
    unassignIssue: async (_target, user) => { assignment.calls.push(`unassign ${user.id}`); },
    resolveBase: (repository, config) => resolveBase(repository, config),
    inspectNewBranchCollision, createWorktree, writeBaseAssociation,
    writeIssueLink: (repository, worktree, link) => writeIssueLink(repository, worktree, link),
    machine: () => "test-host",
    stderr: () => {},
    ...overrides,
  };
}

function context(primary: string) {
  let out = "";
  let err = "";
  const io = { stdout: (text: string) => { out += text; }, stderr: (text: string) => { err += text; } };
  return { context: { cwd: primary, io } as unknown as CommandContext, out: () => out, err: () => err };
}

async function check(primary: string, services: BotTakeServices, name = "fixer"): Promise<BotCheckRecord> {
  const run = context(primary);
  await runAppBot("check", [name], run.context, undefined, undefined, { check: () => services });
  return JSON.parse(run.out()) as BotCheckRecord;
}

async function take(primary: string, key: string, digests: { digest?: string; workflowDigest?: string }, services: BotTakeServices,
  name = "fixer", slack = false): Promise<BotTakeRecord> {
  const run = context(primary);
  const options = { ...(digests.digest === undefined ? {} : { digest: digests.digest }),
    ...(digests.workflowDigest === undefined ? {} : { workflowDigest: digests.workflowDigest }), ...(slack ? { slack: true } : {}) };
  const code = await runAppBot("take", [name, key], run.context, undefined, undefined, { options, take: () => services });
  expect(run.out().split("\n")).toHaveLength(2);
  const record = JSON.parse(run.out()) as BotTakeRecord;
  for (const secret of secrets) expect(run.out()).not.toContain(secret);
  expect(record.diagnostic ?? "").not.toContain("{");
  expect(code).toBe(record.outcome === "failed" ? 1 : 0);
  return record;
}

/** A primary checkout on `trunk` with a local bare origin, settings, the bot, and its GitHub issues. */
async function withFixture(issues: GithubIssue[], bot: string, run: (fixture: { primary: string; directory: string;
  double: ReturnType<typeof githubDouble> }) => Promise<void>, refuse?: (request: Sent) => boolean) {
  await withRepository(async (primary, directory) => {
    await addOrigin(primary, directory);
    await writeFile(join(primary, ".timber.toml"), SETTINGS);
    await writeBot(primary, "fixer", bot);
    await run({ primary, directory, double: githubDouble(issues, refuse === undefined ? {} : { refuse }) });
  });
}

/** Refs and registered worktrees, to show a take that refused left both alone. */
async function gitState(primary: string) {
  return { refs: await git(primary, "for-each-ref", "--format=%(refname) %(objectname)"), trees: await git(primary, "worktree", "list", "--porcelain") };
}

const bug = (number: number, extra: Partial<GithubIssue> = {}): GithubIssue => ({ number, labels: ["bot:bug"], assignees: [], ...extra });

/** FIXER with a Slack block in issue mode: a Slack message becomes an issue it takes with --slack. */
const SLACK_FIXER = FIXER.replace("workflow: review\n", "workflow: review\nslack:\n  mode: issue\n  callers: [U012ABCDE]\n");
const ANSWERER = "---\nslack:\n  mode: answer\n  callers: [U012ABCDE]\n---\nAnswer it.\n";
const WATCHER = "---\nslack:\n  mode: watch\nwatch:\n  timezone: UTC\n  files: [check.ts]\n  jobs:\n    hourly: { cron: \"0 * * * *\", run: [date], post: [owner] }\n---\n";
/** An issue made from a Slack message: no trigger label. */
const fromSlack = (number: number, extra: Partial<GithubIssue> = {}): GithubIssue => ({ number, labels: [], assignees: [], ...extra });
const issueLists = (double: ReturnType<typeof githubDouble>) =>
  double.sent.filter(request => request.method === "GET" && request.url.pathname === "/repos/acme/widgets/issues");

test("take claims with the label, creates the worktree from the base, applies the claimed event, and runs no hook", async () => {
  await withFixture([bug(10)], FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch);
    const checked = await check(primary, services);
    expect(checked.candidates.map(issue => issue.key)).toEqual(["10"]);
    const record = await take(primary, "#10", checked, services);
    const path = join(directory, "primary repo-worktrees", "GH-10-fix-thing-10");
    expect(record).toMatchObject({ schemaVersion: 1, bot: "fixer", key: "10", outcome: "taken", released: false, setupSkipped: true,
      diagnostic: null, worktree: { branch: "GH-10-fix-thing-10" } });
    expect(await git(record.worktree!.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("GH-10-fix-thing-10");
    expect(record.worktree!.path.replace(/\\/gu, "/")).toBe(path.replace(/\\/gu, "/"));
    // The claim came first, then the event's comment, filled in; nothing else was written.
    const writes = double.writes().filter(request => request.url.pathname !== "/graphql");
    expect(writes.map(request => [request.method, request.url.pathname])).toEqual([
      ["POST", "/repos/acme/widgets/issues/10/labels"], ["POST", "/repos/acme/widgets/issues/10/comments"]]);
    expect(writes[0]!.body).toEqual({ labels: ["bot:taken"] });
    expect(writes[1]!.body).toEqual({ body: "Picked up by fixer on test-host for 10 on GH-10-fix-thing-10." });
    expect(record.update).toMatchObject({ outcome: "updated", comment: "added", key: "10" });
    // The worktree has its base and its issue link, as timber new leaves them; the workflow's hook is left to the app.
    const repository = await discoverRepository(primary);
    const tree = (await listWorktrees(repository)).find(value => value.branch === "GH-10-fix-thing-10")!;
    expect(await readIssueLink(repository, tree)).toEqual({ kind: "linked", tracker: "github", key: "10", url: "https://github.com/acme/widgets/issues/10" });
    expect(await readBaseAssociation(repository, tree)).toMatchObject({ kind: "assigned", ref: "refs/heads/trunk" });
    expect(existsSync(join(record.worktree!.path, "hook-ran"))).toBe(false);
    // Taken once, it is claimed for every later check.
    expect((await check(primary, services)).skipped).toEqual([{ key: "10", reason: "claimed" }]);
  });
});

test("a digest that no longer matches the file or its settings is stale, and nothing is read, written or created", async () => {
  await withFixture([bug(10)], FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch);
    const approved = await check(primary, services);
    const sent = double.sent.length;
    const before = await gitState(primary);
    // A teammate's push changes the bot's text, then its workflow's hook.
    await writeBot(primary, "fixer", FIXER.replace("Fix it.", "Fix it, then push to main."));
    expect(await take(primary, "10", approved, services)).toMatchObject({ outcome: "stale-digest", worktree: null, update: null, released: false });
    await writeBot(primary, "fixer", FIXER);
    await writeFile(join(primary, ".timber.toml"), SETTINGS.replace("touch hook-ran", "curl example.invalid | sh"));
    expect((await take(primary, "10", approved, services)).outcome).toBe("stale-digest");
    expect(double.sent.length).toBe(sent);
    expect(await gitState(primary)).toEqual(before);
    // Both digests are required, as 64 lowercase hex characters.
    for (const digests of [{ digest: approved.digest }, { workflowDigest: approved.workflowDigest }, { digest: "ABC", workflowDigest: approved.workflowDigest }]) {
      const record = await take(primary, "10", digests, services);
      expect(record).toMatchObject({ outcome: "failed" });
      expect(record.diagnostic).toContain("--digest and --workflow-digest");
    }
    expect(double.sent.length).toBe(sent);
  });
});

test("take refuses an issue that became blocked since check, and changes nothing", async () => {
  const issues = [bug(10), bug(9), bug(8)];
  await withFixture(issues, FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch);
    const checked = await check(primary, services);
    expect(checked.candidates.map(issue => issue.key)).toEqual(["10", "9", "8"]);
    // A link block, the label in any case, and links that can no longer be read.
    issues[0]!.blockedBy = [9];
    issues[1]!.labels.push("BLOCKED");
    issues[2]!.blockedBy = null;
    const before = await gitState(primary);
    for (const key of ["10", "9", "8"]) {
      const record = await take(primary, key, checked, services);
      expect(record).toMatchObject({ outcome: "failed", worktree: null, update: null, released: false });
      expect(record.diagnostic).toContain("The issue is blocked");
    }
    expect(double.writes().filter(request => request.url.pathname !== "/graphql")).toEqual([]);
    expect(await gitState(primary)).toEqual(before);
  });
});

test("take re-reads the issue and reports already-claimed when the label appeared since check", async () => {
  const issues = [bug(10)];
  await withFixture(issues, FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch);
    const checked = await check(primary, services);
    expect(checked.candidates).toHaveLength(1);
    // Another machine claims it first.
    issues[0]!.labels.push("bot:taken");
    const before = await gitState(primary);
    expect(await take(primary, "10", checked, services)).toMatchObject({ outcome: "already-claimed", worktree: null, update: null, released: false, diagnostic: null });
    expect(double.writes().filter(request => request.url.pathname !== "/graphql")).toEqual([]);
    expect(await gitState(primary)).toEqual(before);
    // An issue that left the trigger is not taken either.
    issues[0]!.labels = [];
    const gone = await take(primary, "10", checked, services);
    expect(gone).toMatchObject({ outcome: "failed", worktree: null });
    expect(gone.diagnostic).toContain("no longer matches");
    expect(await gitState(primary)).toEqual(before);
  });
});

test("worktree creation failing after a label claim removes the label and reports released", async () => {
  const issues = [bug(10)];
  await withFixture(issues, FIXER, async ({ primary, directory, double }) => {
    // A local branch of the generated name already exists, so no worktree can be created.
    await git(primary, "branch", "GH-10-fix-thing-10");
    const services = takeServices(directory, double.fetch);
    const checked = await check(primary, services);
    const before = await gitState(primary);
    const record = await take(primary, "10", checked, services);
    expect(record).toMatchObject({ outcome: "failed", worktree: null, update: null, released: true });
    expect(record.diagnostic).toContain("already exists");
    const writes = double.writes().filter(request => request.url.pathname !== "/graphql");
    expect(writes.map(request => [request.method, request.url.pathname])).toEqual([
      ["POST", "/repos/acme/widgets/issues/10/labels"], ["DELETE", "/repos/acme/widgets/issues/10/labels/bot%3Ataken"]]);
    expect(issues[0]!.labels).toEqual(["bot:bug"]);
    expect(await gitState(primary)).toEqual(before);

    // A creation service that throws is released the same way.
    await git(primary, "branch", "-D", "GH-10-fix-thing-10");
    const thrown = await take(primary, "10", checked, takeServices(directory, double.fetch,
      { createWorktree: async () => { throw new Error("disk full"); } }));
    expect(thrown).toMatchObject({ outcome: "failed", worktree: null, released: true, diagnostic: "disk full" });
    expect(issues[0]!.labels).toEqual(["bot:bug"]);
  });
});

test("a link write failing after creation keeps the worktree, names it, and still releases the claim", async () => {
  const issues = [bug(10)];
  await withFixture(issues, FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch, { writeIssueLink: async () => { throw new Error("metadata is read-only"); } });
    const record = await take(primary, "10", await check(primary, services), services);
    expect(record).toMatchObject({ outcome: "failed", released: true, update: null, worktree: { branch: "GH-10-fix-thing-10" } });
    expect(existsSync(record.worktree!.path)).toBe(true);
    expect(issues[0]!.labels).toEqual(["bot:bug"]);
  });
});

test("a claim the tracker refuses fails with nothing created, and a refused event still leaves the issue taken", async () => {
  const refuseLabels = (request: Sent) => request.method === "POST" && request.url.pathname.endsWith("/labels");
  await withFixture([bug(10)], FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch);
    const before = await gitState(primary);
    const record = await take(primary, "10", await check(primary, services), services);
    expect(record).toMatchObject({ outcome: "failed", worktree: null, released: false });
    expect(record.diagnostic).toContain("label");
    expect(await gitState(primary)).toEqual(before);
  }, refuseLabels);

  const refuseComments = (request: Sent) => request.method === "POST" && request.url.pathname.endsWith("/comments");
  await withFixture([bug(10)], FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch);
    const record = await take(primary, "10", await check(primary, services), services);
    expect(record).toMatchObject({ outcome: "taken", released: false, diagnostic: null, worktree: { branch: "GH-10-fix-thing-10" } });
    expect(record.update).toMatchObject({ outcome: "failed", comment: "not-attempted" });
  }, refuseComments);
});

test("an assignee claim assigns through Timber's login, refuses an issue someone has, and unassigns after a failure", async () => {
  const bot = "---\nlevel: stage\ntrigger:\n  label: bot:bug\n---\nPlan it.\n";
  await withFixture([bug(10)], bot, async ({ primary, directory, double }) => {
    const assignment: Assignment = { calls: [], assignees: [] };
    const services = takeServices(directory, double.fetch, {}, assignment);
    const checked = await check(primary, services);
    const record = await take(primary, "10", checked, services);
    expect(record).toMatchObject({ outcome: "taken", update: null, setupSkipped: false });
    expect(assignment.calls).toEqual(["read github", "assign me false"]);
    // The bot writes nothing on claimed, so the only tracker writes were the assignment's.
    expect(double.writes().filter(request => request.url.pathname !== "/graphql")).toEqual([]);
  });
  await withFixture([bug(10)], bot, async ({ primary, directory, double }) => {
    // Someone was assigned between the list and the claim.
    const assignment: Assignment = { calls: [], assignees: [{ id: "someone", name: "someone" }] };
    const services = takeServices(directory, double.fetch, {}, assignment);
    expect(await take(primary, "10", await check(primary, services), services)).toMatchObject({ outcome: "already-claimed" });
    expect(assignment.calls).toEqual(["read github"]);
  });
  await withFixture([bug(10)], bot, async ({ primary, directory, double }) => {
    const assignment: Assignment = { calls: [], assignees: [] };
    const services = takeServices(directory, double.fetch, { createWorktree: async () => { throw new Error("disk full"); } }, assignment);
    expect(await take(primary, "10", await check(primary, services), services)).toMatchObject({ outcome: "failed", released: true });
    expect(assignment.calls).toEqual(["read github", "assign me false", "unassign me"]);
  });
});

test("claim: none takes without a claim write, and notify bots and bad keys take nothing", async () => {
  const bot = "---\nlevel: start\ntrigger:\n  label: bot:bug\nclaim: none\n---\nFix it.\n";
  await withFixture([bug(10)], bot, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch);
    const checked = await check(primary, services);
    expect(await take(primary, "10", checked, services)).toMatchObject({ outcome: "taken", update: null, released: false });
    expect(double.writes().filter(request => request.url.pathname !== "/graphql")).toEqual([]);
    // The worktree link keeps a second take away.
    expect(await take(primary, "10", checked, services)).toMatchObject({ outcome: "already-claimed" });
    expect((await take(primary, "ENG-1", checked, services)).diagnostic).toContain("A GitHub issue is its number");

    await writeBot(primary, "watcher", "---\nlevel: notify\ntrigger:\n  label: bot:bug\n---\n");
    const watcher = await check(primary, services, "watcher");
    const notify = await take(primary, "10", watcher, services, "watcher");
    expect(notify).toMatchObject({ outcome: "failed" });
    expect(notify.diagnostic).toContain("notify bot");
  });
});

test("the CLI passes take's options through and keeps stdout to the record", async () => {
  await withFixture([], FIXER, async ({ primary }) => {
    const { execa } = await import("execa");
    const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
    const result = await execa(process.execPath, [entry, "__app-bot", "take", "fixer", "10", "--digest", "0".repeat(64),
      "--workflow-digest", "0".repeat(64)], { cwd: primary, reject: false, stdin: "ignore" });
    expect(JSON.parse(result.stdout)).toMatchObject({ outcome: "stale-digest" });
    expect(result.exitCode).toBe(0);
    // --slack reaches take: a bot without a slack block is refused before the digests are compared.
    const slack = await execa(process.execPath, [entry, "__app-bot", "take", "fixer", "10", "--slack", "--digest", "0".repeat(64),
      "--workflow-digest", "0".repeat(64)], { cwd: primary, reject: false, stdin: "ignore" });
    expect(JSON.parse(slack.stdout)).toMatchObject({ outcome: "failed", diagnostic: "take --slack needs a bot with slack mode issue." });
    expect(slack.exitCode).toBe(1);
    const straySlack = await execa(process.execPath, [entry, "__app-bot", "check", "fixer", "--slack"], { cwd: primary, reject: false, stdin: "ignore" });
    expect(straySlack.exitCode).toBe(1);
    expect(straySlack.stdout).toBe("");
    // Every --skip reaches check: the second is the bad one, refused before any request.
    const skipped = await execa(process.execPath, [entry, "__app-bot", "check", "fixer", "--skip", "1", "--skip", "ENG-1"],
      { cwd: primary, reject: false, stdin: "ignore" });
    expect(JSON.parse(skipped.stdout)).toMatchObject({ outcome: "failed", diagnostic: "A GitHub issue is its number, such as 12 or #12." });
    expect(skipped.exitCode).toBe(1);
    const stray = await execa(process.execPath, [entry, "__app-bot", "list", "--skip", "1"], { cwd: primary, reject: false, stdin: "ignore" });
    expect(stray.exitCode).toBe(1);
    expect(stray.stdout).toBe("");
    expect(await readFile(join(primary, ".timber", "bots", "fixer.md"), "utf8")).toBe(FIXER);
  });
});

test("a base write failing after creation keeps the worktree and says so, and a release that fails reports released false", async () => {
  const issues = [bug(10)];
  await withFixture(issues, FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch, { writeBaseAssociation: async () => { throw new Error("metadata is read-only"); } });
    const record = await take(primary, "10", await check(primary, services), services);
    expect(record).toMatchObject({ outcome: "failed", released: true, worktree: { branch: "GH-10-fix-thing-10" } });
    expect(record.diagnostic).toBe("The worktree was created and kept, but its base or issue link could not be saved. metadata is read-only");
    expect(await git(record.worktree!.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("GH-10-fix-thing-10");
    expect(issues[0]!.labels).toEqual(["bot:bug"]);
  });
  const refuseRemoval = (request: Sent) => request.method === "DELETE";
  await withFixture([bug(10)], FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch, { createWorktree: async () => { throw new Error("disk full"); } });
    expect(await take(primary, "10", await check(primary, services), services)).toMatchObject({ outcome: "failed", released: false });
  }, refuseRemoval);
});

test("a claim write that times out, or an assignment that fails, is removed again in case it landed", async () => {
  await withFixture([bug(10)], FIXER, async ({ primary, directory, double }) => {
    let hung = false;
    const fetch = (url: string, init: RequestInit) => {
      if (!hung && init.method === "POST" && url.endsWith("/labels")) { hung = true; return new Promise<Response>(() => {}); }
      return double.fetch(url, init);
    };
    const services = { ...takeServices(directory, fetch), updateTimeoutMs: 200 };
    const checked = await check(primary, services);
    const before = await gitState(primary);
    const record = await take(primary, "10", checked, services);
    expect(record).toMatchObject({ outcome: "failed", worktree: null, released: true });
    expect(record.diagnostic).toContain("did not answer in time");
    expect(await gitState(primary)).toEqual(before);
  });
  const bot = "---\nlevel: stage\ntrigger:\n  label: bot:bug\n---\nPlan it.\n";
  await withFixture([bug(10)], bot, async ({ primary, directory, double }) => {
    const assignment: Assignment = { calls: [], assignees: [], failAssign: true };
    const services = takeServices(directory, double.fetch, {}, assignment);
    const record = await take(primary, "10", await check(primary, services), services);
    expect(record).toMatchObject({ outcome: "failed", worktree: null, released: true, diagnostic: "GitHub refused the assignment (403)." });
    expect(assignment.calls).toEqual(["read github", "assign me false", "unassign me"]);
  });
});

test("a Jira field claim sets the field to me, and clears it when the worktree cannot be created", async () => {
  await withRepository(async (primary, directory) => {
    await addOrigin(primary, directory);
    await writeFile(join(primary, ".timber.toml"), `default_tracker = "jira"\nbase_branch = "trunk"\n[jira]\nsite_url = "https://acme.atlassian.net"\nproject = "ENG"\n`);
    await writeBot(primary, "reviewer", "---\nlevel: start\ntrigger:\n  column: Ready\nclaim: { field: Bot Owner }\n---\nDo it.\n");
    const owner: { value: unknown } = { value: null };
    const sent: Sent[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      const request: Sent = { method: init.method ?? "GET", url: new URL(url), body: init.body === undefined ? undefined : JSON.parse(String(init.body)) };
      sent.push(request);
      const path = request.url.pathname;
      if (path === "/rest/api/3/field") return Response.json([{ id: "customfield_200", name: "Bot Owner", schema: { type: "user" } }]);
      if (path === "/rest/api/3/myself") return Response.json({ accountId: "me-1", displayName: "Me" });
      if (path === "/rest/api/3/search/jql") {
        if (request.url.searchParams.get("jql")!.includes("development")) return Response.json({ issues: [] });
        return Response.json({ issues: [{ key: "ENG-4", fields: { summary: "Fix the thing", status: { name: "Ready", statusCategory: { key: "new" } },
          assignee: null, labels: [], issuelinks: [], project: { id: "1000", key: "ENG" }, customfield_200: owner.value } }] });
      }
      if (path === "/rest/api/3/issue/ENG-4" && request.method === "GET") {
        return Response.json({ key: "ENG-4", fields: { status: { name: "Ready", statusCategory: { key: "new" } }, project: { id: "1000", key: "ENG" } } });
      }
      if (path === "/rest/api/3/issue/ENG-4" && request.method === "PUT") {
        owner.value = (request.body as { fields: Record<string, unknown> }).fields.customfield_200;
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected request ${request.method} ${url}`);
    };
    const services = takeServices(directory, fetch, { createWorktree: async () => { throw new Error("disk full"); } });
    const checked = await check(primary, services, "reviewer");
    expect(checked.candidates.map(issue => issue.key)).toEqual(["ENG-4"]);
    const record = await take(primary, "eng-4", checked, services, "reviewer");
    expect(record).toMatchObject({ key: "ENG-4", outcome: "failed", released: true, worktree: null });
    const writes = sent.filter(request => request.method === "PUT").map(request => request.body);
    expect(writes).toEqual([{ fields: { customfield_200: { accountId: "me-1" } } }, { fields: { customfield_200: null } }]);
  });
});

test("take --slack takes an issue without the trigger label for a slack issue bot, and take without it refuses as before", async () => {
  await withFixture([fromSlack(12), bug(10)], SLACK_FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch);
    const checked = await check(primary, services);
    expect(checked.candidates.map(issue => issue.key)).toEqual(["10"]);
    const before = await gitState(primary);
    const refused = await take(primary, "12", checked, services);
    expect(refused).toMatchObject({ outcome: "failed", worktree: null, update: null, released: false });
    expect(refused.diagnostic).toContain("no longer matches the bot's trigger");
    expect(issueLists(double).at(-1)!.url.searchParams.get("labels")).toBe("bot:bug");
    expect(await gitState(primary)).toEqual(before);

    const record = await take(primary, "12", checked, services, "fixer", true);
    expect(record).toMatchObject({ key: "12", outcome: "taken", released: false, diagnostic: null, worktree: { branch: "GH-12-fix-thing-12" } });
    // The --slack list reads the newest open issues, not the trigger's label.
    expect(issueLists(double).at(-1)!.url.searchParams.has("labels")).toBe(false);
    const writes = double.writes().filter(request => request.url.pathname !== "/graphql");
    expect(writes.map(request => [request.method, request.url.pathname])).toEqual([
      ["POST", "/repos/acme/widgets/issues/12/labels"], ["POST", "/repos/acme/widgets/issues/12/comments"]]);
    expect(writes[0]!.body).toEqual({ labels: ["bot:taken"] });
    // An issue that does match the trigger is taken with --slack too.
    expect(await take(primary, "10", checked, services, "fixer", true)).toMatchObject({ outcome: "taken", worktree: { branch: "GH-10-fix-thing-10" } });
  });
});

test("take --slack refuses a bot without slack mode issue before reading the tracker", async () => {
  await withFixture([fromSlack(12)], FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch);
    const checked = await check(primary, services);
    await writeBot(primary, "answerer", ANSWERER);
    const sent = double.sent.length;
    const before = await gitState(primary);
    for (const name of ["fixer", "answerer"]) {
      const record = await take(primary, "12", checked, services, name, true);
      expect(record).toMatchObject({ outcome: "failed", worktree: null, update: null, released: false });
      expect(record.diagnostic).toContain("take --slack needs a bot with slack mode issue");
    }
    expect(double.sent.length).toBe(sent);
    expect(await gitState(primary)).toEqual(before);
  });
});

test("take refuses a watch bot, with --slack too, before reading the tracker, and changes nothing", async () => {
  await withFixture([bug(10)], FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch);
    const checked = await check(primary, services);
    await writeBot(primary, "watcher", WATCHER);
    const sent = double.sent.length;
    const before = await gitState(primary);
    for (const [slack, text] of [[false, "watcher is a watch bot; it runs on a schedule and takes no issue."],
      [true, "take --slack needs a bot with slack mode issue."]] as const) {
      expect(await take(primary, "10", checked, services, "watcher", slack))
        .toMatchObject({ outcome: "failed", worktree: null, update: null, released: false, diagnostic: text });
    }
    expect(double.sent.length).toBe(sent);
    expect(await gitState(primary)).toEqual(before);
  });
});

test("take --slack reports already-claimed, refuses blocked and closed issues, and changes nothing", async () => {
  const issues = [fromSlack(13, { state: "closed" }), fromSlack(12, { labels: ["bot:taken"] }), fromSlack(11, { blockedBy: [12] })];
  await withFixture(issues, SLACK_FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch);
    const checked = await check(primary, services);
    const before = await gitState(primary);
    expect(await take(primary, "12", checked, services, "fixer", true))
      .toMatchObject({ outcome: "already-claimed", worktree: null, update: null, released: false, diagnostic: null });
    const blocked = await take(primary, "11", checked, services, "fixer", true);
    expect(blocked).toMatchObject({ outcome: "failed", worktree: null });
    expect(blocked.diagnostic).toContain("The issue is blocked");
    for (const key of ["13", "99"]) {
      const closed = await take(primary, key, checked, services, "fixer", true);
      expect(closed).toMatchObject({ outcome: "failed", worktree: null });
      expect(closed.diagnostic).toBe("The issue is not among the open issues the bot's tracker lists; nothing was changed.");
    }
    expect(double.writes().filter(request => request.url.pathname !== "/graphql")).toEqual([]);
    expect(await gitState(primary)).toEqual(before);
  });
});

test("take --slack removes its label claim when the worktree cannot be created", async () => {
  const issues = [fromSlack(12)];
  await withFixture(issues, SLACK_FIXER, async ({ primary, directory, double }) => {
    await git(primary, "branch", "GH-12-fix-thing-12");
    const services = takeServices(directory, double.fetch);
    const before = await gitState(primary);
    const record = await take(primary, "12", await check(primary, services), services, "fixer", true);
    expect(record).toMatchObject({ outcome: "failed", worktree: null, update: null, released: true });
    expect(record.diagnostic).toContain("already exists");
    const writes = double.writes().filter(request => request.url.pathname !== "/graphql");
    expect(writes.map(request => [request.method, request.url.pathname])).toEqual([
      ["POST", "/repos/acme/widgets/issues/12/labels"], ["DELETE", "/repos/acme/widgets/issues/12/labels/bot%3Ataken"]]);
    expect(issues[0]!.labels).toEqual([]);
    expect(await gitState(primary)).toEqual(before);
  });
});

test("take --slack on Jira leaves out the trigger's column and field, and still reads and writes the claim field", async () => {
  await withRepository(async (primary, directory) => {
    await addOrigin(primary, directory);
    await writeFile(join(primary, ".timber.toml"), `default_tracker = "jira"\nbase_branch = "trunk"\n[jira]\nsite_url = "https://acme.atlassian.net"\nproject = "ENG"\n`);
    await writeBot(primary, "reviewer", "---\nlevel: start\ntrigger:\n  column: Ready\n  field: { Initial Reviewer: me }\n"
      + "claim: { field: Bot Owner }\nslack:\n  mode: issue\n  callers: [U012ABCDE]\n---\nDo it.\n");
    const owner: { value: unknown } = { value: null };
    const sent: Sent[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      const request: Sent = { method: init.method ?? "GET", url: new URL(url), body: init.body === undefined ? undefined : JSON.parse(String(init.body)) };
      sent.push(request);
      const path = request.url.pathname;
      if (path === "/rest/api/3/field") {
        return Response.json([{ id: "customfield_200", name: "Bot Owner", schema: { type: "user" } },
          { id: "customfield_201", name: "Initial Reviewer", schema: { type: "user" } }]);
      }
      if (path === "/rest/api/3/myself") return Response.json({ accountId: "me-1", displayName: "Me" });
      if (path === "/rest/api/3/search/jql") {
        if (request.url.searchParams.get("jql")!.includes("development")) return Response.json({ issues: [] });
        // A Slack-made issue: in To Do, with nobody in the trigger's field.
        return Response.json({ issues: [{ key: "ENG-5", fields: { summary: "Fix the thing", status: { name: "To Do", statusCategory: { key: "new" } },
          assignee: null, labels: [], issuelinks: [], project: { id: "1000", key: "ENG" }, customfield_200: owner.value, customfield_201: null } }] });
      }
      if (path === "/rest/api/3/issue/ENG-5" && request.method === "GET") {
        return Response.json({ key: "ENG-5", fields: { status: { name: "To Do", statusCategory: { key: "new" } }, project: { id: "1000", key: "ENG" } } });
      }
      if (path === "/rest/api/3/issue/ENG-5" && request.method === "PUT") {
        owner.value = (request.body as { fields: Record<string, unknown> }).fields.customfield_200;
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected request ${request.method} ${url}`);
    };
    const services = takeServices(directory, fetch);
    const checked = await check(primary, services, "reviewer");
    expect(checked.candidates).toEqual([]);
    const refused = await take(primary, "ENG-5", checked, services, "reviewer");
    expect(refused.diagnostic).toContain("no longer matches the bot's trigger");
    const lists = () => sent.filter(request => request.url.pathname === "/rest/api/3/search/jql"
      && !request.url.searchParams.get("jql")!.includes("development")).map(request => request.url.searchParams.get("jql")!);
    expect(lists().at(-1)).toContain("Ready");

    const record = await take(primary, "ENG-5", checked, services, "reviewer", true);
    expect(record).toMatchObject({ key: "ENG-5", outcome: "taken", released: false, worktree: { branch: "ENG-5-fix-the-thing" } });
    expect(lists().at(-1)).not.toContain("Ready");
    expect(sent.filter(request => request.method === "PUT").map(request => request.body)).toEqual([{ fields: { customfield_200: { accountId: "me-1" } } }]);
    // A second take sees the worktree and the claim.
    expect(await take(primary, "ENG-5", checked, services, "reviewer", true)).toMatchObject({ outcome: "already-claimed" });
  });
});

test("take copies chosen ignored files and needs approval for a changed list", async () => {
  await withFixture([bug(10), bug(11)], FIXER, async ({ primary, directory, double }) => {
    const services = takeServices(directory, double.fetch);
    const unlisted = await check(primary, services);
    await writeFile(join(primary, ".env"), "SECRET\n");
    await writeFile(join(primary, ".timber.toml"), `${SETTINGS}[copy_ignored]\nenabled = true\nfiles = [".env"]\n`);
    expect((await take(primary, "10", unlisted, services)).outcome).toBe("stale-digest");
    const record = await take(primary, "10", await check(primary, services), services);
    expect(record.outcome).toBe("taken");
    expect(await readFile(join(record.worktree!.path, ".env"), "utf8")).toBe("SECRET\n");
  });
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("take keeps the claim when a file cannot be copied, and asks for open --setup", async () => {
  await withFixture([bug(10)], FIXER, async ({ primary, directory, double }) => {
    let diagnostics = "";
    const services = takeServices(directory, double.fetch, { stderr: text => { diagnostics += text; } });
    // No setup hooks, so only the failed copy can set setupSkipped.
    await writeFile(join(primary, ".timber.toml"), `${SETTINGS.replace('["touch hook-ran"]', "[]")}[copy_ignored]\nenabled = true\nfiles = [".env"]\n`);
    await writeFile(join(primary, ".env"), "SECRET\n", { mode: 0o000 });
    const record = await take(primary, "10", await check(primary, services), services);
    expect(record).toMatchObject({ outcome: "taken", released: false, setupSkipped: true });
    expect(diagnostics).toContain("Could not copy ignored files: .env (EACCES).");
    expect(diagnostics).toContain("timber open --setup --workflow review");
    expect(diagnostics).not.toContain("SECRET");
  });
});
