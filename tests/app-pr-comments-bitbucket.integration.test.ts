import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git, withRepository } from "./helpers/git";
import { bitbucketPr } from "./helpers/github-pr";
import { snapshot } from "./helpers/snapshot";
import { readAppPullRequestComments } from "../src/app-pr/comments";
import type { AppPullRequestCommentServices } from "../src/app-pr/comments";
import type { BitbucketRuntime } from "../src/bitbucket/client";
import { loadRepositoryConfig } from "../src/config";
import { listBranches } from "../src/git/branches";
import { discoverRepository } from "../src/git/repository";

const email = "dev@example.invalid";
const token = "ATATT_SECRET_TOKEN_7c2f";

/**
 * Recorded from bitbucket.org on 2026-12-11 with the fields Timber asks for:
 * page 1 from atlassian/atlassian-connect-js#461, page 2 from atlassian/aui#5610.
 * Names and text are replaced; ids, parents, lines, commits and flags are as Bitbucket
 * returned them. Pages are read by number, so the recorded `next` URL only says more exist.
 */
const page = async (number: 1 | 2) =>
  JSON.parse(await readFile(new URL(`./fixtures/pr-comments/bitbucket-page-${number}.json`, import.meta.url), "utf8"));

/**
 * Hand-written in the shape of the recordings, from Bitbucket's documented `inline`
 * fields: a comment on a removed line (`from` only), one on a whole file (no lines),
 * and a draft only its author can see.
 */
const handWritten = [
  { id: 9001, created_on: "2026-11-28T10:00:00.000000+00:00", updated_on: "2026-11-28T10:00:00.000000+00:00",
    content: { raw: "Removed line note" }, user: { display_name: "reviewer-z", nickname: "reviewer-z" }, deleted: false, pending: false,
    inline: { from: 12, to: null, path: "src/old.js", start_from: null, start_to: null, outdated: false, context_lines: "",
      src_rev: "2b06fd981356", dest_rev: "c64cf41c66d0", base_rev: null } },
  { id: 9002, created_on: "2026-11-28T10:01:00.000000+00:00", updated_on: "2026-11-28T10:01:00.000000+00:00",
    content: { raw: "Whole file note" }, user: { display_name: "reviewer-z", nickname: "reviewer-z" }, deleted: false, pending: false,
    inline: { from: null, to: null, path: "src/file.js", start_from: null, start_to: null, outdated: false, context_lines: "",
      src_rev: "2b06fd981356", dest_rev: "c64cf41c66d0", base_rev: null } },
  { id: 9003, created_on: "2026-11-28T10:02:00.000000+00:00", updated_on: "2026-11-28T10:02:00.000000+00:00",
    content: { raw: "Draft" }, user: { display_name: "reviewer-z", nickname: "reviewer-z" }, deleted: false, pending: true },
];

/** Real Git reads; Bitbucket answers the pull request list with `pulls`, statuses empty, and comments by page number. */
function services(urls: URL[], pulls: unknown[], pages: Record<string, unknown>, overrides: Partial<BitbucketRuntime> = {}): AppPullRequestCommentServices {
  return {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository),
    listBranches: repository => listBranches(repository),
    env: {},
    github: {
      token: async () => { throw new Error("must not read a GitHub login"); },
      fetch: async () => { throw new Error("must not contact GitHub"); },
      timeoutMs: 5_000,
    },
    bitbucket: {
      login: async () => ({ email, token }),
      fetch: async (url, init) => {
        expect(init.method).toBe("GET");
        expect(init.redirect).toBe("error");
        const parsed = new URL(url);
        urls.push(parsed);
        const route = parsed.pathname.toLowerCase();
        if (route.endsWith("/statuses")) return Response.json({ values: [] });
        if (route === "/2.0/repositories/acme/widgets/pullrequests") return Response.json({ values: pulls });
        expect(route).toBe("/2.0/repositories/acme/widgets/pullrequests/7/comments");
        return Response.json(pages[parsed.searchParams.get("page")!] ?? { values: [] });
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
    await git(primary, "worktree", "add", "-b", "feature/comments", tree);
    await writeFile(join(tree, "untracked.txt"), "keep me\n");
    await run({ primary, directory, tree });
  });
}

const open = (hash: string) => bitbucketPr(7, "feature/comments", hash, { state: "OPEN" });

async function recordedPages() {
  const second = await page(2);
  return { 1: await page(1), 2: { ...second, values: [...second.values, ...handWritten] } };
}

test("recorded Bitbucket comments: inline, removed-line, file, general, nested replies, deleted, outdated and resolved", async () => {
  await withBranch(async ({ primary, directory, tree }) => {
    const urls: URL[] = [];
    const before = await snapshot(directory, [primary, tree]);
    const record = await readAppPullRequestComments(primary, "feature/comments",
      services(urls, [open("2b06fd981356")], await recordedPages()));
    expect(await snapshot(directory, [primary, tree])).toBe(before);
    expect(record).toMatchObject({ outcome: "found", reason: null, diagnostic: null, complete: true,
      pullRequestRepository: { host: "bitbucket", owner: "acme", name: "widgets" },
      pullRequest: { number: 7, url: "https://bitbucket.org/acme/widgets/pull-requests/7", state: "open", headCommit: "2b06fd981356" } });
    // Pages by number with the fields named; no URL from Bitbucket is followed.
    const lists = urls.filter(url => url.pathname.endsWith("/comments"));
    expect(lists.map(url => url.searchParams.get("page"))).toEqual(["1", "2"]);
    for (const url of lists) {
      expect(url.origin).toBe("https://api.bitbucket.org");
      expect(url.searchParams.get("fields")).toContain("values.inline.*");
      expect(url.searchParams.get("pagelen")).toBe("100");
    }
    const byId = Object.fromEntries(record.comments.map(comment => [comment.id, comment]));
    // The draft is left out; deleted comments stay.
    expect(record.comments).toHaveLength(12);
    expect(byId["9003"]).toBeUndefined();
    // Written on the head commit and not outdated: placed in the current diff on the new side.
    expect(byId["502202373"]).toEqual({ id: "502202373", replyTo: null, author: "reviewer-a",
      createdAt: "2024-05-20T06:58:24.592186+00:00", updatedAt: "2024-05-20T07:27:35.120346+00:00",
      body: expect.stringContaining("Comment"), deleted: false, path: "src/host/utils/feature-flag.js",
      newLine: 6, oldLine: null, originalNewLine: 6, originalOldLine: null, commit: "2b06fd981356", outdated: false, resolved: false });
    expect(byId["502459211"]).toMatchObject({ replyTo: "502202373", newLine: 6, resolved: false });
    // Outdated: only where it was written.
    expect(byId["502466508"]).toMatchObject({ newLine: null, originalNewLine: 48, commit: "b0b3f100a69c", outdated: true, resolved: false });
    expect(byId["502466612"]).toMatchObject({ newLine: 59, outdated: false, resolved: true });
    expect(byId["502467683"]).toMatchObject({ path: null, newLine: null, oldLine: null, commit: null, outdated: false, resolved: false });
    // A deleted, resolved first comment keeps its reply's thread resolved.
    expect(byId["2013341748"]).toMatchObject({ deleted: true, body: "", resolved: true, path: null });
    expect(byId["2013343506"]).toMatchObject({ replyTo: "2013341748", deleted: false, resolved: true });
    // Replies answer replies.
    expect(byId["2013349066"]).toMatchObject({ replyTo: "2013348719", resolved: false });
    expect(byId["2013348719"]!.replyTo).toBe("2013348044");
    expect(byId["9001"]).toMatchObject({ path: "src/old.js", newLine: null, oldLine: 12, originalOldLine: 12, originalNewLine: null });
    expect(byId["9002"]).toMatchObject({ path: "src/file.js", newLine: null, oldLine: null, originalNewLine: null, originalOldLine: null });
    const times = record.comments.map(comment => Date.parse(comment.createdAt));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(JSON.stringify(record)).not.toContain(token);
  });
});

test("comments written on an older commit are not placed in the current diff", async () => {
  await withBranch(async ({ primary }) => {
    const record = await readAppPullRequestComments(primary, "feature/comments",
      services([], [open("0123456789ab")], await recordedPages()));
    for (const comment of record.comments) {
      expect(comment.newLine).toBeNull();
      expect(comment.oldLine).toBeNull();
    }
    expect(record.comments.find(comment => comment.id === "502202373")).toMatchObject({ originalNewLine: 6, commit: "2b06fd981356" });
  });
});

test("more pages than Timber reads mark the list incomplete", async () => {
  await withBranch(async ({ primary }) => {
    const urls: URL[] = [];
    const endless = { values: [], next: "https://api.bitbucket.org/2.0/elsewhere" };
    const record = await readAppPullRequestComments(primary, "feature/comments", services(urls, [open("2b06fd981356")], {}, {
      fetch: async url => {
        const parsed = new URL(url);
        urls.push(parsed);
        if (parsed.pathname.endsWith("/comments")) return Response.json(endless);
        return Response.json({ values: parsed.pathname.endsWith("/statuses") ? [] : [open("2b06fd981356")] });
      },
    }));
    expect(record).toMatchObject({ outcome: "found", complete: false });
    expect(urls.filter(url => url.pathname.endsWith("/comments"))).toHaveLength(10);
  });
});

test("no open pull request, a missing login and a forge error are distinct outcomes without the token", async () => {
  await withBranch(async ({ primary }) => {
    const none = await readAppPullRequestComments(primary, "feature/comments",
      services([], [bitbucketPr(7, "feature/comments", "2b06fd981356", { state: "MERGED" })], {}));
    expect(none).toMatchObject({ outcome: "none", reason: null, pullRequest: null, comments: [] });
    const signedOut = await readAppPullRequestComments(primary, "feature/comments",
      services([], [], {}, { login: async () => { throw new Error(`no ${token}`); } }));
    expect(signedOut).toMatchObject({ outcome: "failed", reason: "sign-in-needed" });
    for (const status of [403, 500]) {
      const record = await readAppPullRequestComments(primary, "feature/comments", services([], [], {}, {
        fetch: async url => new URL(url).pathname.endsWith("/comments")
          ? new Response(`denied ${token}`, { status })
          : Response.json({ values: new URL(url).pathname.endsWith("/statuses") ? [] : [open("2b06fd981356")] }),
      }));
      expect(record).toMatchObject({ outcome: "failed", reason: "failed", pullRequest: null, comments: [] });
      expect(JSON.stringify(record)).not.toContain(token);
      expect(JSON.stringify(record)).not.toContain(email);
    }
  });
});

test("a comment with both lines sits on the new side, and an odd line is dropped rather than the answer", async () => {
  await withBranch(async ({ primary }) => {
    const base = handWritten[0]!;
    const both = { ...base, id: 9101, inline: { ...base.inline, from: 3, to: 4 } };
    const zero = { ...base, id: 9102, inline: { ...base.inline, from: null, to: 0 } };
    const record = await readAppPullRequestComments(primary, "feature/comments",
      services([], [open("2b06fd981356")], { 1: { values: [both, zero] } }));
    expect(record.outcome).toBe("found");
    expect(record.comments.find(item => item.id === "9101")).toMatchObject({ newLine: 4, oldLine: null, originalNewLine: 4, originalOldLine: null });
    expect(record.comments.find(item => item.id === "9102")).toMatchObject({ newLine: null, oldLine: null, path: "src/old.js" });
  });
});

test("Bitbucket not answering in time is offline", async () => {
  await withBranch(async ({ primary }) => {
    const record = await readAppPullRequestComments(primary, "feature/comments",
      services([], [], {}, { fetch: () => new Promise<Response>(() => {}), timeoutMs: 50 }));
    expect(record).toMatchObject({ outcome: "failed", reason: "offline", comments: [] });
  });
});
