import { expect, test } from "bun:test";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDoneHandler } from "../src/commands/done";
import { loadRepositoryConfig } from "../src/config";
import { cleanupWorktree } from "../src/git/cleanup";
import { resolveOpenTarget } from "../src/git/open-target";
import { discoverRepository } from "../src/git/repository";
import { runNativeCleanup, previewCleanup } from "../src/machine-done";
import { cleanUpReview } from "../src/review/cleanup";
import type { CleanupOptions } from "../src/types";
import { git, withRepository } from "./helpers/git";

const branch = "feature/login";
const review = `refs/timber/reviews/${branch}`;
const fetched = `refs/timber/review-remotes/origin/${branch}`;
/** Neighbours that share a prefix with the branch's refs and must survive. */
const neighbours = ["refs/timber/reviews/feature/other", "refs/timber/review-remotes/origin/feature/other", "refs/timber/reviews/login"];

interface Fixture { primary: string; directory: string; remote: string; path: string; commit: string }

/** A linked worktree on feature/login, integrated into trunk, with a review locally, fetched, and on a bare origin. */
async function withReview(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  await withRepository(async (primary, directory) => {
    await writeFile(join(primary, ".timber.toml"), 'base_branch = "trunk"\n');
    const remote = join(directory, "origin.git");
    await git(directory, "init", "-q", "--bare", "-b", "trunk", remote);
    await git(primary, "remote", "add", "origin", remote);
    const path = join(directory, "login");
    await git(primary, "worktree", "add", "-b", branch, path);
    const tree = await git(primary, "rev-parse", "HEAD^{tree}");
    const commit = await git(primary, "-c", "user.name=Timber", "-c", "user.email=t@example.invalid", "commit-tree", tree, "-m", "review");
    for (const ref of [review, fetched, ...neighbours]) await git(primary, "update-ref", ref, commit);
    await git(primary, "push", "-q", "origin", `${commit}:${review}`, `${commit}:${neighbours[0]}`);
    await run({ primary, directory, remote, path, commit });
  });
}

async function done(cwd: string, options: Partial<CleanupOptions> = {}, input = branch) {
  const stdout: string[] = [];
  const handler = createDoneHandler({
    discoverRepository, loadConfig: repository => loadRepositoryConfig(repository, {}), resolveOpenTarget, cleanupWorktree,
    cleanUpReview,
  });
  let error: Error | null = null;
  try {
    await handler(input, { keepBranch: false, discardIgnored: true, ...options },
      { cwd, io: { stdout: text => { stdout.push(text); }, stderr: () => {} } });
  } catch (caught) { error = caught as Error; }
  return { stdout: stdout.join(""), error };
}

const localRefs = (cwd: string) => git(cwd, "for-each-ref", "--format=%(refname)", "refs/timber");
const remoteRefs = (remote: string) => git(remote, "for-each-ref", "--format=%(refname)", "refs/timber");
const branchGone = async (primary: string) => expect(await git(primary, "branch", "--list", branch)).toBe("");

async function refusingHook(remote: string): Promise<void> {
  const hook = join(remote, "hooks", "pre-receive");
  await writeFile(hook, "#!/bin/sh\necho 'reviews are frozen' >&2\nexit 1\n");
  await chmod(hook, 0o755);
}

test("done deletes the branch's local review refs, slashes included, and keeps the remote review by default", async () => {
  await withReview(async ({ primary, remote, commit }) => {
    const { stdout, error } = await done(primary);
    expect(error).toBeNull();
    await branchGone(primary);
    expect((await localRefs(primary)).split("\n").sort()).toEqual([...neighbours].sort());
    expect(await remoteRefs(remote)).toContain(review);
    expect(stdout).toContain(`Deleted local review ref ${review} (was ${commit})\n`);
    expect(stdout).toContain(`Deleted local review ref ${fetched} (was ${commit})\n`);
    expect(stdout).toContain(`Kept any review ${review} on origin; to delete it and every reviewer's decisions for everyone, run git push origin :${review}\n`);
  });
});

test("done --keep-branch keeps every review ref", async () => {
  await withReview(async ({ primary, remote }) => {
    const before = await localRefs(primary);
    const { stdout, error } = await done(primary, { keepBranch: true });
    expect(error).toBeNull();
    expect(await localRefs(primary)).toBe(before);
    expect(await remoteRefs(remote)).toContain(review);
    expect(stdout).not.toContain("review");
  });
});

test("done --keep-branch --delete-review is refused before anything is removed", async () => {
  await withReview(async ({ primary, path }) => {
    const { error } = await done(primary, { keepBranch: true, deleteReview: true });
    expect(error?.message).toContain("Cannot combine --keep-branch and --delete-review");
    expect(await git(primary, "worktree", "list", "--porcelain")).toContain(path);
  });
});

test("done --delete-review without a review remote is refused before anything is removed", async () => {
  await withReview(async ({ primary, path }) => {
    await git(primary, "remote", "rename", "origin", "first");
    await git(primary, "remote", "add", "second", join(path, "..", "origin.git"));
    const { error } = await done(primary, { deleteReview: true });
    expect(error?.message).toContain("--delete-review needs a review remote");
    expect(await git(primary, "worktree", "list", "--porcelain")).toContain(path);
    expect(await localRefs(primary)).toContain(review);
  });
});

test("done --delete-review deletes the remote review and leaves other branches' reviews", async () => {
  await withReview(async ({ primary, remote }) => {
    const { stdout, error } = await done(primary, { deleteReview: true });
    expect(error).toBeNull();
    await branchGone(primary);
    expect(await remoteRefs(remote)).toBe(neighbours[0]!);
    expect(await localRefs(primary)).not.toContain(review);
    expect(stdout).toContain(`Deleted the review ${review} and every reviewer's decisions on origin\n`);
    expect(stdout).not.toContain("Kept any review");
  });
});

test("done --delete-review succeeds when the remote has no review for the branch", async () => {
  await withReview(async ({ primary, remote }) => {
    await git(remote, "update-ref", "-d", review);
    const { stdout, error } = await done(primary, { deleteReview: true });
    expect(error).toBeNull();
    expect(stdout).toContain(`origin has no review ${review}; nothing to delete there\n`);
  });
});

test.each(["offline", "refused"])("a %s remote deletion keeps the local cleanup and fails naming the ref", async kind => {
  await withReview(async ({ primary, directory, remote }) => {
    if (kind === "offline") await git(primary, "remote", "set-url", "origin", join(directory, "gone.git"));
    else await refusingHook(remote);
    const { stdout, error } = await done(primary, { deleteReview: true });
    await branchGone(primary);
    expect(await localRefs(primary)).not.toContain(review);
    expect(stdout).toContain("Deleted local branch feature/login\n");
    expect(error?.message).toContain(`The review ${review} was not deleted on origin: `);
    expect(error?.message).toContain(`Delete it with git push origin :${review}`);
    if (kind === "refused") expect(error?.message).toContain("pre-receive hook declined");
    expect(await remoteRefs(remote)).toContain(review);
  });
});

test("a remote that needs a sign-in fails the remote deletion with a sign-in reason", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1",
    fetch: () => new Response("sign in", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="test"' } }) });
  try {
    await withReview(async ({ primary }) => {
      await git(primary, "remote", "set-url", "origin", `http://127.0.0.1:${server.port}/private.git`);
      const { error } = await done(primary, { deleteReview: true });
      await branchGone(primary);
      expect(error?.message).toContain("needs a sign-in");
    });
  } finally {
    await server.stop(true);
  }
});

test("a branch without a review is a no-op", async () => {
  await withRepository(async primary => {
    await writeFile(join(primary, ".timber.toml"), 'base_branch = "trunk"\n');
    const path = join(primary, "..", "plain");
    await git(primary, "worktree", "add", "-b", "plain", path);
    const { stdout, error } = await done(primary, {}, "plain");
    expect(error).toBeNull();
    expect(stdout).not.toContain("review");
  });
});

test("the machine done record reports deleted review refs and the remote outcome", async () => {
  await withReview(async ({ primary, directory, remote, path, commit }) => {
    await refusingHook(remote);
    const approval = join(directory, "approval.json");
    await writeFile(approval, JSON.stringify(await previewCleanup(primary, path, { keepBranch: false, discardIgnored: true, deleteReview: true })));
    const resultFile = join(directory, "result.json");
    await expect(runNativeCleanup("apply", path, { approvalFile: approval, resultFile },
      { cwd: primary, io: { stdout: () => {}, stderr: () => {} } })).rejects.toThrow("review refs were left behind");
    const record = JSON.parse(await readFile(resultFile, "utf8"));
    expect(record).toMatchObject({ command: "done", outcome: "failed", exitCode: 1, reviewCleanup: {
      branch, retainedRefs: [], failed: true,
      remote: { name: "origin", ref: review, outcome: "failed" },
    } });
    expect(record.reviewCleanup.deletedRefs).toEqual(expect.arrayContaining([{ ref: review, commit }, { ref: fetched, commit }]));
    expect(record.reviewCleanup.remote.diagnostic).toContain("pre-receive hook declined");
    await branchGone(primary);
  });
});

test("a machine preview binds --delete-review into the approval and keeps the default record kept", async () => {
  await withReview(async ({ primary, directory, path }) => {
    const preview = await previewCleanup(primary, path, { keepBranch: false, discardIgnored: true });
    const withDelete = await previewCleanup(primary, path, { keepBranch: false, discardIgnored: true, deleteReview: true });
    expect(withDelete.snapshot).not.toBe(preview.snapshot);
    await expect(previewCleanup(primary, path, { keepBranch: true, discardIgnored: true, deleteReview: true })).rejects.toThrow("Cannot combine");
    const approval = join(directory, "approval.json");
    await writeFile(approval, JSON.stringify(preview));
    const resultFile = join(directory, "result.json");
    expect(await runNativeCleanup("apply", path, { approvalFile: approval, resultFile },
      { cwd: primary, io: { stdout: () => {}, stderr: () => {} } })).toBe(0);
    const record = JSON.parse(await readFile(resultFile, "utf8"));
    expect(record).toMatchObject({ outcome: "succeeded", reviewCleanup: { failed: false,
      remote: { name: "origin", ref: review, outcome: "kept", diagnostic: null } } });
  });
});

test("fetched copies of every configured remote are deleted, slashed remote names included", async () => {
  await withReview(async ({ primary, directory, commit }) => {
    await git(primary, "remote", "add", "team/fork", join(directory, "fork.git"));
    const forkCopy = `refs/timber/review-remotes/team/fork/${branch}`;
    await git(primary, "update-ref", forkCopy, commit);
    const { stdout, error } = await done(primary);
    expect(error).toBeNull();
    expect(await localRefs(primary)).not.toContain(forkCopy);
    expect(stdout).toContain(`Deleted local review ref ${forkCopy} (was ${commit})\n`);
  });
});

test("a local review ref that cannot be deleted fails after cleanup, naming the command", async () => {
  await withReview(async ({ primary }) => {
    const lock = join(primary, ".git", `${review}.lock`);
    await writeFile(lock, "");
    const { stdout, error } = await done(primary);
    await branchGone(primary);
    expect(stdout).toContain(`Deleted local review ref ${fetched}`);
    expect(error?.message).toContain(`Could not delete local review ref ${review}: `);
    expect(error?.message).toContain(`Delete it with git update-ref -d ${review}`);
    expect(await localRefs(primary)).toContain(review);
  });
});

test("--delete-review on a detached worktree is refused before anything is removed", async () => {
  await withReview(async ({ primary, directory }) => {
    const detached = join(directory, "detached");
    await git(primary, "worktree", "add", "--detach", detached, "HEAD");
    const { error } = await done(primary, { deleteReview: true }, detached);
    expect(error?.message).toContain("detached HEAD");
    expect(await git(primary, "worktree", "list", "--porcelain")).toContain(detached);
    await expect(previewCleanup(primary, detached, { keepBranch: false, discardIgnored: true, deleteReview: true })).rejects.toThrow("detached HEAD");
  });
});

test("--delete-review pushes unsigned, so push.gpgSign does not break the deletion", async () => {
  await withReview(async ({ primary, remote }) => {
    await git(primary, "config", "push.gpgSign", "true");
    const { error } = await done(primary, { deleteReview: true });
    expect(error).toBeNull();
    expect(await remoteRefs(remote)).not.toContain(review);
  });
});

test("an approved machine --delete-review names its target in the preview and deletes the remote review", async () => {
  await withReview(async ({ primary, directory, remote, path }) => {
    const preview = await previewCleanup(primary, path, { keepBranch: false, discardIgnored: true, deleteReview: true });
    expect(preview.review).toEqual({ remote: "origin", ref: review });
    const approval = join(directory, "approval.json");
    await writeFile(approval, JSON.stringify(preview));
    const resultFile = join(directory, "result.json");
    expect(await runNativeCleanup("apply", path, { approvalFile: approval, resultFile },
      { cwd: primary, io: { stdout: () => {}, stderr: () => {} } })).toBe(0);
    expect(JSON.parse(await readFile(resultFile, "utf8"))).toMatchObject({ outcome: "succeeded",
      reviewCleanup: { failed: false, remote: { name: "origin", ref: review, outcome: "deleted", diagnostic: null } } });
    expect(await remoteRefs(remote)).not.toContain(review);
    await expect(runNativeCleanup("apply", path, { approvalFile: approval, resultFile: join(directory, "again.json"), deleteReview: true },
      { cwd: primary, io: { stdout: () => {}, stderr: () => {} } })).rejects.toThrow("settings come from the approved preview");
  });
});
