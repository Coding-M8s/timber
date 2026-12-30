// `timber merge` on real temporary repositories. Also run by Windows CI, so no Git wrappers or
// assumptions about path separators here.
import { expect, test } from "bun:test";
import { access, appendFile, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git, withRepository } from "./helpers/git";
import { advance, cliWithin, commit, fixture } from "./helpers/rebase";

const cli = cliWithin(60_000);
const scenario = (name: string, run: (context: Awaited<ReturnType<typeof setup>>) => Promise<void>) =>
  test(name, () => withRepository(async (primary, directory) => run(await setup(primary, directory))), 120_000);

async function setup(primary: string, directory: string) {
  const { publisher, target, remote } = await fixture(primary, directory);
  let records = 0;
  /** Run `timber merge` on the target with a result file, and read the record. */
  async function merge(...args: string[]) {
    const output = join(directory, `merge-${records++}.json`);
    const result = await cli(primary, "merge", target, ...args, "--result-file", output);
    return { ...result, record: JSON.parse(await readFile(output, "utf8")) };
  }
  return { primary, directory, publisher, target, remote, merge };
}

const head = (cwd: string) => git(cwd, "rev-parse", "HEAD");
const parents = async (cwd: string) => (await git(cwd, "log", "-1", "--format=%P")).split(" ");
const subject = (cwd: string) => git(cwd, "log", "-1", "--format=%s");
const exists = (path: string) => access(path).then(() => true, () => false);
const gitDir = (target: string) => git(target, "rev-parse", "--absolute-git-dir");
const merging = async (target: string) => exists(join(await gitDir(target), "MERGE_HEAD"));
const savedBase = async (target: string) => {
  const file = join(await gitDir(target), "timber", "base.json");
  return await exists(file) ? JSON.parse(await readFile(file, "utf8")) as { ref?: string; commit?: string } : null;
};
/** Everything a refusal must leave alone. */
const state = async (target: string) => ({
  head: await head(target),
  status: await git(target, "status", "--porcelain", "--ignored"),
  base: await savedBase(target),
});

async function hook(primary: string, name: string, body: string) {
  const path = join(primary, ".git", "hooks", name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

/** A branch and a base that changed the same file differently. */
async function diverge(publisher: string, target: string) {
  const original = await commit(target, "tracked.txt", "branch\n");
  const incoming = await advance(publisher, "tracked.txt", "base\n");
  return { original, incoming };
}

scenario("a diverged branch gets one merge commit and keeps its commit IDs", async ({ primary, publisher, target, remote, merge }) => {
  const first = await commit(target, "first.txt", "first\n");
  const original = await commit(target, "second.txt", "second\n");
  const incoming = await advance(publisher);
  const local = await git(primary, "rev-parse", "refs/heads/main");
  const result = await merge();
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("Merge completed.");
  expect(await parents(target)).toEqual([original, incoming]);
  expect(await git(target, "rev-parse", `${original}^`)).toBe(first);
  expect(await subject(target)).toBe("Merge origin/main into TIM-28-feature");
  expect(await git(remote, "rev-parse", "refs/heads/main")).toBe(incoming);
  expect(await git(primary, "rev-parse", "refs/heads/main")).toBe(local);
  expect(result.record).toMatchObject({ command: "merge", outcome: "succeeded", exitCode: 0, diagnostic: null,
    worktree: { head: original, base: { kind: "assigned", ref: "refs/remotes/origin/main" } },
    merge: { result: "merged", base: "refs/remotes/origin/main", baseCommit: incoming, originalTip: original,
      conflicts: [], baseSaved: true } });
  expect(result.record).not.toHaveProperty("rebase");
});

scenario("a branch with no commits of its own fast-forwards, then reports up to date", async ({ primary, publisher, target, merge }) => {
  await git(primary, "config", "merge.ff", "false");
  const incoming = await advance(publisher);
  const forwarded = await merge();
  expect(forwarded.exitCode).toBe(0);
  expect(forwarded.record.merge.result).toBe("merged");
  expect(await head(target)).toBe(incoming);
  const before = await state(target);
  const again = await merge();
  expect(again.exitCode).toBe(0);
  expect(again.stdout).toContain("Already up to date.");
  expect(again.record.merge).toMatchObject({ result: "up-to-date", originalTip: incoming, baseSaved: true });
  expect(await state(target)).toEqual(before);
});

scenario("local, tag and commit bases merge and name no hash", async ({ primary, publisher, target, merge }) => {
  await commit(target, "feature.txt", "feature\n");
  async function nextBase(name: string) {
    const incoming = await advance(publisher, name);
    await git(primary, "fetch", "origin", "main:main");
    return incoming;
  }
  const local = await nextBase("local.txt");
  const fromLocal = await merge("--base", "refs/heads/main");
  expect(fromLocal.exitCode).toBe(0);
  expect(fromLocal.stderr).toContain("up to date before merging");
  expect((await parents(target))[1]).toBe(local);
  expect(await subject(target)).toBe("Merge main into TIM-28-feature");
  expect(await git(primary, "rev-parse", "refs/heads/main")).toBe(local);

  const tagged = await nextBase("tagged.txt");
  await git(primary, "tag", "v1", tagged);
  expect((await merge("--base", "refs/tags/v1")).exitCode).toBe(0);
  expect((await parents(target))[1]).toBe(tagged);
  expect(await subject(target)).toBe("Merge tag 'v1' into TIM-28-feature");
  expect(await savedBase(target)).toMatchObject({ commit: tagged });

  const pinned = await nextBase("pinned.txt");
  expect((await merge("--base", pinned)).exitCode).toBe(0);
  expect((await parents(target))[1]).toBe(pinned);
  expect(await subject(target)).toBe("Merge pinned commit into TIM-28-feature");
});

scenario("a person's merge configuration does not change the result", async ({ primary, publisher, target, merge }) => {
  // "=" and "." are valid in a branch name and awkward in a configuration key.
  const branch = "TIM-28=feature.x";
  await git(target, "branch", "-m", branch);
  for (const [key, value] of [
    ["merge.ff", "only"], ["merge.autoStash", "true"], ["merge.log", "true"], ["pull.twohead", "ours"],
    [`branch.${branch}.mergeOptions`, "--squash --no-commit --ff-only --edit -s ours -X theirs"],
  ]) await git(primary, "config", key!, value!);
  const original = await commit(target, "feature.txt", "feature\n");
  const incoming = await advance(publisher);
  const result = await merge();
  expect(result.exitCode).toBe(0);
  expect(await parents(target)).toEqual([original, incoming]);
  expect(await git(target, "log", "-1", "--format=%B")).toBe(`Merge origin/main into ${branch}\n`);
  expect(await readFile(join(target, "incoming.txt"), "utf8")).toBe("new base\n");
  expect(await merging(target)).toBe(false);
});

scenario("conflicts leave the merge paused, and git merge --continue finishes it", async ({ publisher, target, merge }) => {
  const { original, incoming } = await diverge(publisher, target);
  const result = await merge();
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("Merge paused with conflicts");
  expect(result.stderr).toContain('"tracked.txt"');
  expect(result.stderr).toContain("merge --continue");
  expect(result.stderr).toContain("merge --abort");
  expect(result.record).toMatchObject({ outcome: "failed", diagnostic: expect.stringContaining("Merge paused"),
    merge: { result: "conflicts", conflicts: ["tracked.txt"], baseCommit: incoming, originalTip: original, baseSaved: true } });
  expect(await merging(target)).toBe(true);
  expect(await head(target)).toBe(original);
  await writeFile(join(target, "tracked.txt"), "resolved\n");
  await git(target, "add", "tracked.txt");
  await git(target, "-c", "core.editor=true", "merge", "--continue");
  expect(await parents(target)).toEqual([original, incoming]);
  expect(await subject(target)).toBe("Merge origin/main into TIM-28-feature");
});

scenario("a paused merge can be aborted, and a recorded resolution is still reported as a conflict", async ({ primary, publisher, target, merge }) => {
  await git(primary, "config", "rerere.enabled", "true");
  await git(primary, "config", "rerere.autoUpdate", "true");
  const { original } = await diverge(publisher, target);
  expect((await merge()).record.merge.result).toBe("conflicts");
  await writeFile(join(target, "tracked.txt"), "resolved\n");
  await git(target, "add", "tracked.txt");
  await git(target, "-c", "core.editor=true", "merge", "--continue");
  await git(target, "reset", "--hard", original);
  const replayed = await merge();
  expect(replayed.record.merge).toMatchObject({ result: "conflicts", conflicts: ["tracked.txt"] });
  await git(target, "merge", "--abort");
  expect(await head(target)).toBe(original);
  expect(await git(target, "status", "--porcelain")).toBe("");
});

scenario("a rejecting hook is a failure, not a conflict", async ({ primary, publisher, target, merge }) => {
  const original = await commit(target, "feature.txt", "feature\n");
  await advance(publisher);
  await hook(primary, "pre-merge-commit", "exit 1");
  const result = await merge();
  expect(result.exitCode).not.toBe(0);
  expect(result.record.merge).toMatchObject({ result: "failed", conflicts: [], baseSaved: false });
  expect(result.stderr).toContain("Fix what stopped the merge");
  expect(result.stderr).not.toContain("Resolve and stage");
  expect(await head(target)).toBe(original);
  await git(target, "merge", "--abort");
  expect(await head(target)).toBe(original);
  expect(await git(target, "status", "--porcelain")).toBe("");
});

scenario("a failed discovery of the remote base is a failure that changes nothing", async ({ primary, directory, target, merge }) => {
  await git(primary, "remote", "set-url", "origin", join(directory, "missing.git"));
  const before = await state(target);
  const result = await merge();
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("Merge was not started.");
  expect(result.record.merge).toMatchObject({ result: "failed", baseCommit: null, baseSaved: false });
  expect(await state(target)).toEqual(before);
});

scenario("a failed fetch of the remote base is a failure that changes nothing", async ({ target, merge }) => {
  // Discovery still works; only writing the fetched commit fails.
  await mkdir(join(await gitDir(target), "FETCH_HEAD"));
  const before = await state(target);
  const result = await merge();
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("Remote base fetch failed");
  expect(result.record.merge).toMatchObject({ result: "failed", base: "refs/remotes/origin/main", baseCommit: null, baseSaved: false });
  expect(await state(target)).toEqual(before);
});

scenario("a branch paused in a rebase is refused with the rebase recovery commands", async ({ primary, publisher, target }) => {
  await diverge(publisher, target);
  expect((await cli(target, "rebase", target)).exitCode).not.toBe(0);
  // Git detaches HEAD while paused; the branch name still selects the worktree.
  const result = await cli(primary, "merge", "TIM-28-feature");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("An existing rebase operation is in progress");
  expect(result.stderr).toContain("rebase --abort");
});

scenario("refusals leave the branch, files and saved base unchanged", async ({ primary, publisher, target, merge }) => {
  const original = await commit(target, "feature.txt", "feature\n");
  await advance(publisher, ".env", "tracked by the base\n");
  async function refused(message: string, ...args: string[]) {
    const before = await state(target);
    const result = await merge(...args);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.record).toMatchObject({ command: "merge", outcome: "failed", merge: { result: "refused", baseSaved: false } });
    expect(await state(target)).toEqual(before);
  }
  await writeFile(join(target, ".env"), "private bytes\n");
  await refused("Merge could overwrite ignored content");
  expect(await readFile(join(target, ".env"), "utf8")).toBe("private bytes\n");

  await writeFile(join(target, "untracked.txt"), "keep\n");
  await refused("Merge requires a clean index/worktree");
  await git(target, "clean", "-f", "--", "untracked.txt");

  await refused("Cannot use the target branch itself as its merge base", "--base", "refs/heads/TIM-28-feature");

  const unrelated = await git(primary, "-c", "user.name=Timber Test", "-c", "user.email=test@example.invalid",
    "commit-tree", "-m", "unrelated", await git(primary, "rev-parse", "trunk^{tree}"));
  await git(primary, "branch", "unrelated", unrelated);
  await refused("no common history", "--base", "refs/heads/unrelated");

  await git(primary, "worktree", "lock", target);
  await refused("missing, stale or locked");
  await git(primary, "worktree", "unlock", target);

  await git(target, "checkout", "--detach");
  await refused("Cannot merge a detached or unborn worktree");
  await git(target, "checkout", "TIM-28-feature");
  expect(await head(target)).toBe(original);
});

scenario("a paused merge is refused with its recovery commands", async ({ publisher, target, merge }) => {
  await diverge(publisher, target);
  await merge();
  const before = await state(target);
  const result = await merge();
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("An existing merge operation is in progress");
  expect(result.stderr).toContain("merge --abort");
  expect(result.record.merge.result).toBe("refused");
  expect(await state(target)).toEqual(before);
  // Rebase keeps its own wording for another command's operation.
  const rebase = await cli(target, "rebase", target);
  expect(rebase.stderr).toContain("Use Git's native continue/abort commands for that operation.");
});

scenario("an ignored file where a directory rename would put an incoming file is refused", async ({ primary, publisher, target, merge }) => {
  await mkdir(join(publisher, "old"));
  const shared = await advance(publisher, "old/shared.txt", "shared\n");
  await git(target, "fetch", "origin");
  await git(target, "merge", "--ff-only", shared);
  await git(target, "mv", "old", "new");
  await git(target, "-c", "user.name=Timber Test", "-c", "user.email=test@example.invalid", "commit", "-m", "rename directory");
  await advance(publisher, "old/added.txt", "added\n");
  await appendFile(join(primary, ".git/info/exclude"), "\nnew/added.txt\n");
  await writeFile(join(target, "new", "added.txt"), "private bytes\n");
  const before = await state(target);
  const result = await merge();
  expect(result.record.merge.result).toBe("refused");
  expect(result.stderr).toContain("new/added.txt");
  expect(await readFile(join(target, "new", "added.txt"), "utf8")).toBe("private bytes\n");
  expect(await state(target)).toEqual(before);
});

scenario("a file the branch untracked and now ignores does not block the merge", async ({ primary, publisher, target, merge }) => {
  const shared = await advance(publisher, "local.env", "shared\n");
  await git(target, "fetch", "origin");
  await git(target, "merge", "--ff-only", shared);
  await git(target, "rm", "--cached", "--", "local.env");
  await git(target, "-c", "user.name=Timber Test", "-c", "user.email=test@example.invalid", "commit", "-m", "untrack");
  await appendFile(join(primary, ".git/info/exclude"), "\nlocal.env\n");
  await writeFile(join(target, "local.env"), "private bytes\n");
  await advance(publisher);
  const result = await merge();
  expect(result.exitCode).toBe(0);
  expect(result.record.merge.result).toBe("merged");
  expect(await readFile(join(target, "local.env"), "utf8")).toBe("private bytes\n");
});

test("inherited submodule recursion leaves ignored submodule content alone", () => withRepository(async (primary, directory) => {
  const source = join(directory, "module-source"); await mkdir(source);
  await git(source, "init", "-b", "main");
  await commit(source, ".gitignore", ".env\n");
  await git(primary, "-c", "protocol.file.allow=always", "submodule", "add", source, "vendor");
  await git(primary, "-c", "user.name=Timber Test", "-c", "user.email=test@example.invalid", "commit", "-am", "add module");
  const { publisher, target, merge } = await setup(primary, directory);
  await git(target, "-c", "protocol.file.allow=always", "submodule", "update", "--init");
  const modulePath = join(target, "vendor");
  const original = await head(modulePath);
  const moduleCommit = await commit(source, ".env", "incoming tracked module file\n");
  await git(modulePath, "fetch", "origin");
  await git(publisher, "update-index", "--cacheinfo", `160000,${moduleCommit},vendor`);
  await git(publisher, "-c", "user.name=Timber Test", "-c", "user.email=test@example.invalid", "commit", "-m", "advance module");
  await git(publisher, "push", "origin", "main");
  await git(primary, "config", "submodule.recurse", "true");
  await writeFile(join(modulePath, ".env"), "private module bytes\n");
  await commit(target, "feature.txt", "feature\n");
  expect((await merge()).exitCode).toBe(0);
  expect(await readFile(join(modulePath, ".env"), "utf8")).toBe("private module bytes\n");
  expect(await head(modulePath)).toBe(original);
}), 120_000);
