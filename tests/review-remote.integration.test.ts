import { expect, test } from "bun:test";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { runReviewDelete, runReviewList } from "../src/commands/review";
import { git } from "./helpers/git";
import { bitbucketPr, fakeAuthorship, fakeBitbucketAuthorship, pr } from "./helpers/github-pr";
import { branch, capture, services, withReviewRepositories } from "./helpers/review";

const review = `refs/timber/reviews/${branch}`;
const other = "feature/other";

/** Push a review with `rounds` rounds for `name` from `clone`, keeping a local copy as review commands would. */
async function pushReview(clone: string, name: string, rounds: number): Promise<string> {
  const blob = (await execa("git", ["hash-object", "-w", "--stdin"], { cwd: clone, input: "{}\n" })).stdout;
  const entries = Array.from({ length: rounds }, (_, index) => `100644 blob ${blob}\trounds/${index + 1}/review.json`).join("\n");
  const tree = await writeTree(clone, entries);
  const commit = await git(clone, "-c", "user.name=Timber", "-c", "user.email=t@example.invalid", "commit-tree", tree, "-m", "review");
  await git(clone, "update-ref", `refs/timber/reviews/${name}`, commit);
  await git(clone, "push", "-q", "origin", `${commit}:refs/timber/reviews/${name}`);
  return commit;
}

async function writeTree(clone: string, entries: string): Promise<string> {
  const index = join(clone, ".git", `review-test-index-${Math.random()}`);
  await execa("git", ["update-index", "--add", "--index-info"], { cwd: clone, input: entries + "\n", env: { GIT_INDEX_FILE: index } });
  return (await execa("git", ["write-tree"], { cwd: clone, env: { GIT_INDEX_FILE: index } })).stdout;
}

const remoteRefs = (remote: string) => git(remote, "for-each-ref", "--format=%(refname)", "refs/timber");
const localRefs = (clone: string) => git(clone, "for-each-ref", "--format=%(refname)", "refs/timber");
const merged = (number: number, extra: Record<string, unknown> = {}) => pr(number, branch, { state: "MERGED", viewerDidAuthor: true, ...extra });

test("review list --json reports each review's rounds, pull request state and viewerIsAuthor, leaving no fetched copies", async () => {
  await withReviewRepositories(async ({ a, b }) => {
    const commit = await pushReview(a, branch, 2);
    await pushReview(a, other, 1);
    const run = capture(b);
    const read = fakeAuthorship({ [branch]: [merged(7)], [other]: [pr(8, other, { author: { login: "bob" } })] });
    expect(await runReviewList({ json: true }, run.context, services(undefined, read))).toBe(0);
    const record = JSON.parse(run.stdout.join(""));
    expect(record).toEqual({ schemaVersion: 1, remote: "origin", pullRequests: { outcome: "read", reason: null, diagnostic: null }, reviews: [
      { branch, ref: review, commit, rounds: 2, viewerIsAuthor: true,
        pullRequest: { number: 7, url: "https://github.com/acme/widgets/pull/7", state: "merged", author: "alice" } },
      { branch: other, ref: `refs/timber/reviews/${other}`, commit: expect.any(String), rounds: 1, viewerIsAuthor: false,
        pullRequest: { number: 8, url: "https://github.com/acme/widgets/pull/8", state: "open", author: "bob" } },
    ] });
    expect(await localRefs(b)).toBe("");
  });
});

test("review list still lists reviews when pull requests cannot be read, and prints a line per review", async () => {
  await withReviewRepositories(async ({ a, b }) => {
    await pushReview(a, branch, 1);
    const offline = fakeAuthorship({}, { fetch: async () => { throw new TypeError("network down"); } });
    const json = capture(b);
    expect(await runReviewList({ json: true }, json.context, services(undefined, offline))).toBe(0);
    const record = JSON.parse(json.stdout.join(""));
    expect(record.pullRequests).toMatchObject({ outcome: "failed", reason: "offline" });
    expect(record.reviews).toEqual([expect.objectContaining({ branch, rounds: 1, pullRequest: null, viewerIsAuthor: null })]);
    const human = capture(b);
    expect(await runReviewList({}, human.context, services(undefined, fakeAuthorship({ [branch]: [merged(7)] })))).toBe(0);
    expect(human.stdout.join("")).toBe(`${branch}  1 round  PR #7 merged (yours)\n`);
  });
});

test("review delete --yes by the author deletes the remote and local review refs from a checkout on another branch", async () => {
  await withReviewRepositories(async ({ remote, a }) => {
    await pushReview(a, branch, 1);
    await pushReview(a, other, 1);
    await git(a, "checkout", "-q", "main");
    const run = capture(a);
    expect(await runReviewDelete({ branch, yes: true }, run.context, services(undefined, fakeAuthorship({ [branch]: [merged(7, { state: "OPEN" })] })))).toBe(0);
    expect(await remoteRefs(remote)).toBe(`refs/timber/reviews/${other}`);
    expect(await localRefs(a)).toBe(`refs/timber/reviews/${other}`);
    expect(run.stdout.join("")).toContain(`Deleted the review ${review} and every reviewer's decisions on origin\n`);
  });
});

test("review delete asks to confirm for everyone; No keeps it, and no terminal without --yes refuses", async () => {
  await withReviewRepositories(async ({ remote, a }) => {
    await pushReview(a, branch, 1);
    const read = fakeAuthorship({ [branch]: [merged(7)] });
    const questions: string[] = [];
    const cancel = capture(a);
    cancel.context.choose = async question => { questions.push(question); return "cancel"; };
    expect(await runReviewDelete({}, cancel.context, services(undefined, read))).toBe(0);
    expect(questions[0]).toContain("This deletes every reviewer's decisions for everyone.");
    expect(await remoteRefs(remote)).toBe(review);
    const noTerminal = capture(a);
    expect(await runReviewDelete({ json: true }, noTerminal.context, services(undefined, read))).toBe(1);
    expect(JSON.parse(noTerminal.stdout.join(""))).toMatchObject({ outcome: "refused", reason: "confirmation-needed" });
    expect(await remoteRefs(remote)).toBe(review);
    const yes = capture(a);
    yes.context.choose = async () => "delete";
    expect(await runReviewDelete({}, yes.context, services(undefined, read))).toBe(0);
    expect(await remoteRefs(remote)).toBe("");
  });
});

test.each([
  ["not the author", fakeAuthorship({ [branch]: [merged(7, { viewerDidAuthor: false })] }), "not-author"],
  ["no pull request", fakeAuthorship({}), "no-pull-request"],
  ["offline", fakeAuthorship({}, { fetch: async () => { throw new TypeError("down"); } }), "offline"],
  ["sign-in needed", fakeAuthorship({}, { token: async () => { throw new Error("none"); } }), "sign-in-needed"],
  ["not GitHub", fakeAuthorship({}, {}, true), "not-github"],
] as const)("review delete --yes refuses when %s, exits 1 and leaves the ref", async (_name, read, reason) => {
  await withReviewRepositories(async ({ remote, a }) => {
    const commit = await pushReview(a, branch, 1);
    const json = capture(a);
    expect(await runReviewDelete({ yes: true, json: true }, json.context, services(undefined, read))).toBe(1);
    expect(JSON.parse(json.stdout.join(""))).toMatchObject({ outcome: "refused", reason, ref: review });
    const human = capture(a);
    expect(await runReviewDelete({ yes: true }, human.context, services(undefined, read))).toBe(1);
    expect(human.stderr.join("")).toContain(`The review ${review} on origin was not deleted.`);
    expect(await git(remote, "rev-parse", review)).toBe(commit);
    expect(await localRefs(a)).toBe(review);
  });
});

test("review delete exits 1 naming the ref when the remote refuses the deletion", async () => {
  await withReviewRepositories(async ({ remote, a }) => {
    await pushReview(a, branch, 1);
    const hook = join(remote, "hooks", "pre-receive");
    await writeFile(hook, "#!/bin/sh\necho 'reviews are frozen' >&2\nexit 1\n");
    await chmod(hook, 0o755);
    const run = capture(a);
    expect(await runReviewDelete({ yes: true }, run.context, services(undefined, fakeAuthorship({ [branch]: [merged(7)] })))).toBe(1);
    expect(run.stderr.join("")).toContain(`The review ${review} was not deleted on origin: `);
    expect(await remoteRefs(remote)).toBe(review);
    expect(await localRefs(a)).toBe(review);
  });
});

test("review delete keeps local review refs when the remote has no review, and needs a branch on a detached HEAD", async () => {
  await withReviewRepositories(async ({ remote, a }) => {
    await pushReview(a, branch, 1);
    await git(remote, "update-ref", "-d", review);
    const read = fakeAuthorship({ [branch]: [merged(7)] });
    const run = capture(a);
    expect(await runReviewDelete({ json: true }, run.context, services(undefined, read))).toBe(0);
    expect(JSON.parse(run.stdout.join(""))).toMatchObject({ outcome: "absent", deletedRefs: [] });
    expect(await localRefs(a)).toBe(review);
    await git(a, "checkout", "-q", "--detach");
    await expect(runReviewDelete({ yes: true }, capture(a).context, services(undefined, read))).rejects.toThrow("detached HEAD");
  });
});

test("on Bitbucket, review delete deletes for the pull request's author and refuses anyone else, naming no account ID", async () => {
  await withReviewRepositories(async ({ remote, a }) => {
    const commit = await pushReview(a, branch, 1);
    const teammate = fakeBitbucketAuthorship([bitbucketPr(7, branch, "0".repeat(12), { author: { account_id: "557058:teammate" } })]);
    const refused = capture(a);
    expect(await runReviewDelete({ yes: true, json: true }, refused.context, services(undefined, teammate))).toBe(1);
    const record = JSON.parse(refused.stdout.join(""));
    expect(record).toMatchObject({ outcome: "refused", reason: "not-author",
      pullRequest: { number: 7, url: "https://bitbucket.org/acme/widgets/pull-requests/7", state: "merged", author: "557058:teammate" } });
    expect(record.diagnostic).toBe("Pull request #7 was opened by another account, not the signed-in login; only its author can delete the review.");
    expect(await git(remote, "rev-parse", review)).toBe(commit);
    const scope = capture(a);
    const noScope = fakeBitbucketAuthorship([bitbucketPr(7, branch, "0".repeat(12))], 403);
    expect(await runReviewDelete({ yes: true }, scope.context, services(undefined, noScope))).toBe(1);
    expect(scope.stderr.join("")).toContain("give it the read:user:bitbucket scope.");
    const author = capture(a);
    expect(await runReviewDelete({ yes: true }, author.context, services(undefined, fakeBitbucketAuthorship([bitbucketPr(7, branch, "0".repeat(12))])))).toBe(0);
    expect(await remoteRefs(remote)).toBe("");
    expect(await localRefs(a)).toBe("");
  });
});

test("on Bitbucket, review list marks the signed-in account's pull request as yours", async () => {
  await withReviewRepositories(async ({ a, b }) => {
    await pushReview(a, branch, 1);
    const run = capture(b);
    expect(await runReviewList({}, run.context, services(undefined, fakeBitbucketAuthorship([bitbucketPr(7, branch, "0".repeat(12))])))).toBe(0);
    expect(run.stdout.join("")).toBe(`${branch}  1 round  PR #7 merged (yours)\n`);
  });
});
