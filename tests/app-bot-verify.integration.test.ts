import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";
import { change, commit, fixture, identity, LINES, publish, refs, type File } from "./helpers/bot-verify";
import { defaultBotVerifyServices, runAppBot, type BotVerifyServices } from "../src/commands/app-bot";
import { discoverRepository } from "../src/git/repository";
import type { CommandContext } from "../src/services";

const github = "https://github.com/acme/widgets.git";
interface Pull { state?: "open" | "closed"; merged?: boolean; files?: File[]; changedFiles?: number; base?: string; commits?: number }
const changed: File[] = [{ filename: "tracked.txt", status: "modified" }, { filename: "new.txt", status: "added" }];

/** A GitHub double for pull request 1 of acme/widgets, recording every URL asked for. */
function githubDouble(primary: string, bare: string, pull: Pull | null) {
  const asked: string[] = [];
  const respond = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const fetch = async (url: string) => {
    asked.push(url);
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/repos/acme/widgets/pulls") {
      expect(searchParams.get("head")).toBe("acme:feature");
      expect(searchParams.get("state")).toBe("all");
      // Another owner's branch of the same name is listed too, as GitHub may when it ignores the filter.
      return respond([{ number: 2, state: "open", head: { ref: "feature", repo: { full_name: "someone/widgets" } } },
        ...(pull === null ? [] : [{ number: 1, state: pull.state ?? "closed", head: { ref: "feature", repo: { full_name: "acme/widgets" } } }])]);
    }
    const head = (await git(bare, "rev-parse", "refs/pull/1/head").catch(() => git(primary, "rev-parse", "feature"))).trim();
    const merge = (await git(bare, "rev-parse", "trunk").catch(() => git(bare, "rev-parse", "later"))).trim();
    if (pathname === "/repos/acme/widgets/pulls/1") {
      const merged = pull!.merged ?? true;
      return respond({ number: 1, merged, merge_commit_sha: merged ? merge : null, head: { sha: head },
        base: { ref: pull!.base ?? "trunk" }, changed_files: pull!.changedFiles ?? pull!.files?.length ?? 0, commits: pull!.commits ?? 1 });
    }
    if (pathname === "/repos/acme/widgets/pulls/1/files") {
      const page = Number(searchParams.get("page"));
      return respond((pull!.files ?? []).slice((page - 1) * 100, page * 100));
    }
    return new Response("{}", { status: 404 });
  };
  return { asked, fetch };
}

function verify(primary: string, bare: string, pull: Pull | null, stands = github) {
  const double = githubDouble(primary, bare, pull);
  const services: BotVerifyServices = {
    ...defaultBotVerifyServices({}),
    // Real remote URL reads, except that the bare repository reads as the github.com URL it stands in for.
    readRemote: async (cwd, args) => (await execa("git", args, { cwd, stdin: "ignore" })).stdout.split("\n")
      .map(url => url === bare ? stands : url),
    env: {}, github: { token: async () => "token-secret", fetch: (url, _init) => double.fetch(url) }, timeoutMs: 10_000,
  };
  let stdout = "", stderr = "";
  const context: CommandContext = { cwd: primary, io: { stdout(s) { stdout += s; }, stderr(s) { stderr += s; } } };
  return async (name = "fixer", worktree?: string) => {
    stdout = ""; stderr = "";
    const code = await runAppBot("verify", [name, worktree ?? join(primary, "..", "feature tree")], context,
      { discoverRepository }, () => services);
    return { code, record: JSON.parse(stdout), stderr, asked: double.asked };
  };
}

test("a merge commit verifies, and verify changes no ref or FETCH_HEAD", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await git(primary, ...identity, "merge", "-q", "--no-ff", "-m", "Merge pull request #1", "feature");
    await publish(primary, bare, fork);
    const before = await refs(primary);
    const { code, record, stderr } = await verify(primary, bare, { files: changed })();
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(record).toEqual({ schemaVersion: 1, outcome: "verified", mismatched: [], diagnostic: null,
      pullRequest: { number: 1, url: "https://github.com/acme/widgets/pull/1", mergeCommit: (await git(bare, "rev-parse", "trunk")).trim() } });
    expect(await refs(primary)).toEqual(before);
  });
});

test("a squash merge verifies", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await git(primary, "merge", "-q", "--squash", "feature");
    await commit(primary, "Change (#1)");
    await publish(primary, bare, fork);
    expect((await verify(primary, bare, { files: changed })()).record).toMatchObject({ outcome: "verified", mismatched: [] });
  });
});

test("a rebase merge verifies", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await writeFile(join(tree, "new.txt"), "newer\n");
    await git(tree, "add", ".");
    await commit(tree, "second");
    // A commit on the base after the fork makes the rebased commits new ones.
    await writeFile(join(primary, "other.txt"), "other\n");
    await git(primary, "add", "other.txt");
    await commit(primary, "other");
    await git(primary, ...identity, "cherry-pick", `${fork}..feature`);
    await publish(primary, bare, fork);
    expect((await verify(primary, bare, { files: changed, commits: 2 })()).record).toMatchObject({ outcome: "verified", mismatched: [] });
  });
});

test("a squash that dropped one file gives mismatch with that path", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await git(primary, "merge", "-q", "--squash", "feature");
    await git(primary, "checkout", "HEAD", "--", "tracked.txt");
    await commit(primary, "Change (#1)");
    await publish(primary, bare, fork);
    const { code, record } = await verify(primary, bare, { files: changed })();
    expect(code).toBe(0);
    expect(record).toMatchObject({ outcome: "mismatch", mismatched: [{ path: "tracked.txt", expected: "content" }], diagnostic: null });
  });
});

test("a pull request deleting a file verifies when the merge commit has no such file", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await git(tree, "rm", "-q", "old name.txt");
    await commit(tree, "delete");
    await git(primary, "merge", "-q", "--squash", "feature");
    await commit(primary, "Delete (#1)");
    await publish(primary, bare, fork);
    expect((await verify(primary, bare, { files: [{ filename: "old name.txt", status: "removed" }] })()).record)
      .toMatchObject({ outcome: "verified", mismatched: [] });
  });
});

test("a rename whose old path is still in the merge commit expects it deleted", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await git(tree, "mv", "old name.txt", "renamed.txt");
    await commit(tree, "rename");
    await git(primary, "merge", "-q", "--squash", "feature");
    await git(primary, "checkout", "HEAD", "--", "old name.txt");
    await commit(primary, "Rename (#1)");
    await publish(primary, bare, fork);
    const files = [{ filename: "renamed.txt", status: "renamed", previous_filename: "old name.txt" }];
    expect((await verify(primary, bare, { files })()).record)
      .toMatchObject({ outcome: "mismatch", mismatched: [{ path: "old name.txt", expected: "deleted" }] });
  });
});

test.skipIf(process.platform === "win32")("a squash that dropped a mode change gives mismatch", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await git(tree, "update-index", "--chmod=+x", "tracked.txt");
    await commit(tree, "executable");
    await writeFile(join(primary, "unrelated.txt"), "x\n");
    await git(primary, "add", "unrelated.txt");
    await commit(primary, "Unrelated (#1)");
    await publish(primary, bare, fork);
    expect((await verify(primary, bare, { files: [{ filename: "tracked.txt", status: "modified" }] })()).record)
      .toMatchObject({ outcome: "mismatch", mismatched: [{ path: "tracked.txt", expected: "content" }] });
  });
});

/** The feature edits line one of lines.txt while the base edits line five of the same file. */
async function behindBase(primary: string, tree: string) {
  await writeFile(join(tree, "lines.txt"), LINES.replace("one", "ONE"));
  await git(tree, "add", "lines.txt");
  await commit(tree, "line one");
  await writeFile(join(primary, "lines.txt"), LINES.replace("five", "FIVE"));
  await git(primary, "add", "lines.txt");
  await commit(primary, "line five");
}
const lines: File[] = [{ filename: "lines.txt", status: "modified" }];

test("a branch behind its base verifies when the base edited other lines of the same file", async () => {
  for (const kind of ["merge", "squash"] as const) {
    await withRepository(async (primary, directory) => {
      const { bare, tree, fork } = await fixture(primary, directory);
      await behindBase(primary, tree);
      if (kind === "merge") await git(primary, ...identity, "merge", "-q", "--no-ff", "-m", "Merge #1", "feature");
      else {
        await git(primary, "merge", "-q", "--squash", "feature");
        await commit(primary, "Line one (#1)");
      }
      await publish(primary, bare, fork);
      expect((await verify(primary, bare, { files: lines })()).record).toMatchObject({ outcome: "verified", mismatched: [] });
    });
  }
});

test("a rebase merge of several commits behind its base verifies", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await behindBase(primary, tree);
    await writeFile(join(tree, "lines.txt"), LINES.replace("one", "ONE").replace("two", "TWO"));
    await git(tree, "add", "lines.txt");
    await commit(tree, "line two");
    await git(primary, ...identity, "cherry-pick", `${fork}..feature`);
    await publish(primary, bare, fork);
    expect((await verify(primary, bare, { files: lines, commits: 2 })()).record).toMatchObject({ outcome: "verified" });
  });
});

test("a squash that dropped the change stays a mismatch even when the base edited the file too", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await behindBase(primary, tree);
    await writeFile(join(primary, "new.txt"), "squash without the change\n");
    await git(primary, "add", "new.txt");
    await commit(primary, "Line one (#1)");
    await publish(primary, bare, fork);
    expect((await verify(primary, bare, { files: lines })()).record)
      .toMatchObject({ outcome: "mismatch", mismatched: [{ path: "lines.txt", expected: "content" }] });
  });
});

test("an open pull request gives not-merged without reading it further", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree } = await fixture(primary, directory);
    await change(tree);
    const { code, record, asked } = await verify(primary, bare, { state: "open" })();
    expect(code).toBe(0);
    expect(record).toEqual({ schemaVersion: 1, outcome: "not-merged", mismatched: [], diagnostic: null,
      pullRequest: { number: 1, url: "https://github.com/acme/widgets/pull/1", mergeCommit: null } });
    expect(asked).toHaveLength(1);
  });
});

test("no pull request, or one closed without merging, gives not-merged", async () => {
  await withRepository(async (primary, directory) => {
    const { bare } = await fixture(primary, directory);
    expect((await verify(primary, bare, null)()).record).toMatchObject({ outcome: "not-merged", pullRequest: null });
    expect((await verify(primary, bare, { merged: false })()).record)
      .toMatchObject({ outcome: "not-merged", pullRequest: { number: 1, mergeCommit: null } });
  });
});

test("a file list shorter than the pull request's changed files fails", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await git(primary, ...identity, "merge", "-q", "--no-ff", "-m", "Merge", "feature");
    await publish(primary, bare, fork);
    const { code, record } = await verify(primary, bare, { files: changed, changedFiles: 3 })();
    expect(code).toBe(1);
    expect(record).toMatchObject({ outcome: "failed", pullRequest: { number: 1 }, diagnostic: expect.stringContaining("different number of files") });
  });
});

test("a fetch failure fails and changes no ref", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await git(primary, ...identity, "merge", "-q", "--no-ff", "-m", "Merge", "feature");
    await publish(primary, bare, fork);
    const before = await refs(primary);
    await git(bare, "update-ref", "-d", "refs/pull/1/head");
    const { code, record } = await verify(primary, bare, { files: changed })();
    expect(code).toBe(1);
    expect(record).toMatchObject({ outcome: "failed", diagnostic: expect.stringContaining("Fetching the pull request's merge commit") });
    expect(JSON.stringify(record)).not.toContain("token-secret");
    expect(await refs(primary)).toEqual(before);
  });
});

test("a missing or invalid bot fails before any GitHub request", async () => {
  await withRepository(async (primary, directory) => {
    const { bare } = await fixture(primary, directory);
    const missing = await verify(primary, bare, null)("nobody");
    expect(missing).toMatchObject({ code: 1, asked: [], record: { outcome: "failed", diagnostic: "No bot file .timber/bots/nobody.md." } });
    await writeFile(join(primary, ".timber", "bots", "broken.md"), "---\nlevel: start\n---\nx\n");
    const broken = await verify(primary, bare, null)("broken");
    expect(broken).toMatchObject({ code: 1, asked: [], record: { outcome: "failed", diagnostic: expect.stringContaining("The bot file is invalid") } });
    await writeFile(join(primary, ".timber", "bots", "asker.md"), "---\nslack:\n  mode: answer\n  callers: [U012ABCDE]\n---\nAnswer.\n");
    const asker = await verify(primary, bare, null)("asker");
    expect(asker).toMatchObject({ code: 1, asked: [], record: { outcome: "failed", diagnostic: "asker is an answer bot; it makes no pull request." } });
    await writeFile(join(primary, ".timber", "bots", "watcher.md"), "---\nslack:\n  mode: watch\nwatch:\n  timezone: UTC\n  files: [check.ts]\n  jobs:\n    hourly: { cron: \"0 * * * *\", run: [date], post: [owner] }\n---\n");
    const refs = await git(primary, "for-each-ref");
    const watcher = await verify(primary, bare, null)("watcher");
    expect(watcher).toMatchObject({ code: 1, asked: [], record: { outcome: "failed", diagnostic: "watcher is a watch bot; it makes no pull request." } });
    expect(await git(primary, "for-each-ref")).toBe(refs);
  });
});

test("an unknown worktree or a remote off github.com and bitbucket.org fails", async () => {
  await withRepository(async (primary, directory) => {
    const { bare } = await fixture(primary, directory);
    expect((await verify(primary, bare, null)("fixer", join(directory, "nowhere"))).record)
      .toMatchObject({ outcome: "failed", diagnostic: expect.stringContaining("No registered worktree") });
    const elsewhere = await verify(primary, bare, null, "https://gitlab.com/acme/widgets.git")();
    expect(elsewhere).toMatchObject({ code: 1, asked: [],
      record: { outcome: "failed", diagnostic: expect.stringContaining("not a github.com or bitbucket.org repository") } });
  });
});

test("verify takes exactly a name and a worktree", async () => {
  const context: CommandContext = { cwd: "/", io: { stdout() {}, stderr() {} } };
  await expect(runAppBot("verify", ["fixer"], context)).rejects.toThrow("Use __app-bot verify <name> <worktree-path>.");
});

test("an edit lost where the base renamed the file stays a mismatch; a merge that followed the rename verifies", async () => {
  for (const kept of [false, true]) {
    await withRepository(async (primary, directory) => {
      const { bare, tree, fork } = await fixture(primary, directory);
      await writeFile(join(tree, "lines.txt"), LINES.replace("one", "ONE"));
      await git(tree, "add", "lines.txt");
      await commit(tree, "line one");
      await git(primary, "mv", "lines.txt", "moved.txt");
      await commit(primary, "move");
      if (kept) await git(primary, "merge", "-q", "--no-ff", "-m", "Merge #1", "feature");
      else {
        await writeFile(join(primary, "unrelated.txt"), "x\n");
        await git(primary, "add", "unrelated.txt");
        await commit(primary, "Squash without the edit (#1)");
      }
      await publish(primary, bare, fork);
      expect((await verify(primary, bare, { files: lines })()).record).toMatchObject(kept
        ? { outcome: "verified", mismatched: [] }
        : { outcome: "mismatch", mismatched: [{ path: "lines.txt", expected: "content" }] });
    });
  }
});

test("a conflicted merge resolved against the pull request stays a mismatch", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await writeFile(join(tree, "lines.txt"), LINES.replace("one", "ONE"));
    await git(tree, "add", "lines.txt");
    await commit(tree, "line one");
    await writeFile(join(primary, "lines.txt"), LINES.replace("one", "Uno"));
    await git(primary, "add", "lines.txt");
    await commit(primary, "uno");
    await execa("git", ["merge", "-q", "--no-ff", "feature"], { cwd: primary, reject: false });
    await git(primary, "checkout", "--ours", "lines.txt");
    await git(primary, "add", "lines.txt");
    await commit(primary, "Merge #1, keeping the base");
    await publish(primary, bare, fork);
    expect((await verify(primary, bare, { files: lines })()).record)
      .toMatchObject({ outcome: "mismatch", mismatched: [{ path: "lines.txt", expected: "content" }] });
  });
});

test("a custom merge driver in the configuration leaves a behind-base merge a mismatch", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await behindBase(primary, tree);
    await git(primary, "merge", "-q", "--no-ff", "-m", "Merge #1", "feature");
    await publish(primary, bare, fork);
    await git(primary, "config", "merge.keep.driver", "true");
    expect((await verify(primary, bare, { files: lines })()).record).toMatchObject({ outcome: "mismatch" });
  });
});

test("a pull request of more than one page of files verifies", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    const files: File[] = [];
    for (let index = 0; index < 150; index++) {
      await writeFile(join(tree, `file-${index}.txt`), `${index}\n`);
      files.push({ filename: `file-${index}.txt`, status: "added" });
    }
    await git(tree, "add", ".");
    await commit(tree, "many");
    await git(primary, "merge", "-q", "--squash", "feature");
    await commit(primary, "Many (#1)");
    await publish(primary, bare, fork);
    const { record, asked } = await verify(primary, bare, { files })();
    expect(record).toMatchObject({ outcome: "verified" });
    expect(asked.filter(url => url.includes("/files?"))).toHaveLength(2);
  });
});

test("the CLI refuses verify with one operand and prints no record", async () => {
  const run = await execa("bun", [join(import.meta.dir, "..", "src", "index.ts"), "__app-bot", "verify", "--", "fixer"],
    { reject: false, stdin: "ignore", env: { ...process.env, TIMBER_NO_FIRST_USE: "1" } });
  expect(run.exitCode).toBe(1);
  expect(run.stdout).toBe("");
  expect(run.stderr).toContain("Use __app-bot verify <name> <worktree-path>.");
});

test("a base branch deleted after the merge still verifies, and a second run needs no fetch", async () => {
  await withRepository(async (primary, directory) => {
    const { bare, tree, fork } = await fixture(primary, directory);
    await change(tree);
    await git(primary, "merge", "-q", "--squash", "feature");
    await commit(primary, "Change (#1)");
    await publish(primary, bare, fork);
    // The merge stays reachable on another branch, as when a stacked base is merged on and deleted.
    await git(bare, "branch", "later", "trunk");
    const run = verify(primary, bare, { files: changed, base: "stacked" });
    await git(bare, "update-ref", "refs/heads/trunk", fork);
    await git(bare, "symbolic-ref", "HEAD", "refs/heads/later");
    await git(bare, "update-ref", "-d", "refs/heads/trunk");
    expect((await run()).record).toMatchObject({ outcome: "verified" });
    // With both commits now present, a remote that answers nothing changes no answer.
    await git(bare, "update-ref", "-d", "refs/pull/1/head");
    expect((await run()).record).toMatchObject({ outcome: "verified" });
  });
});
