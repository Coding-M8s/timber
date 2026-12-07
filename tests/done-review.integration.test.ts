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
import { listBranches } from "../src/git/branches";
import type { ReviewAuthorshipReader } from "../src/review/authorship";
import { git, withRepository } from "./helpers/git";
import { bitbucketPr, fakeAuthorship, fakeBitbucketAuthorship, pr } from "./helpers/github-pr";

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

async function done(cwd: string, options: Partial<CleanupOptions> = {}, input = branch, read: ReviewAuthorshipReader = fakeAuthorship({})) {
  const stdout: string[] = [];
  const handler = createDoneHandler({
    discoverRepository, loadConfig: repository => loadRepositoryConfig(repository, {}), resolveOpenTarget, cleanupWorktree,
    cleanUpReview, listBranches, readReviewAuthorship: read,
  });
  let error: Error | null = null;
  try {
    await handler(input, { keepBranch: false, discardIgnored: true, ...options },
      { cwd, io: { stdout: text => { stdout.push(text); }, stderr: () => {} } });
  } catch (caught) { error = caught as Error; }
  return { stdout: stdout.join(""), error };
}

/** Authorship that must never be read: the case under test settles without GitHub. */
const failing: ReviewAuthorshipReader = async () => { throw new Error("must not read pull requests"); };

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
    expect(stdout).toContain(`Kept the review ${review} on origin: no pull request from ${branch} was found.`
      + ` To delete it and every reviewer's decisions for everyone, run git push origin :${review}\n`);
  });
});

test("done --keep-branch keeps every review ref and says why", async () => {
  await withReview(async ({ primary, remote }) => {
    const before = await localRefs(primary);
    const { stdout, error } = await done(primary, { keepBranch: true }, branch, failing);
    expect(error).toBeNull();
    expect(await localRefs(primary)).toBe(before);
    expect(await remoteRefs(remote)).toContain(review);
    expect(stdout).toContain(`Kept the review ${review} on origin and its local refs: the local branch was kept.`);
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
    expect(stdout).not.toContain("Kept the review");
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

const ignore = { stdout: () => {}, stderr: () => {} };

test("the machine done record reports deleted review refs and the remote outcome", async () => {
  await withReview(async ({ primary, directory, remote, path, commit }) => {
    await refusingHook(remote);
    const approval = join(directory, "approval.json");
    await writeFile(approval, JSON.stringify(await previewCleanup(primary, path, { keepBranch: false, discardIgnored: true, deleteReview: true })));
    const resultFile = join(directory, "result.json");
    await expect(runNativeCleanup("apply", path, { approvalFile: approval, resultFile },
      { cwd: primary, io: ignore }, fakeAuthorship({}))).rejects.toThrow("review refs were left behind");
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
      { cwd: primary, io: ignore }, fakeAuthorship({}))).toBe(0);
    const record = JSON.parse(await readFile(resultFile, "utf8"));
    expect(record).toMatchObject({ outcome: "succeeded", reviewCleanup: { failed: false,
      remote: { name: "origin", ref: review, outcome: "kept", reason: "no-pull-request", diagnostic: null } } });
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
    expect(preview.review).toEqual({ remote: "origin", ref: review, when: "always" });
    const approval = join(directory, "approval.json");
    await writeFile(approval, JSON.stringify(preview));
    const resultFile = join(directory, "result.json");
    expect(await runNativeCleanup("apply", path, { approvalFile: approval, resultFile },
      { cwd: primary, io: ignore }, fakeAuthorship({}))).toBe(0);
    expect(JSON.parse(await readFile(resultFile, "utf8"))).toMatchObject({ outcome: "succeeded",
      reviewCleanup: { failed: false, remote: { name: "origin", ref: review, outcome: "deleted-requested", diagnostic: null } } });
    expect(await remoteRefs(remote)).not.toContain(review);
    await expect(runNativeCleanup("apply", path, { approvalFile: approval, resultFile: join(directory, "again.json"), deleteReview: true },
      { cwd: primary, io: ignore }, fakeAuthorship({}))).rejects.toThrow("settings come from the approved preview");
  });
});

/** The branch's last commit, which a merged pull request must have merged for the default deletion. */
const tipOf = (primary: string) => git(primary, "rev-parse", branch);
const mine = (number: number, tip: string, extra: Record<string, unknown> = {}) =>
  pr(number, branch, { state: "MERGED", viewerDidAuthor: true, headRefOid: tip, ...extra });
const deleting = (number: number) =>
  `PR #${number} merged and you are its author: deleting the remote review and every reviewer's decisions for everyone.\n`;

test("done deletes the remote review when the signed-in author's pull request merged the branch's last commit", async () => {
  await withReview(async ({ primary, remote }) => {
    const { stdout, error } = await done(primary, {}, branch, fakeAuthorship({ [branch]: [mine(7, await tipOf(primary))] }));
    expect(error).toBeNull();
    await branchGone(primary);
    expect(await remoteRefs(remote)).toBe(neighbours[0]!);
    expect(stdout).toContain(deleting(7));
    expect(stdout).toContain(`Deleted the review ${review} and every reviewer's decisions on origin\n`);
  });
});

test.each([
  ["not-author", { viewerDidAuthor: false }, "pull request #7 was opened by someone else, so only its author can delete the review."],
  ["open", { state: "OPEN" }, "pull request #7 is open."],
  ["closed", { state: "CLOSED" }, "pull request #7 is closed without merging."],
  ["different-commit", { headRefOid: "f".repeat(40) }, "pull request #7 merged a different commit than the deleted branch's last commit."],
])("done keeps the remote review when the pull request is %s, and says why", async (_name, extra, reason) => {
  await withReview(async ({ primary, remote }) => {
    const { stdout, error } = await done(primary, {}, branch, fakeAuthorship({ [branch]: [mine(7, await tipOf(primary), extra)] }));
    expect(error).toBeNull();
    await branchGone(primary);
    expect(await remoteRefs(remote)).toContain(review);
    expect(stdout).toContain(`Kept the review ${review} on origin: ${reason}`);
    expect(stdout).not.toContain("you are its author");
  });
});

test("an author's open pull request on a reused branch name wins over the older merged one", async () => {
  await withReview(async ({ primary, remote }) => {
    const tip = await tipOf(primary);
    const read = fakeAuthorship({ [branch]: [mine(9, tip, { state: "OPEN" }), mine(7, tip)] });
    const { stdout } = await done(primary, {}, branch, read);
    expect(await remoteRefs(remote)).toContain(review);
    expect(stdout).toContain("pull request #9 is open.");
  });
});

test("--keep-review and delete_review_after_merge = false keep the review with no GitHub request; --delete-review still deletes", async () => {
  await withReview(async ({ primary, remote }) => {
    const { stdout, error } = await done(primary, { keepReview: true }, branch, failing);
    expect(error).toBeNull();
    await branchGone(primary);
    expect(await remoteRefs(remote)).toContain(review);
    expect(stdout).toContain(`Kept the review ${review} on origin: --keep-review was given. To delete it and every reviewer's decisions for everyone, run timber review delete --branch ${branch}\n`);
  });
  await withReview(async ({ primary, remote }) => {
    await writeFile(join(primary, ".timber.toml"), 'base_branch = "trunk"\ndelete_review_after_merge = false\n');
    const { stdout, error } = await done(primary, {}, branch, failing);
    expect(error).toBeNull();
    expect(await remoteRefs(remote)).toContain(review);
    expect(stdout).toContain("delete_review_after_merge is false.");
  });
  await withReview(async ({ primary, remote }) => {
    await writeFile(join(primary, ".timber.toml"), 'base_branch = "trunk"\ndelete_review_after_merge = false\n');
    const { error } = await done(primary, { deleteReview: true }, branch, failing);
    expect(error).toBeNull();
    expect(await remoteRefs(remote)).toBe(neighbours[0]!);
  });
});

test("--keep-review with --delete-review is refused before anything is removed", async () => {
  await withReview(async ({ primary, path }) => {
    const { error } = await done(primary, { keepReview: true, deleteReview: true });
    expect(error?.message).toContain("Cannot combine --keep-review and --delete-review");
    expect(await git(primary, "worktree", "list", "--porcelain")).toContain(path);
  });
});

test.each([
  ["offline", { fetch: async () => { throw new TypeError("network down"); } }, "Cannot reach GitHub"],
  ["sign-in needed", { token: async () => { throw new Error("no login"); } }, "No usable GitHub login"],
] as const)("done succeeds and keeps the review when GitHub is %s", async (_name, runtime, reason) => {
  await withReview(async ({ primary, remote }) => {
    const { stdout, error } = await done(primary, {}, branch, fakeAuthorship({}, runtime));
    expect(error).toBeNull();
    await branchGone(primary);
    expect(await remoteRefs(remote)).toContain(review);
    expect(stdout).toContain(`Kept the review ${review} on origin: ${reason}`);
  });
});

test("done succeeds and keeps the review when the review remote is on neither GitHub nor Bitbucket", async () => {
  await withReview(async ({ primary, remote }) => {
    const { stdout, error } = await done(primary, {}, branch, fakeAuthorship({}, {}, true));
    expect(error).toBeNull();
    expect(await remoteRefs(remote)).toContain(review);
    expect(stdout).toContain(`Kept the review ${review} on origin: The review remote "origin" is on neither github.com nor bitbucket.org`);
  });
});

test("done keeps the review when the Git remote cannot be read, and prints nothing about it without a local review", async () => {
  await withReview(async ({ primary, directory }) => {
    await git(primary, "remote", "set-url", "origin", join(directory, "gone.git"));
    const { stdout, error } = await done(primary, {}, branch, failing);
    expect(error).toBeNull();
    expect(stdout).toContain(`Kept the review ${review} on origin: Could not read the remote "origin"`);
  });
  await withReview(async ({ primary, directory }) => {
    for (const ref of [review, fetched]) await git(primary, "update-ref", "-d", ref);
    await git(primary, "remote", "set-url", "origin", join(directory, "gone.git"));
    const { stdout, error } = await done(primary, {}, branch, failing);
    expect(error).toBeNull();
    expect(stdout).not.toContain("review");
  });
});

test("a branch with no review on the remote makes no GitHub request and prints nothing about it", async () => {
  await withReview(async ({ primary, remote }) => {
    await git(remote, "update-ref", "-d", review);
    for (const ref of [review, fetched]) await git(primary, "update-ref", "-d", ref);
    const { stdout, error } = await done(primary, {}, branch, failing);
    expect(error).toBeNull();
    expect(stdout).not.toContain("review");
  });
});

test("a merged author's deletion the remote refuses fails naming the ref; one needing a sign-in keeps the review", async () => {
  await withReview(async ({ primary, remote }) => {
    await refusingHook(remote);
    const { stdout, error } = await done(primary, {}, branch, fakeAuthorship({ [branch]: [mine(7, await tipOf(primary))] }));
    await branchGone(primary);
    expect(stdout).toContain(deleting(7));
    expect(error?.message).toContain(`The review ${review} was not deleted on origin: `);
    expect(error?.message).toContain(`Delete it with git push origin :${review}`);
    expect(await remoteRefs(remote)).toContain(review);
  });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1",
    fetch: () => new Response("sign in", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="test"' } }) });
  try {
    await withReview(async ({ primary, remote }) => {
      // Reading works without a sign-in; only the push asks for one.
      await git(primary, "remote", "set-url", "--push", "origin", `http://127.0.0.1:${server.port}/private.git`);
      const { stdout, error } = await done(primary, {}, branch, fakeAuthorship({ [branch]: [mine(7, await tipOf(primary))] }));
      expect(error).toBeNull();
      expect(stdout).toContain(`Kept the review ${review} on origin: The remote "origin" needs a sign-in`);
      expect(await remoteRefs(remote)).toContain(review);
    });
  } finally {
    await server.stop(true);
  }
});

test("a machine preview names the review the default may delete, and the record reports deleted-merged-author", async () => {
  await withReview(async ({ primary, directory, remote, path }) => {
    const preview = await previewCleanup(primary, path, { keepBranch: false, discardIgnored: true });
    expect(preview.review).toEqual({ remote: "origin", ref: review, when: "merged-author" });
    expect((await previewCleanup(primary, path, { keepBranch: false, discardIgnored: true, keepReview: true })).review).toBeNull();
    const approval = join(directory, "approval.json");
    await writeFile(approval, JSON.stringify(preview));
    const resultFile = join(directory, "result.json");
    const stdout: string[] = [];
    expect(await runNativeCleanup("apply", path, { approvalFile: approval, resultFile },
      { cwd: primary, io: { stdout: text => { stdout.push(text); }, stderr: () => {} } },
      fakeAuthorship({ [branch]: [mine(7, await tipOf(primary))] }))).toBe(0);
    expect(stdout.join("")).toContain(deleting(7));
    expect(JSON.parse(await readFile(resultFile, "utf8"))).toMatchObject({ outcome: "succeeded", reviewCleanup: { failed: false,
      remote: { name: "origin", ref: review, outcome: "deleted-merged-author", reason: null,
        pullRequest: { number: 7, url: "https://github.com/acme/widgets/pull/7", state: "merged" } } } });
    expect(await remoteRefs(remote)).toBe(neighbours[0]!);
  });
});

test("a merged head that Git knows descends from the deleted tip still counts as the author's merge", async () => {
  await withReview(async ({ primary, remote }) => {
    const tip = await tipOf(primary);
    const tree = await git(primary, "rev-parse", `${tip}^{tree}`);
    // A suggestion commit made on GitHub, fetched but never pulled into the branch.
    const head = await git(primary, "-c", "user.name=Timber", "-c", "user.email=t@example.invalid", "commit-tree", tree, "-p", tip, "-m", "suggestion");
    const { stdout, error } = await done(primary, {}, branch, fakeAuthorship({ [branch]: [mine(7, head)] }));
    expect(error).toBeNull();
    expect(stdout).toContain(deleting(7));
    expect(await remoteRefs(remote)).toBe(neighbours[0]!);
  });
});

test("on Bitbucket, done deletes the remote review when the signed-in account opened the merged pull request of the last commit", async () => {
  await withReview(async ({ primary, remote }) => {
    const paths: string[] = [];
    const read = fakeBitbucketAuthorship([bitbucketPr(7, branch, await tipOf(primary))], undefined, paths);
    const { stdout, error } = await done(primary, {}, branch, read);
    expect(error).toBeNull();
    await branchGone(primary);
    expect(await remoteRefs(remote)).toBe(neighbours[0]!);
    expect(stdout).toContain(deleting(7));
    expect(paths).toContain("/2.0/user");
  });
});

test("on Bitbucket, an abbreviated head hash of the last commit counts, without the head being fetched", async () => {
  await withReview(async ({ primary, remote }) => {
    const tip = await tipOf(primary);
    const { stdout, error } = await done(primary, {}, branch, fakeBitbucketAuthorship([bitbucketPr(7, branch, tip.slice(0, 12))]));
    expect(error).toBeNull();
    expect(stdout).toContain(deleting(7));
    expect(await remoteRefs(remote)).toBe(neighbours[0]!);
  });
  await withReview(async ({ primary, remote }) => {
    // A branch named like the abbreviated hash must not stand in for the commit.
    const tip = await tipOf(primary);
    const other = "abcdef012345";
    await git(primary, "branch", other, "trunk");
    const { stdout } = await done(primary, {}, branch, fakeBitbucketAuthorship([bitbucketPr(7, branch, other)]));
    expect(stdout).toContain("pull request #7 merged a different commit than the deleted branch's last commit.");
    expect(await remoteRefs(remote)).toContain(review);
    expect(tip.startsWith(other)).toBe(false);
  });
});

test("on Bitbucket, a teammate's merged pull request keeps the review with the reason GitHub gives", async () => {
  await withReview(async ({ primary, remote }) => {
    const read = fakeBitbucketAuthorship([bitbucketPr(7, branch, await tipOf(primary), { author: { account_id: "557058:teammate" } })]);
    const { stdout, error } = await done(primary, {}, branch, read);
    expect(error).toBeNull();
    expect(await remoteRefs(remote)).toContain(review);
    expect(stdout).toContain(`Kept the review ${review} on origin: pull request #7 was opened by someone else, so only its author can delete the review.`);
  });
});

test("on Bitbucket, a token that cannot read the account keeps the review and names the missing scope", async () => {
  await withReview(async ({ primary, remote }) => {
    const { stdout, error } = await done(primary, {}, branch, fakeBitbucketAuthorship([bitbucketPr(7, branch, await tipOf(primary))], 403));
    expect(error).toBeNull();
    expect(await remoteRefs(remote)).toContain(review);
    expect(stdout).toContain(`Kept the review ${review} on origin: Who opened the pull request cannot be checked: The Bitbucket API token cannot read your account; give it the read:user:bitbucket scope.`);
  });
});

test("on Bitbucket, a branch without a pull request keeps the review without reading the account", async () => {
  await withReview(async ({ primary, remote }) => {
    const paths: string[] = [];
    const { stdout } = await done(primary, {}, branch, fakeBitbucketAuthorship([], 403, paths));
    expect(await remoteRefs(remote)).toContain(review);
    expect(stdout).toContain(`Kept the review ${review} on origin: no pull request from ${branch} was found.`);
    expect(paths).not.toContain("/2.0/user");
  });
});

test("on Bitbucket, an abbreviated head that Git knows descends from the deleted tip counts", async () => {
  await withReview(async ({ primary, remote }) => {
    const tip = await tipOf(primary);
    const tree = await git(primary, "rev-parse", `${tip}^{tree}`);
    const head = await git(primary, "-c", "user.name=Timber", "-c", "user.email=t@example.invalid", "commit-tree", tree, "-p", tip, "-m", "suggestion");
    const { stdout, error } = await done(primary, {}, branch, fakeBitbucketAuthorship([bitbucketPr(7, branch, head.slice(0, 12))]));
    expect(error).toBeNull();
    expect(stdout).toContain(deleting(7));
    expect(await remoteRefs(remote)).toBe(neighbours[0]!);
  });
});

test.each([
  ["a rejected login", 401, undefined, "Bitbucket did not accept the login; check the Atlassian account email and the API token."],
  ["no answer", "hang", 300, "Bitbucket did not answer in time; check connectivity and try again."],
] as const)("on Bitbucket, %s when reading the account keeps the review", async (_name, user, timeoutMs, reason) => {
  await withReview(async ({ primary, remote }) => {
    const read = fakeBitbucketAuthorship([bitbucketPr(7, branch, await tipOf(primary))], user, [], timeoutMs);
    const { stdout, error } = await done(primary, {}, branch, read);
    expect(error).toBeNull();
    expect(await remoteRefs(remote)).toContain(review);
    expect(stdout).toContain(`Kept the review ${review} on origin: ${reason}`);
  });
});
