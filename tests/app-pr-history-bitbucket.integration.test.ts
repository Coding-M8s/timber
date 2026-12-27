import { expect, test } from "bun:test";
import { join } from "node:path";
import { git, withRepository } from "./helpers/git";
import { bitbucketPr } from "./helpers/github-pr";
import { snapshot } from "./helpers/snapshot";
import { readAppPullRequestHistory } from "../src/app-pr/history";
import type { AppPullRequestHistoryServices } from "../src/app-pr/history";
import type { BitbucketRuntime } from "../src/bitbucket/client";
import { loadRepositoryConfig } from "../src/config";
import { listBranches } from "../src/git/branches";
import { discoverRepository } from "../src/git/repository";

const email = "dev@example.invalid";
const token = "ATATT_SECRET_TOKEN_7c2f";
const branch = "feature/history";
const now = Date.parse("2026-12-26T00:00:00Z");
const [a, b, c] = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"];
const created = "2026-11-01T10:00:00.000000+00:00";
const closed = "2026-11-03T10:00:00.000000+00:00";
const api = "https://api.bitbucket.org/2.0";
const root = "/2.0/repositories/acme/widgets";

const update = (hash: unknown, date = "2026-11-02T10:00:00+00:00", repository = "acme/widgets") =>
  ({ pull_request: { id: 7 }, update: { date, source: { commit: { hash }, repository: { full_name: repository } } } });
const comment = { pull_request: { id: 7 }, comment: { id: 1 } };
const status = (state: string, hash?: string) =>
  ({ type: "build", state, ...(hash ? { links: { commit: { href: `${api}/repositories/acme/widgets/commit/${hash}` } } } : {}) });

/** What bitbucket.org holds: one pull request, its activity newest first, and statuses by commit. */
interface World {
  state?: string;
  head?: string;
  /** Activity pages as Bitbucket gives them, newest first. */
  pages?: unknown[][];
  next?: (page: number) => string;
  /** Statuses, a full page body, or a refusing status code by commit; a commit left out has none. */
  commits?: Record<string, unknown[] | Record<string, unknown> | number>;
  pullStatuses?: unknown[] | number;
  none?: boolean;
}

function services(seen: string[], world: World, overrides: Partial<BitbucketRuntime> = {}): AppPullRequestHistoryServices {
  const state = world.state ?? "OPEN";
  const head = world.head ?? b;
  const pages = world.pages ?? [[comment, update(b)], [update(a, "2026-11-01T10:00:00+00:00")]];
  const answer = (value: unknown[] | Record<string, unknown> | number) => typeof value === "number"
    ? new Response(`no ${token}`, { status: value }) : Response.json(Array.isArray(value) ? { values: value } : value);
  return {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository),
    listBranches: repository => listBranches(repository),
    env: {},
    now: () => now,
    github: {
      token: async () => { throw new Error("must not read a GitHub login"); },
      fetch: async () => { throw new Error("must not contact GitHub"); },
      timeoutMs: 5_000,
    },
    bitbucket: {
      login: async () => ({ email, token }),
      fetch: async (url, init) => {
        expect(init.method).toBe("GET");
        const parsed = new URL(url);
        expect(parsed.origin).toBe("https://api.bitbucket.org");
        const route = parsed.pathname;
        seen.push(route);
        if (route === `${root}/pullrequests`) {
          const q = parsed.searchParams.get("q")!;
          const listed = !world.none && q.includes(`"${state}"`);
          return Response.json({ values: listed ? [bitbucketPr(7, branch, head, { state })] : [] });
        }
        if (route === `${root}/pullrequests/7`) {
          expect(parsed.searchParams.get("fields")).toContain("closed_on");
          return Response.json({ state, created_on: created, closed_on: state === "OPEN" ? null : closed,
            source: { commit: { hash: head } } });
        }
        if (route === `${root}/pullrequests/7/activity`) {
          const page = Number(parsed.searchParams.get("ctx") ?? "0");
          const next = page + 1 < pages.length
            ? world.next?.(page + 1) ?? `${api}/repositories/acme/widgets/pullrequests/7/activity?pagelen=50&ctx=${page + 1}` : undefined;
          return Response.json({ values: pages[page], ...(next ? { next } : {}) });
        }
        if (route === `${root}/pullrequests/7/statuses`) return answer(world.pullStatuses ?? []);
        const commit = /\/commit\/([0-9a-f]+)\/statuses$/u.exec(route)?.[1];
        if (commit) return answer(world.commits?.[commit] ?? []);
        return new Response("unexpected", { status: 500 });
      },
      timeoutMs: 5_000,
      ...overrides,
    },
  };
}

async function withBranch(run: (fixture: { primary: string; directory: string; tree: string }) => Promise<void>) {
  await withRepository(async (primary, directory) => {
    await git(primary, "remote", "add", "origin", "https://bitbucket.org/acme/widgets.git");
    const tree = join(directory, "feature");
    await git(primary, "worktree", "add", "-b", branch, tree);
    await run({ primary, directory, tree });
  });
}

async function read(primary: string, world: World, overrides: Partial<BitbucketRuntime> = {}) {
  const seen: string[] = [];
  const record = await readAppPullRequestHistory(primary, branch, services(seen, world, overrides));
  return { record, seen };
}

const checksOf = async (primary: string, world: World) => {
  const { record } = await read(primary, world);
  expect(record).toMatchObject({ outcome: "found", pullRequest: { createdAt: created } });
  return record.pullRequest!.firstChecks;
};

test("a force-pushed, merged pull request from a fork reports the replaced head's checks", async () => {
  await withBranch(async ({ primary, directory, tree }) => {
    const unchanged = await snapshot(directory, [primary, tree]);
    const { record, seen } = await read(primary, { state: "MERGED",
      pages: [[update(b, undefined, "carol/gadgets"), comment], [update(a, undefined, "carol/gadgets")]],
      commits: { [a]: [status("SUCCESSFUL"), status("FAILED")], [b]: [status("SUCCESSFUL")] } });
    expect(await snapshot(directory, [primary, tree])).toBe(unchanged);
    expect(record).toEqual({ schemaVersion: 1, branch, pullRequestRepository: { host: "bitbucket", owner: "acme", name: "widgets" },
      outcome: "found", reason: null, diagnostic: null, pullRequest: { number: 7,
        url: "https://bitbucket.org/acme/widgets/pull-requests/7", state: "merged", createdAt: created, mergedAt: closed,
        firstChecks: "failing" } });
    expect(seen.filter(route => route.endsWith("/statuses"))).toEqual([`/2.0/repositories/carol/gadgets/commit/${a}/statuses`]);
  });
});

test("open and declined pull requests have no merge date, and no pull request is none", async () => {
  await withBranch(async ({ primary }) => {
    const commits = { [a]: [status("INPROGRESS")] };
    expect((await read(primary, { commits })).record.pullRequest).toMatchObject({ state: "open", mergedAt: null, firstChecks: "pending" });
    expect((await read(primary, { state: "DECLINED", commits: { [a]: [status("SUCCESSFUL")] } })).record.pullRequest)
      .toMatchObject({ state: "closed", mergedAt: null, firstChecks: "passing" });
    expect((await read(primary, { none: true })).record).toMatchObject({ outcome: "none", pullRequest: null });
  });
});

test("a recent head without statuses is passed over, an old one is not", async () => {
  await withBranch(async ({ primary }) => {
    const commits = { [b]: [status("SUCCESSFUL")] };
    expect(await checksOf(primary, { commits })).toBe("passing");
    expect(await checksOf(primary, {})).toBe("none");
    expect(await checksOf(primary, { pages: [[update(b), update(a, "2025-01-01T00:00:00+00:00")]], commits })).toBeNull();
    expect(await checksOf(primary, { pages: [[update(b, "2025-01-01T00:00:00+00:00")]] })).toBeNull();
    // An activity that has not reached the current head cannot say that no head had checks.
    expect(await checksOf(primary, { pages: [[update(a)]] })).toBeNull();
    expect(await checksOf(primary, { pages: [[update(a)]], commits: { [a]: [status("SUCCESSFUL")] } })).toBe("passing");
  });
});

test("an earlier head that cannot be told gives null, never a later head's checks", async () => {
  await withBranch(async ({ primary }) => {
    const passing = [status("SUCCESSFUL")];
    for (const answer of [404, 403, { values: passing, next: "more" }, [{ nope: true }, status("SUCCESSFUL")]]) {
      expect(await checksOf(primary, { commits: { [a]: answer, [b]: passing } })).toBeNull();
    }
    // One failure settles the result whatever else the page leaves out.
    expect(await checksOf(primary, { commits: { [a]: { values: [status("STOPPED")], next: "more" } } })).toBe("failing");
  });
});

test("an unexpected, missing or unreadably long activity gives null", async () => {
  await withBranch(async ({ primary }) => {
    const commits = { [a]: [status("SUCCESSFUL")], [b]: [status("SUCCESSFUL")] };
    const worlds: World[] = [
      { pages: [[comment]] },
      { pages: [[update(b), "nope"]] },
      { pages: [[update(b), { update: { state: "OPEN" } }]] },
      { pages: [[update(b), update("main")]] },
      { pages: [[update(b), update(a, "soon")]] },
      { pages: [[update(b), update(a, undefined, "../..")]] },
      { pages: Array.from({ length: 11 }, () => [update(b)]) },
      { next: () => `${api}/repositories/other/repo/pullrequests/7/activity?ctx=1` },
      { next: () => "https://elsewhere.invalid/activity" },
      { pages: [Array.from({ length: 21 }, (_, index) => update(index.toString(16).padStart(12, "0")))] },
    ];
    for (const world of worlds) expect(await checksOf(primary, { commits: world.pages?.[0]?.length === 21 ? {} : commits, ...world })).toBeNull();
  });
});

test("without repository read access the current head comes from the pull request's own statuses", async () => {
  await withBranch(async ({ primary }) => {
    const only = { pages: [[update(b)]], commits: { [b]: 403 } };
    expect(await checksOf(primary, { ...only, pullStatuses: [status("SUCCESSFUL", b), status("FAILED", c)] })).toBe("passing");
    expect(await checksOf(primary, { ...only, pullStatuses: [status("SUCCESSFUL", b), status("FAILED")] })).toBeNull();
    expect(await checksOf(primary, { ...only, pullStatuses: 403 })).toBeNull();
  });
});

test("rejected, rate limited, broken and unanswered requests fail the record without the login", async () => {
  await withBranch(async ({ primary }) => {
    const cases: [World, Partial<BitbucketRuntime>, string][] = [
      [{ commits: { [a]: 401 } }, {}, "sign-in-needed"],
      [{ commits: { [a]: 429 } }, {}, "failed"],
      [{ commits: { [a]: 502 } }, {}, "failed"],
      [{}, { fetch: () => new Promise<Response>(() => {}), timeoutMs: 100 }, "offline"],
    ];
    for (const [world, override, reason] of cases) {
      const { record } = await read(primary, world, override);
      expect(record).toMatchObject({ outcome: "failed", reason, pullRequest: null });
      expect(JSON.stringify(record)).not.toContain(token);
      expect(JSON.stringify(record)).not.toContain(email);
    }
  });
});
