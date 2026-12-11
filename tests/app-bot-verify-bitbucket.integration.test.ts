import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";
import { change, commit, fixture, identity, LINES, publish, refs } from "./helpers/bot-verify";
import { defaultBotVerifyServices, runAppBot, type BotVerifyServices } from "../src/commands/app-bot";
import { discoverRepository } from "../src/git/repository";
import type { CommandContext } from "../src/services";

const bitbucket = "https://bitbucket.org/acme/widgets.git";
const email = "dev@example.invalid";
const token = "ATATT_SECRET_TOKEN_7c2f";
const api = "https://api.bitbucket.org/2.0/repositories/acme/widgets";

/** A changed file as Bitbucket's diffstat lists it. */
type Stat = { status: string; old: { path: string } | null; new: { path: string } | null };
const modified = (path: string): Stat => ({ status: "modified", old: { path }, new: { path } });
const added = (path: string): Stat => ({ status: "added", old: null, new: { path } });
const changed = [modified("tracked.txt"), added("new.txt")];

interface Pull {
  state?: string;
  files?: Stat[];
  /** Files per diffstat page; all on one page by default. */
  perPage?: number;
  /** The merge commit Bitbucket names; the remote trunk by default, null for none. */
  merge?: string | null;
  destination?: string;
  /** Where the diffstat redirect points. */
  redirect?: string;
  /** The head commit in full; the remote feature branch by default. */
  head?: string;
}

interface Options { login?: () => Promise<{ email: string; token: string }>; status?: number; timeoutMs?: number; hang?: boolean }

/**
 * A Bitbucket double for pull request 1 of acme/widgets, recording every URL asked for.
 * Hashes are cut to 12 characters as Bitbucket gives them, and the pull request's
 * diffstat redirects to the repository's, as Bitbucket's does.
 */
function bitbucketDouble(bare: string, pull: Pull | null, options: Options) {
  const asked: string[] = [];
  const short = async (ref: string) => (await git(bare, "rev-parse", ref)).trim().slice(0, 12);
  /** Pull request 1 as Bitbucket's list gives it. */
  const listed = async (pull: Pull) => {
    const merge = pull.merge === undefined ? await short("trunk") : pull.merge;
    return { id: 1, title: "Change", state: pull.state ?? "MERGED",
      source: { branch: { name: "feature" }, repository: { full_name: "acme/widgets" }, commit: { hash: pull.head?.slice(0, 12) ?? await short("feature") } },
      destination: { branch: { name: pull.destination ?? "trunk" } },
      merge_commit: merge === null ? null : { hash: merge } };
  };
  /** One page of the repository diffstat the pull request's redirects to. */
  const diffstat = (pull: Pull, page: number) => {
    const files = pull.files ?? [], size = pull.perPage ?? Math.max(files.length, 1);
    const next = page * size < files.length ? `${api}/diffstat/acme/widgets:abc%0Ddef?from_pullrequest_id=1&topic=true&page=${page + 1}` : undefined;
    return Response.json({ values: files.slice((page - 1) * size, page * size), ...(next ? { next } : {}) });
  };
  const fetch = async (url: string, init: RequestInit) => {
    asked.push(url);
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`);
    if (options.hang) return new Promise<Response>(() => {});
    if (options.status) return new Response(`{"error":"${token}"}`, { status: options.status });
    const { pathname, searchParams } = new URL(url);
    const route = pathname.toLowerCase();
    if (route === "/2.0/repositories/acme/widgets/pullrequests") {
      expect(searchParams.get("q")).toContain('source.branch.name = "feature"');
      return Response.json({ values: pull === null ? [] : [await listed(pull)] });
    }
    if (route === "/2.0/repositories/acme/widgets/pullrequests/1/diffstat") {
      expect(init.redirect).toBe("manual");
      return new Response(null, { status: 302,
        headers: { location: pull!.redirect ?? `${api}/diffstat/acme/widgets:abc%0Ddef?from_pullrequest_id=1&topic=true` } });
    }
    if (route.startsWith("/2.0/repositories/acme/widgets/diffstat/")) return diffstat(pull!, Number(searchParams.get("page") ?? "1"));
    return new Response("{}", { status: 404 });
  };
  return { asked, fetch };
}

function verify(primary: string, bare: string, pull: Pull | null, options: Options = {}) {
  const double = bitbucketDouble(bare, pull, options);
  const services: BotVerifyServices = {
    ...defaultBotVerifyServices({}),
    // Real remote URL reads, except that the bare repository reads as the bitbucket.org URL it stands in for.
    readRemote: async (cwd, args) => (await execa("git", args, { cwd, stdin: "ignore" })).stdout.split("\n")
      .map(url => url === bare ? bitbucket : url),
    env: {},
    github: { token: async () => { throw new Error("must not read a GitHub login"); }, fetch: async () => { throw new Error("must not contact GitHub"); } },
    // Every test supplies the login, so no saved login on this machine is read.
    bitbucket: { login: options.login ?? (async () => ({ email, token })), fetch: (url, init) => double.fetch(url, init) },
    timeoutMs: options.timeoutMs ?? 10_000,
  };
  let stdout = "";
  const context: CommandContext = { cwd: primary, io: { stdout(s) { stdout += s; }, stderr() {} } };
  return async () => {
    stdout = "";
    const code = await runAppBot("verify", ["fixer", join(primary, "..", "feature tree")], context, { discoverRepository }, () => services);
    return { code, record: JSON.parse(stdout), asked: double.asked };
  };
}

const url = "https://bitbucket.org/acme/widgets/pull-requests/1";

/** Squash the feature onto trunk as Bitbucket's squash strategy does. */
async function squash(primary: string) {
  await git(primary, "merge", "-q", "--squash", "feature");
  await commit(primary, "Change (pull request #1)");
}

/** Move the worktree's branch off the pull request's head and drop the head from this repository. */
async function forget(primary: string, tree: string, fork: string, gone = true) {
  const head = (await git(tree, "rev-parse", "HEAD")).trim();
  await git(tree, "reset", "-q", "--hard", fork);
  // The reset leaves the old tip in the worktree's own ORIG_HEAD and reflog, which keep it from gc.
  for (const pseudo of ["ORIG_HEAD", "AUTO_MERGE"]) await execa("git", ["update-ref", "-d", pseudo], { cwd: tree, reject: false });
  // Newer Git also tracks the pushed feature branch under origin, as publish notes for trunk.
  await execa("git", ["update-ref", "-d", "refs/remotes/origin/feature"], { cwd: primary, reject: false });
  for (const at of [tree, primary]) await git(at, "reflog", "expire", "--expire=now", "--all");
  await git(primary, "gc", "-q", "--prune=now");
  // Git versions differ in the exit code for a missing object; any failure will do.
  if (gone) expect((await execa("git", ["cat-file", "-e", `${head}^{commit}`], { cwd: primary, reject: false })).exitCode).not.toBe(0);
}

test("a merge commit verifies with the full merge commit and the bitbucket.org link, and changes no ref or FETCH_HEAD", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await git(primary, ...identity, "merge", "-q", "--no-ff", "-m", "Merged in feature (pull request #1)", "feature");
    await publish(primary, bare, fork, false);
    const before = await refs(primary);
    const { code, record, asked } = await verify(primary, bare, { files: changed })();
    expect(code).toBe(0);
    expect(record).toEqual({ schemaVersion: 1, outcome: "verified", mismatched: [], diagnostic: null,
      pullRequest: { number: 1, url, mergeCommit: (await git(bare, "rev-parse", "trunk")).trim() } });
    expect(asked.some(value => value.startsWith(`${api}/diffstat/`))).toBe(true);
    expect(await refs(primary)).toEqual(before);
  });
});

test("a squash merge verifies, with the head taken from the worktree's branch", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await squash(primary);
    await publish(primary, bare, fork, false);
    const head = (await git(bare, "rev-parse", "feature")).trim();
    // The source branch is gone, as with close_source_branch; the worktree still holds the head.
    await git(bare, "update-ref", "-d", "refs/heads/feature");
    expect((await verify(primary, bare, { files: changed, head })()).record).toMatchObject({ outcome: "verified", mismatched: [] });
  });
});

test("a fast-forward merge verifies", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await git(primary, "merge", "-q", "--ff-only", "feature");
    const head = (await git(primary, "rev-parse", "feature")).trim();
    // Both commits are then only on the remote's trunk, once publish resets it here.
    await forget(primary, tree, fork, false);
    await publish(primary, bare, fork, false);
    const { record } = await verify(primary, bare, { files: changed, head })();
    expect(record).toMatchObject({ outcome: "verified", pullRequest: { mergeCommit: head } });
  });
});

test("a squash that dropped one file gives mismatch with that path", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await git(primary, "merge", "-q", "--squash", "feature");
    await git(primary, "checkout", "HEAD", "--", "tracked.txt");
    await commit(primary, "Change (pull request #1)");
    await publish(primary, bare, fork, false);
    const { code, record } = await verify(primary, bare, { files: changed })();
    expect(code).toBe(0);
    expect(record).toMatchObject({ outcome: "mismatch", pullRequest: { number: 1, url },
      mismatched: [{ path: "tracked.txt", expected: "content" }], diagnostic: null });
  });
});

test("a rename whose old path is still in the merge commit expects it deleted", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await git(tree, "mv", "old name.txt", "renamed.txt");
    await commit(tree, "rename");
    await git(primary, "merge", "-q", "--squash", "feature");
    await git(primary, "checkout", "HEAD", "--", "old name.txt");
    await commit(primary, "Rename (pull request #1)");
    await publish(primary, bare, fork, false);
    const files = [{ status: "renamed", old: { path: "old name.txt" }, new: { path: "renamed.txt" } }];
    expect((await verify(primary, bare, { files })()).record)
      .toMatchObject({ outcome: "mismatch", mismatched: [{ path: "old name.txt", expected: "deleted" }] });
  });
});

test("open, declined and superseded pull requests give not-merged naming the pull request", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree } = await fixture(primary, directory);
    await change(tree);
    await git(primary, "push", "-q", bare, "feature");
    for (const state of ["OPEN", "DECLINED", "SUPERSEDED"]) {
      const { code, record, asked } = await verify(primary, bare, { state })();
      expect(code).toBe(0);
      expect(record).toEqual({ schemaVersion: 1, outcome: "not-merged", mismatched: [], diagnostic: null,
        pullRequest: { number: 1, url, mergeCommit: null } });
      // Open is found by the first list; the others by the second; neither is read further.
      expect(asked).toHaveLength(state === "OPEN" ? 1 : 2);
    }
  });
});

test("no pull request gives not-merged with none named", async () => {
  await withRepository(async (primary, directory) => {
    const { bare } = await fixture(primary, directory);
    expect((await verify(primary, bare, null)()).record).toMatchObject({ outcome: "not-merged", pullRequest: null });
  });
});

test("a missing or rejected Bitbucket login fails naming the Bitbucket sign-in, with no token in the output", async () => {
  await withRepository(async (primary, directory) => {
    const { bare } = await fixture(primary, directory);
    const missing = await verify(primary, bare, null, { login: async () => { throw new Error(`no login ${token}`); } })();
    expect(missing).toMatchObject({ code: 1, asked: [],
      record: { outcome: "failed", pullRequest: null, diagnostic: expect.stringContaining("No usable Bitbucket login. Run timber setup") } });
    const expired = await verify(primary, bare, null, { status: 401 })();
    expect(expired).toMatchObject({ code: 1,
      record: { outcome: "failed", diagnostic: expect.stringContaining("check BITBUCKET_EMAIL and BITBUCKET_API_TOKEN or run timber setup") } });
    for (const run of [missing, expired]) {
      expect(JSON.stringify(run.record)).not.toContain(token);
      expect(JSON.stringify(run.record)).not.toContain(email);
    }
  });
});

test("a head missing locally is fetched from the source branch without changing a ref", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await squash(primary);
    await publish(primary, bare, fork, false);
    await forget(primary, tree, fork);
    const before = await refs(primary);
    expect((await verify(primary, bare, { files: changed })()).record).toMatchObject({ outcome: "verified" });
    expect(await refs(primary)).toEqual(before);
  });
});

test("a squashed head on no branch Timber can reach fails with a clear diagnostic", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await squash(primary);
    await publish(primary, bare, fork, false);
    const head = (await git(bare, "rev-parse", "feature")).trim();
    await forget(primary, tree, fork);
    await git(bare, "update-ref", "-d", "refs/heads/feature");
    const { code, record } = await verify(primary, bare, { files: changed, head })();
    expect(code).toBe(1);
    expect(record).toMatchObject({ outcome: "failed", pullRequest: { number: 1, url, mergeCommit: (await git(bare, "rev-parse", "trunk")).trim().slice(0, 12) },
      diagnostic: expect.stringContaining("head commit is neither on the worktree's branch nor on its source branch") });
  });
});

test("a merge commit strategy brings the head with the destination branch after the source branch is deleted", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await git(primary, ...identity, "merge", "-q", "--no-ff", "-m", "Merged in feature (pull request #1)", "feature");
    await publish(primary, bare, fork, false);
    const head = (await git(bare, "rev-parse", "feature")).trim();
    await forget(primary, tree, fork);
    await git(bare, "update-ref", "-d", "refs/heads/feature");
    expect((await verify(primary, bare, { files: changed, head })()).record).toMatchObject({ outcome: "verified" });
  });
});

test("a merged pull request without a recorded merge commit fails naming it", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree } = await fixture(primary, directory);
    await change(tree);
    await git(primary, "push", "-q", bare, "feature");
    const { code, record } = await verify(primary, bare, { merge: null })();
    expect(code).toBe(1);
    expect(record).toMatchObject({ outcome: "failed", pullRequest: { number: 1, url, mergeCommit: null },
      diagnostic: expect.stringContaining("has not recorded the pull request's merge commit") });
  });
});

test("a destination branch that is not a valid Git branch name fails without fetching", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await squash(primary);
    await publish(primary, bare, fork, false);
    const before = await refs(primary);
    const { code, record } = await verify(primary, bare, { files: changed, destination: "trunk:refs/heads/evil" })();
    expect(code).toBe(1);
    expect(record).toMatchObject({ outcome: "failed", diagnostic: expect.stringContaining("not a valid Git branch name") });
    expect(await refs(primary)).toEqual(before);
  });
});

test("a diffstat of several pages verifies; a redirect off the Bitbucket API fails", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    const files: Stat[] = [];
    for (let index = 0; index < 5; index++) {
      await writeFile(join(tree, `file-${index}.txt`), `${index}\n`);
      files.push(added(`file-${index}.txt`));
    }
    await git(tree, "add", ".");
    await commit(tree, "many");
    await squash(primary);
    await publish(primary, bare, fork, false);
    const paged = await verify(primary, bare, { files, perPage: 2 })();
    expect(paged.record).toMatchObject({ outcome: "verified" });
    expect(paged.asked.filter(value => value.includes("/diffstat/"))).toHaveLength(3);
    const away = await verify(primary, bare, { files, redirect: "https://example.invalid/2.0/repositories/acme/widgets/diffstat/x" })();
    expect(away.record).toMatchObject({ outcome: "failed", diagnostic: expect.stringContaining("redirected") });
    expect(away.asked.some(value => value.startsWith("https://example.invalid"))).toBe(false);
  });
});

test("Bitbucket requests share one deadline", async () => {
  await withRepository(async (primary, directory) => {
    const { bare } = await fixture(primary, directory);
    const { code, record } = await verify(primary, bare, null, { hang: true, timeoutMs: 200 })();
    expect(code).toBe(1);
    expect(record).toMatchObject({ outcome: "failed", diagnostic: expect.stringContaining("Bitbucket did not answer in time") });
  });
});

const lines = [modified("lines.txt")];

/** The feature edits line one of lines.txt while trunk edits line five of the same file. */
async function behindBase(primary: string, tree: string) {
  await writeFile(join(tree, "lines.txt"), LINES.replace("one", "ONE"));
  await git(tree, "add", "lines.txt");
  await commit(tree, "line one");
  await writeFile(join(primary, "lines.txt"), LINES.replace("five", "FIVE"));
  await git(primary, "add", "lines.txt");
  await commit(primary, "line five");
}

test("a squash of a branch behind its base verifies when the base edited other lines of the same file", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await behindBase(primary, tree);
    await squash(primary);
    await publish(primary, bare, fork, false);
    expect((await verify(primary, bare, { files: lines })()).record).toMatchObject({ outcome: "verified", mismatched: [] });
  });
});

test("a rebase of several commits onto a moved base verifies", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await behindBase(primary, tree);
    await writeFile(join(tree, "lines.txt"), LINES.replace("one", "ONE").replace("two", "TWO"));
    await git(tree, "add", "lines.txt");
    await commit(tree, "line two");
    // Bitbucket's rebase strategies put copies of the commits on the destination.
    await git(primary, ...identity, "cherry-pick", `${fork}..feature`);
    await publish(primary, bare, fork, false);
    expect((await verify(primary, bare, { files: lines })()).record).toMatchObject({ outcome: "verified", mismatched: [] });
  });
});
