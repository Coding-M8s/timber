import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";
import { pr } from "./helpers/github-pr";
import { snapshot } from "./helpers/snapshot";
import { readAppPullRequestComments } from "../src/app-pr/comments";
import type { AppPullRequestCommentServices } from "../src/app-pr/comments";
import type { GithubRuntime } from "../src/github/client";
import { loadRepositoryConfig } from "../src/config";
import { listBranches } from "../src/git/branches";
import { discoverRepository } from "../src/git/repository";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const token = "ghp_SECRET_TOKEN_5d1e9a";

/**
 * Recorded from github.com on 2026-12-11 (cli/cli#14104) with the query Timber sends,
 * trimmed to four threads, one general comment and three reviews. Logins and text are
 * replaced; ids, lines, sides, commits and flags are as GitHub returned them.
 */
const recorded = async () => JSON.parse(await readFile(new URL("./fixtures/pr-comments/github-cli-cli-14104.json", import.meta.url), "utf8"));

interface Request { query: string; variables: Record<string, unknown> }

/** Real Git reads; GitHub answers the pull request lookup from `pulls` and each comments query from `pages` in turn. */
function services(seen: Request[], pulls: unknown[], pages: unknown[], overrides: Partial<GithubRuntime> = {}): AppPullRequestCommentServices {
  return {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository),
    listBranches: repository => listBranches(repository),
    env: { GH_TOKEN: token },
    github: {
      token: async () => token,
      fetch: async (url, init) => {
        expect(url).toBe("https://api.github.com/graphql");
        expect(init.method).toBe("POST");
        const body = JSON.parse(String(init.body)) as Request;
        seen.push(body);
        if ("h0" in body.variables) return Response.json({ data: { repository: { h0: { nodes: pulls } } } });
        return Response.json(pages.shift() ?? { data: { repository: { pullRequest: null } } });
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
    await git(primary, "worktree", "add", "-b", "feature/comments", tree);
    await writeFile(join(tree, "untracked.txt"), "keep me\n");
    await run({ primary, directory, tree });
  });
}

const empty = (extra: Record<string, unknown> = {}) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes: [], ...extra });

test("recorded GitHub comments: general, review, inline, removed-line, file, reply, outdated and resolved", async () => {
  await withBranch(async ({ primary, directory, tree }) => {
    const seen: Request[] = [];
    const before = await snapshot(directory, [primary, tree]);
    const record = await readAppPullRequestComments(primary, "feature/comments",
      services(seen, [pr(14104, "feature/comments")], [await recorded()]));
    expect(await snapshot(directory, [primary, tree])).toBe(before);
    expect(record).toMatchObject({ schemaVersion: 1, branch: "feature/comments", outcome: "found", reason: null, diagnostic: null,
      pullRequestRepository: { host: "github", owner: "acme", name: "widgets" }, complete: true,
      pullRequest: { number: 14104, url: "https://github.com/acme/widgets/pull/14104", state: "open", headCommit: "0".repeat(40) } });
    // The pull request lookup, then one comments query for its number.
    expect(seen).toHaveLength(2);
    expect(seen[1]!.variables).toMatchObject({ owner: "acme", name: "widgets", number: 14104,
      commentsWanted: true, reviewsWanted: true, reviewThreadsWanted: true, commentsAfter: null });
    const byId = Object.fromEntries(record.comments.map(comment => [comment.id, comment]));
    // The empty review is left out; everything else is listed oldest first.
    expect(record.comments).toHaveLength(9);
    const times = record.comments.map(comment => Date.parse(comment.createdAt));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(Object.values(byId).filter(comment => comment.path === null).map(comment => comment.id).sort())
      .toEqual(["IC_kwDODKw3uc8AAAABRQFS4w", "PRR_kwDODKw3uc8AAAABIyK8Jw", "PRR_kwDODKw3uc8AAAABI9yo1g"].sort());
    expect(byId["IC_kwDODKw3uc8AAAABRQFS4w"]).toMatchObject({ replyTo: null, newLine: null, oldLine: null, commit: null,
      outdated: false, resolved: null, deleted: false });
    // A live comment on an added line: placed at GitHub's current line, written two lines higher.
    expect(byId["PRRC_kwDODKw3uc7evtJk"]).toEqual({ id: "PRRC_kwDODKw3uc7evtJk", replyTo: null, author: "reviewer-a",
      createdAt: "2026-08-07T15:57:39Z", updatedAt: "2026-08-07T15:57:39Z", body: expect.stringContaining("Inline comment"), deleted: false,
      path: "pkg/cmd/api/http.go", newLine: 163, oldLine: null, originalNewLine: 161, originalOldLine: null,
      commit: expect.stringMatching(/^[0-9a-f]{40}$/u), outdated: false, resolved: false });
    const reply = record.comments.find(comment => comment.replyTo === "PRRC_kwDODKw3uc7evtJk")!;
    expect(reply).toMatchObject({ path: "pkg/cmd/api/http.go", newLine: 163, originalNewLine: 161, resolved: false });
    // Outdated and resolved: GitHub no longer places it, so only the original line is known.
    const outdated = record.comments.filter(comment => comment.path === "internal/config/config.go");
    expect(outdated).toHaveLength(2);
    for (const comment of outdated) {
      expect(comment).toMatchObject({ newLine: null, oldLine: null, originalNewLine: 361, originalOldLine: null, outdated: true, resolved: true });
    }
    expect(outdated[1]!.replyTo).toBe(outdated[0]!.id);
    // A removed line sits on the old side.
    expect(record.comments.find(comment => comment.path?.endsWith("oauth_scopes.go"))).toMatchObject({
      newLine: null, oldLine: 33, originalNewLine: null, originalOldLine: 33, outdated: false, resolved: false });
    // A file comment has a path and no line.
    expect(record.comments.find(comment => comment.path === "acceptance/scriptfilter_unit_test.go")).toMatchObject({
      newLine: null, oldLine: null, originalNewLine: null, originalOldLine: null, outdated: false });
    expect(JSON.stringify(record)).not.toContain(token);
  });
});

const comment = (id: string, extra: Record<string, unknown> = {}) => ({ id, author: { login: "reviewer" }, body: `Text ${id}`,
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", ...extra });
const inline = (id: string, extra: Record<string, unknown> = {}) => comment(id, { state: "SUBMITTED", path: "a.ts", replyTo: null,
  originalCommit: { oid: "1".repeat(40) }, line: 2, originalLine: 2, outdated: false, ...extra });
const thread = (nodes: unknown[], hasNextPage = false) => ({ isResolved: false, diffSide: "RIGHT", subjectType: "LINE",
  comments: { pageInfo: { hasNextPage }, nodes } });

test("pages are read until GitHub has no more, drafts are left out, and a long thread marks the list incomplete", async () => {
  await withBranch(async ({ primary }) => {
    const seen: Request[] = [];
    const first = { data: { repository: { pullRequest: {
      comments: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [comment("IC_1"), null] },
      reviews: empty({ nodes: [comment("PRR_pending", { state: "PENDING" }), comment("PRR_blank", { state: "APPROVED", body: " \n" })] }),
      reviewThreads: empty({ nodes: [thread([inline("PRRC_1"), inline("PRRC_draft", { state: "PENDING" })], true)] }),
    } } } };
    const second = { data: { repository: { pullRequest: { comments: empty({ nodes: [comment("IC_2")] }) } } } };
    const record = await readAppPullRequestComments(primary, "feature/comments",
      services(seen, [pr(7, "feature/comments")], [first, second]));
    expect(record.outcome).toBe("found");
    expect(record.comments.map(item => item.id).sort()).toEqual(["IC_1", "IC_2", "PRRC_1"]);
    expect(record.complete).toBe(false);
    // Only the connection with pages left is asked for again, from its cursor.
    expect(seen[2]!.variables).toMatchObject({ commentsWanted: true, commentsAfter: "c1", reviewsWanted: false, reviewThreadsWanted: false });
    expect(seen[2]!.query).not.toContain("c1");
  });
});

test("a branch without an open pull request is none and its comments are not read", async () => {
  await withBranch(async ({ primary }) => {
    for (const pulls of [[], [pr(3, "feature/comments", { state: "MERGED" })], [pr(4, "feature/comments", {}, "someone-else")]]) {
      const seen: Request[] = [];
      const record = await readAppPullRequestComments(primary, "feature/comments", services(seen, pulls, []));
      expect(record).toMatchObject({ outcome: "none", reason: null, diagnostic: null, pullRequest: null, comments: [], complete: true });
      expect(seen).toHaveLength(1);
    }
  });
});

test("a missing login, a rejected login, a forge error and a timeout are distinct failures without the token", async () => {
  await withBranch(async ({ primary }) => {
    const cases: [Partial<GithubRuntime>, string][] = [
      [{ token: async () => { throw new Error(`no login ${token}`); } }, "sign-in-needed"],
      [{ fetch: async () => new Response(`bad ${token}`, { status: 401 }) }, "sign-in-needed"],
      [{ fetch: async () => new Response(`boom ${token}`, { status: 502 }) }, "failed"],
      [{ fetch: async () => Response.json({ data: { repository: null }, errors: [{ type: "NOT_FOUND", message: token }] }) }, "failed"],
      [{ fetch: () => new Promise<Response>(() => {}), timeoutMs: 50 }, "offline"],
    ];
    for (const [override, reason] of cases) {
      const record = await readAppPullRequestComments(primary, "feature/comments", services([], [], [], override));
      expect(record).toMatchObject({ outcome: "failed", reason, pullRequest: null, comments: [] });
      expect(record.diagnostic).toBeString();
      expect(JSON.stringify(record)).not.toContain(token);
    }
  });
});

test("comments that fail after the pull request is found fail the whole record", async () => {
  await withBranch(async ({ primary }) => {
    const record = await readAppPullRequestComments(primary, "feature/comments",
      services([], [pr(7, "feature/comments")], [{ data: { repository: { pullRequest: { comments: "nope" } } } }]));
    expect(record).toMatchObject({ outcome: "failed", reason: "failed", pullRequest: null, comments: [] });
  });
});

test("a remote on another host reads no login and contacts nothing", async () => {
  await withRepository(async primary => {
    await git(primary, "remote", "add", "origin", "https://example.invalid/acme/widgets.git");
    const record = await readAppPullRequestComments(primary, "trunk", services([], [], [], {
      token: async () => { throw new Error("must not read a login"); },
      fetch: async () => { throw new Error("must not contact GitHub"); },
    }));
    expect(record).toMatchObject({ outcome: "failed", reason: "not-github", pullRequestRepository: null });
  });
});

/** The real CLI with stdin closed, no terminal, CI on and its own empty config home. */
async function cli(cwd: string, home: string, args: string[]) {
  return execa(process.execPath, ["--no-env-file", entry, "__app-pr", ...args], {
    cwd, reject: false, timeout: 30_000, stdin: "ignore",
    env: { CI: "true", XDG_CONFIG_HOME: home, BITBUCKET_EMAIL: undefined, BITBUCKET_API_TOKEN: undefined },
  });
}

test("the CLI prints one record, exits 1 on failure, and refuses bad usage with no record and no change", async () => {
  await withRepository(async (primary, directory) => {
    await git(primary, "remote", "add", "origin", "https://bitbucket.org/acme/widgets.git");
    const home = join(directory, "config home");
    await mkdir(home);
    const before = await snapshot(directory, [primary]);
    const signedOut = await cli(primary, home, ["comments", "--branch", "trunk", "--json"]);
    expect(signedOut.exitCode).toBe(1);
    expect(JSON.parse(signedOut.stdout)).toMatchObject({ schemaVersion: 1, branch: "trunk", outcome: "failed", reason: "sign-in-needed",
      pullRequestRepository: { host: "bitbucket", owner: "acme", name: "widgets" }, comments: [] });
    for (const args of [["comments", "--json"], ["comments", "--branch", "trunk"], ["notes", "--branch", "trunk", "--json"], ["--json"]]) {
      const run = await cli(primary, home, args);
      expect(run.exitCode).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).not.toBe("");
    }
    expect(await snapshot(directory, [primary])).toBe(before);
  });
});

test("errors beside the data and more pages than Timber reads mark the list incomplete", async () => {
  await withBranch(async ({ primary }) => {
    const partial = { data: { repository: { pullRequest: { comments: empty({ nodes: [comment("IC_1"), null] }),
      reviews: empty(), reviewThreads: empty() } } }, errors: [{ type: "FORBIDDEN" }] };
    const withErrors = await readAppPullRequestComments(primary, "feature/comments", services([], [pr(7, "feature/comments")], [partial]));
    expect(withErrors).toMatchObject({ outcome: "found", complete: false });
    expect(withErrors.comments.map(item => item.id)).toEqual(["IC_1"]);
    const seen: Request[] = [];
    const endless = Array.from({ length: 12 }, (_, index) => ({ data: { repository: { pullRequest: {
      comments: { pageInfo: { hasNextPage: true, endCursor: `c${index}` }, nodes: [comment(`IC_${index}`)] },
      reviews: empty(), reviewThreads: empty() } } } }));
    const capped = await readAppPullRequestComments(primary, "feature/comments", services(seen, [pr(7, "feature/comments")], endless));
    expect(capped).toMatchObject({ outcome: "found", complete: false });
    expect(capped.comments).toHaveLength(10);
    // The pull request lookup plus ten pages.
    expect(seen).toHaveLength(11);
  });
});
