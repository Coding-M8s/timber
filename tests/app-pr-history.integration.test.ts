import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";
import { pr } from "./helpers/github-pr";
import { snapshot } from "./helpers/snapshot";
import { readAppPullRequestHistory } from "../src/app-pr/history";
import type { AppPullRequestHistoryServices } from "../src/app-pr/history";
import type { GithubRuntime } from "../src/github/client";
import { loadRepositoryConfig } from "../src/config";
import { listBranches } from "../src/git/branches";
import { discoverRepository } from "../src/git/repository";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const token = "ghp_SECRET_TOKEN_5d1e9a";
const branch = "feature/history#1";
const now = Date.parse("2026-12-26T00:00:00Z");

const oid = (letter: string) => letter.repeat(40);
const [a, b, c] = [oid("a"), oid("b"), oid("c")];
const opened = "2026-12-10T12:00:00Z";
const before = "2026-12-10T11:00:00Z";
const after = "2026-12-11T12:00:00Z";
const push = (head: string, timestamp: string, activity_type = "push") =>
  ({ before: oid("0"), after: head, ref: `refs/heads/${branch}`, timestamp, activity_type });

/** What github.com holds: one pull request, its head branch's activity by page, and each commit's rollup. */
interface World {
  pull?: Record<string, unknown> | undefined;
  detail?: Record<string, unknown>;
  pages?: unknown[][];
  /** A state by commit; `null` for a commit without checks; a commit left out is one GitHub does not have. */
  rollups?: Record<string, string | null>;
  errors?: { type: string }[];
}

interface Seen { activity: URL[]; asked: string[]; queries: number }

function services(seen: Seen, world: World, overrides: Partial<GithubRuntime> = {}): AppPullRequestHistoryServices {
  const state = (world.pull?.state as string | undefined) ?? "OPEN";
  const pages = world.pages ?? [[push(a, before, "branch_creation")]];
  const last = pages.flat().at(-1) as { after?: string } | undefined;
  return {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository),
    listBranches: repository => listBranches(repository),
    env: { GH_TOKEN: token },
    now: () => now,
    github: {
      token: async () => token,
      fetch: async (url, init) => {
        const parsed = new URL(url);
        expect(parsed.origin).toBe("https://api.github.com");
        if (parsed.pathname.endsWith("/activity")) {
          expect(init.method).toBe("GET");
          seen.activity.push(parsed);
          const page = Number(parsed.searchParams.get("after") ?? "0");
          const link = page + 1 < pages.length
            ? `<https://elsewhere.invalid/x?after=${page + 1}&ref=other>; rel="next"` : "";
          return Response.json(pages[page], { headers: link ? { link } : {} });
        }
        expect(parsed.pathname).toBe("/graphql");
        const { variables } = JSON.parse(String(init.body)) as { variables: Record<string, unknown> };
        if ("h0" in variables) {
          return Response.json({ data: { repository: { h0: { nodes: world.pull === undefined ? [] : [world.pull] } } } });
        }
        if ("number" in variables) {
          return Response.json({ data: { repository: { pullRequest: {
            createdAt: opened, mergedAt: state === "MERGED" ? "2026-12-12T00:00:00Z" : null,
            closedAt: state === "OPEN" ? null : "2026-12-12T00:00:00Z", headRefName: branch, headRefOid: last?.after ?? a,
            headRepository: { name: "widgets", owner: { login: "acme" } }, ...world.detail,
          } } } });
        }
        seen.queries++;
        expect(variables).toMatchObject({ owner: "acme", name: "widgets" });
        const repository: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(variables)) {
          const index = /^o(\d+)$/u.exec(key)?.[1];
          if (index === undefined) continue;
          seen.asked.push(value as string);
          const rollup = world.rollups?.[value as string];
          repository[`h${index}`] = rollup === undefined ? null
            : { statusCheckRollup: rollup === null ? null : { state: rollup } };
        }
        return Response.json({ data: { repository }, ...(world.errors ? { errors: world.errors } : {}) });
      },
      timeoutMs: 5_000,
      ...overrides,
    },
    bitbucket: {
      login: async () => { throw new Error("must not read a Bitbucket login"); },
      fetch: async () => { throw new Error("must not contact Bitbucket"); },
      timeoutMs: 5_000,
    },
  };
}

async function withBranch(run: (fixture: { primary: string; directory: string; tree: string }) => Promise<void>) {
  await withRepository(async (primary, directory) => {
    await git(primary, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    const tree = join(directory, "feature");
    await git(primary, "worktree", "add", "-b", branch, tree);
    await writeFile(join(tree, "untracked.txt"), "keep me\n");
    await run({ primary, directory, tree });
  });
}

const pull = (extra: Record<string, unknown> = {}) => pr(7, branch, extra);

async function read(primary: string, world: World, overrides: Partial<GithubRuntime> = {}) {
  const seen: Seen = { activity: [], asked: [], queries: 0 };
  const record = await readAppPullRequestHistory(primary, branch, services(seen, { pull: pull(), ...world }, overrides));
  return { record, seen };
}

test("a force-pushed, merged pull request reports the replaced head's checks", async () => {
  await withBranch(async ({ primary, directory, tree }) => {
    const unchanged = await snapshot(directory, [primary, tree]);
    const { record, seen } = await read(primary, { pull: pull({ state: "MERGED" }),
      pages: [[push(a, before, "branch_creation"), push(b, after, "force_push")]], rollups: { [a]: "FAILURE", [b]: "SUCCESS" } });
    expect(await snapshot(directory, [primary, tree])).toBe(unchanged);
    expect(record).toEqual({ schemaVersion: 1, branch, pullRequestRepository: { host: "github", owner: "acme", name: "widgets" },
      outcome: "found", reason: null, diagnostic: null, pullRequest: { number: 7, url: "https://github.com/acme/widgets/pull/7",
        state: "merged", createdAt: opened, mergedAt: "2026-12-12T00:00:00Z", firstChecks: "failing" } });
    // The branch name, slash and all, travels as one query value.
    expect(seen.activity[0]!.pathname).toBe("/repos/acme/widgets/activity");
    expect(seen.activity[0]!.searchParams.get("ref")).toBe(`refs/heads/${branch}`);
    expect(seen.activity[0]!.hash).toBe("");
  });
});

test("only the heads the pull request had are read: not earlier pushes, a reused name or pushes after it closed", async () => {
  await withBranch(async ({ primary }) => {
    const [old, early, late] = [oid("1"), oid("2"), oid("3")];
    const { record, seen } = await read(primary, { pull: pull({ state: "CLOSED" }), detail: { headRefOid: c },
      pages: [[push(old, "2026-10-01T00:00:00Z", "branch_creation"), push(oid("0"), "2026-10-02T00:00:00Z", "branch_deletion"),
        push(early, "2026-12-09T00:00:00Z", "branch_creation"), push(a, before)],
      [push(b, after), push(c, "2026-12-11T13:00:00Z", "force_push"), push(late, "2026-12-13T00:00:00Z")]],
      // A plain push before the first force push: the force push alone would name the passing b.
      rollups: { [old]: "SUCCESS", [early]: "SUCCESS", [a]: null, [b]: "ERROR", [c]: "SUCCESS", [late]: "SUCCESS" } });
    expect(record.pullRequest).toMatchObject({ state: "closed", mergedAt: null, firstChecks: "failing" });
    expect(seen.asked).toEqual([a, b, c]);
    // Only the cursor is taken from GitHub's next link.
    expect(seen.activity.map(url => [url.host, url.pathname, url.searchParams.get("after")]))
      .toEqual([["api.github.com", "/repos/acme/widgets/activity", null], ["api.github.com", "/repos/acme/widgets/activity", "1"]]);
  });
});

test("a fork's activity names the heads and the base repository holds their checks", async () => {
  await withBranch(async ({ primary }) => {
    const { record, seen } = await read(primary, { detail: { headRepository: { name: "gadgets", owner: { login: "carol" } } },
      rollups: { [a]: "EXPECTED" } });
    expect(record.pullRequest).toMatchObject({ state: "open", firstChecks: "pending" });
    expect(seen.activity[0]!.pathname).toBe("/repos/carol/gadgets/activity");
  });
});

test("none needs every head read, recent and without checks", async () => {
  await withBranch(async ({ primary }) => {
    const pages = [[push(a, before), push(b, after)]];
    expect((await read(primary, { pages, rollups: { [a]: null, [b]: null } })).record.pullRequest!.firstChecks).toBe("none");
    // GitHub may have deleted the checks of an old head, so the later passing ones are not the first.
    const old = [[push(a, "2026-08-01T00:00:00Z"), push(b, after)]];
    const detail = { createdAt: "2026-08-02T00:00:00Z" };
    expect((await read(primary, { pages: old, detail, rollups: { [a]: null, [b]: "SUCCESS" } })).record.pullRequest!.firstChecks).toBeNull();
    // Checks GitHub still has are trusted however old.
    expect((await read(primary, { pages: old, detail, rollups: { [a]: "FAILURE", [b]: "SUCCESS" } })).record.pullRequest!.firstChecks)
      .toBe("failing");
  });
});

test("a history GitHub does not show in full gives null checks and keeps the dates", async () => {
  await withBranch(async ({ primary }) => {
    const passing = { [a]: "SUCCESS", [b]: "SUCCESS" };
    const many = Array.from({ length: 101 }, (_, index) => push(index.toString(16).padStart(40, "0"), index === 0 ? before : after));
    const manyRollups = Object.fromEntries(many.map(item => [item.after, null]));
    const status = (code: number, headers: Record<string, string> = {}) => ({ code, headers });
    const cases: [string, World, ReturnType<typeof status>?][] = [
      ["deleted fork", { detail: { headRepository: null } }],
      ["no activity log", {}, status(404)],
      ["token may not read it", {}, status(403)],
      ["empty", { pages: [[]] }],
      ["malformed", { pages: [[{ after: "nope" }]] }],
      ["nothing at opening", { pages: [[push(a, after)]] }],
      ["deleted at opening", { pages: [[push(a, "2026-12-01T00:00:00Z"), push(oid("0"), before, "branch_deletion")]] }],
      ["log behind the head", { detail: { headRefOid: b } }],
      ["commit gone", { pages: [[push(c, before), push(b, after)]], rollups: passing }],
      ["too many heads", { pages: [many], detail: { headRefOid: many.at(-1)!.after }, rollups: manyRollups }],
      ["too many pages", { pages: Array.from({ length: 11 }, () => [push(a, before)]) }],
    ];
    for (const [name, world, refused] of cases) {
      const seen: Seen = { activity: [], asked: [], queries: 0 };
      const base = services(seen, { pull: pull(), rollups: passing, ...world });
      const fetch = base.github.fetch;
      const record = await readAppPullRequestHistory(primary, branch, refused === undefined ? base : { ...base,
        github: { ...base.github, fetch: async (url, init) => url.includes("/activity")
          ? new Response("no", { status: refused.code, headers: refused.headers }) : fetch(url, init) } });
      expect({ name, outcome: record.outcome, checks: record.pullRequest?.firstChecks, createdAt: typeof record.pullRequest?.createdAt })
        .toEqual({ name, outcome: "found", checks: null, createdAt: "string" });
    }
  });
});

test("a null beside errors is never read as a commit without checks", async () => {
  await withBranch(async ({ primary }) => {
    const world = { pages: [[push(a, before), push(b, after)]], rollups: { [a]: null, [b]: "SUCCESS" } };
    for (const type of ["FORBIDDEN", "NOT_FOUND"]) {
      expect((await read(primary, { ...world, errors: [{ type }] })).record).toMatchObject({ outcome: "found",
        pullRequest: { firstChecks: null } });
    }
    expect((await read(primary, { ...world, errors: [{ type: "RATE_LIMITED" }] })).record).toMatchObject({ outcome: "failed",
      reason: "failed", pullRequest: null });
  });
});

test("refused, rate limited and unanswered requests fail the record without the token", async () => {
  await withBranch(async ({ primary }) => {
    const base = services({ activity: [], asked: [], queries: 0 }, { pull: pull() });
    const activity = (answer: () => Response | Promise<Response>): Partial<GithubRuntime> =>
      ({ fetch: async (url, init) => url.includes("/activity") ? answer() : base.github.fetch(url, init) });
    const refused = (status: number, headers: Record<string, string> = {}) =>
      activity(() => new Response(`bad ${token}`, { status, headers }));
    const cases: [Partial<GithubRuntime>, string][] = [
      [{ token: async () => { throw new Error(`no login ${token}`); } }, "sign-in-needed"],
      [refused(401), "sign-in-needed"],
      [refused(403, { "retry-after": "60" }), "failed"],
      [refused(403, { "x-ratelimit-remaining": "0" }), "failed"],
      [refused(429), "failed"],
      [refused(502), "failed"],
      [{ ...activity(() => new Promise<Response>(() => {})), timeoutMs: 500 }, "offline"],
    ];
    for (const [override, reason] of cases) {
      const { record } = await read(primary, {}, override);
      expect(record).toMatchObject({ outcome: "failed", reason, pullRequest: null });
      expect(record.diagnostic).toBeString();
      expect(JSON.stringify(record)).not.toContain(token);
    }
  });
});

test("a branch without a pull request is none, and another host is not contacted", async () => {
  await withBranch(async ({ primary }) => {
    const { record, seen } = await read(primary, { pull: undefined });
    expect(record).toMatchObject({ outcome: "none", reason: null, pullRequest: null });
    expect(seen).toEqual({ activity: [], asked: [], queries: 0 });
    await git(primary, "remote", "set-url", "origin", "https://example.invalid/acme/widgets.git");
    expect((await read(primary, {})).record).toMatchObject({ outcome: "failed", reason: "not-github", pullRequestRepository: null });
  });
});

test("the CLI prints one history record and refuses bad usage with no record and no change", async () => {
  await withRepository(async (primary, directory) => {
    await git(primary, "remote", "add", "origin", "https://bitbucket.org/acme/widgets.git");
    const home = join(directory, "config home");
    await mkdir(home);
    const cli = (args: string[]) => execa(process.execPath, ["--no-env-file", entry, "__app-pr", ...args], {
      cwd: primary, reject: false, timeout: 30_000, stdin: "ignore",
      env: { CI: "true", XDG_CONFIG_HOME: home, BITBUCKET_EMAIL: undefined, BITBUCKET_API_TOKEN: undefined },
    });
    const unchanged = await snapshot(directory, [primary]);
    const signedOut = await cli(["history", "--branch", "trunk", "--json"]);
    expect(signedOut.exitCode).toBe(1);
    expect(JSON.parse(signedOut.stdout)).toMatchObject({ schemaVersion: 1, branch: "trunk", outcome: "failed", reason: "sign-in-needed",
      pullRequest: null });
    for (const args of [["history", "--json"], ["history", "--branch", "trunk"],
      ["history", "--branch", "trunk", "--url", "https://example.invalid", "--json"]]) {
      const run = await cli(args);
      expect(run.exitCode).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("__app-pr history");
    }
    expect(await snapshot(directory, [primary])).toBe(unchanged);
  });
});
