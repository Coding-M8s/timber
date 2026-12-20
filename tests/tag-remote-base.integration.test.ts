import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { git, withRepository } from "./helpers/git";
import { advance, cli, commit, fixture } from "./helpers/rebase";
import { cli as done, removed, target as doneTarget, commit as doneCommit } from "./helpers/done";

const branch = "TIM-28-feature";
const identity = ["-c", "user.name=Timber Test", "-c", "user.email=test@example.invalid"];
const saved = async (path: string) =>
  JSON.parse(await readFile(join(await git(path, "rev-parse", "--absolute-git-dir"), "timber", "base.json"), "utf8"));
const worktreePath = async (primary: string, name: string) => (await git(primary, "worktree", "list", "--porcelain"))
  .split("\n\n").find(block => block.includes(`branch refs/heads/${name}`))?.split("\n")[0]!.slice("worktree ".length);
const refs = (primary: string) => git(primary, "for-each-ref", "--format=%(refname) %(objectname)");
const trees = (primary: string) => git(primary, "worktree", "list", "--porcelain");
const create = (primary: string, name: string, base: string) =>
  cli(primary, "new", name, "--base", base, "--no-editor", "--no-agent");

/** A commit on top of trunk that no branch contains, tagged lightweight as v1 and annotated as v2. */
async function tagged(primary: string): Promise<string> {
  await git(primary, "checkout", "--quiet", "--detach");
  const release = await commit(primary, "release.txt", "release\n");
  await git(primary, "checkout", "--quiet", "trunk");
  await git(primary, "tag", "v1", release);
  await git(primary, ...identity, "tag", "-a", "-m", "release", "v2", release);
  return release;
}

test("new --base <tag> starts from the tag's commit and saves it as a commit base", async () => {
  await withRepository(async (primary, directory) => {
    await fixture(primary, directory);
    const release = await tagged(primary);
    for (const [name, base] of [["light", "v1"], ["annotated", "v2"], ["full-ref", "refs/tags/v2"]] as const) {
      const result = await create(primary, name, base);
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      const path = (await worktreePath(primary, name))!;
      expect(await git(path, "rev-parse", "HEAD")).toBe(release);
      const record = await saved(path);
      expect(record.commit).toBe(release);
      expect(record.ref).toBeUndefined();
    }
  });
});

test("a branch named like a tag keeps its branch meaning", async () => {
  await withRepository(async (primary, directory) => {
    await fixture(primary, directory);
    const release = await tagged(primary);
    const trunk = await git(primary, "rev-parse", "trunk");
    await git(primary, "branch", "v1", "trunk");
    expect((await create(primary, "from-branch", "v1")).exitCode).toBe(0);
    const path = (await worktreePath(primary, "from-branch"))!;
    expect(await git(path, "rev-parse", "HEAD")).toBe(trunk);
    expect((await saved(path)).ref).toBe("refs/heads/v1");
    expect((await create(primary, "from-tag", "refs/tags/v1")).exitCode).toBe(0);
    expect(await git((await worktreePath(primary, "from-tag"))!, "rev-parse", "HEAD")).toBe(release);
  });
});

test("new refuses a missing tag ref and a tag that names no commit, and creates nothing", async () => {
  await withRepository(async (primary, directory) => {
    await fixture(primary, directory);
    const tree = await git(primary, "rev-parse", "trunk^{tree}");
    await git(primary, "tag", "tree-tag", tree);
    const before = await refs(primary);
    const worktrees = await trees(primary);
    for (const [base, reason] of [
      ["refs/tags/absent", "Tag absent does not exist in this repository"],
      ["tree-tag", "Tag tree-tag does not point to a commit"],
      ["refs/tags/tree-tag", "Tag tree-tag does not point to a commit"],
    ] as const) {
      const result = await create(primary, "refused", base);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(reason);
    }
    expect(await refs(primary)).toBe(before);
    expect(await trees(primary)).toBe(worktrees);
  });
});

test("base --set, rebase --base and open --base accept a tag offline", async () => {
  await withRepository(async (primary, directory) => {
    const { target } = await fixture(primary, directory);
    const release = await tagged(primary);
    await commit(target, "feature.txt", "feature\n");
    await git(primary, "branch", "opened", "trunk");
    await git(primary, "remote", "set-url", "origin", join(directory, "absent.git"));

    const set = await cli(primary, "base", branch, "--set", "v1");
    expect(set.stderr).toBe("");
    expect(set.exitCode).toBe(0);
    expect((await saved(target)).commit).toBe(release);

    expect((await cli(primary, "base", branch, "--clear")).exitCode).toBe(0);
    const rebased = await cli(primary, "rebase", branch, "--base", "v2");
    expect(rebased.stderr).toBe("");
    expect(rebased.exitCode).toBe(0);
    expect(await git(target, "rev-parse", "HEAD~1")).toBe(release);
    expect((await saved(target)).commit).toBe(release);

    const opened = await cli(primary, "open", "opened", "--base", "refs/tags/v1", "--no-editor", "--no-agent");
    expect(opened.exitCode).toBe(0);
    expect((await saved((await worktreePath(primary, "opened"))!)).commit).toBe(release);
  });
});

test("done --base <tag> checks against the tag's commit", async () => {
  await withRepository(async (primary, directory) => {
    const path = await doneTarget(primary, directory);
    const work = await doneCommit(path);
    const release = await git(path, ...identity, "commit-tree", "-p", work, "-m", "release", `${work}^{tree}`);
    await git(primary, "tag", "v1", release);
    const result = await done(primary, path, "--base", "v1");
    expect(result.exitCode).toBe(0);
    await removed(primary, path, "feature/one", true);
  });
});

test("new --base <remote>/<branch> fetches a never-fetched or stale branch first", async () => {
  await withRepository(async (primary, directory) => {
    const { publisher } = await fixture(primary, directory);
    await git(publisher, "checkout", "-b", "release");
    const fresh = await commit(publisher, "release.txt", "release\n");
    await git(publisher, "push", "origin", "release");
    expect(await git(primary, "for-each-ref", "refs/remotes/origin/release")).toBe("");
    const first = await create(primary, "from-release", "origin/release");
    expect(first.stderr).toBe("");
    expect(first.exitCode).toBe(0);
    expect(await git((await worktreePath(primary, "from-release"))!, "rev-parse", "HEAD")).toBe(fresh);
    expect(await git(primary, "rev-parse", "refs/remotes/origin/release")).toBe(fresh);

    await git(primary, "fetch", "origin");
    await git(publisher, "checkout", "main");
    const moved = await advance(publisher);
    expect(await git(primary, "rev-parse", "refs/remotes/origin/main")).not.toBe(moved);
    expect((await create(primary, "from-main", "refs/remotes/origin/main")).exitCode).toBe(0);
    expect(await git((await worktreePath(primary, "from-main"))!, "rev-parse", "HEAD")).toBe(moved);
  });
});

test("new refreshes a plain --base that resolves to a remote branch, but not a local one", async () => {
  await withRepository(async (primary, directory) => {
    const { publisher } = await fixture(primary, directory);
    await git(publisher, "push", "origin", "main:release");
    await git(primary, "fetch", "origin");
    await git(publisher, "checkout", "-b", "release", "origin/release");
    const moved = await commit(publisher, "release.txt", "release\n");
    await git(publisher, "push", "origin", "release");
    const plain = await create(primary, "from-release", "release");
    expect(plain.exitCode).toBe(0);
    expect(await git((await worktreePath(primary, "from-release"))!, "rev-parse", "HEAD")).toBe(moved);

    // Local main exists, so the plain name stays local and offline.
    const local = await git(primary, "rev-parse", "main");
    await git(publisher, "checkout", "main");
    await advance(publisher);
    const cached = await git(primary, "rev-parse", "refs/remotes/origin/main");
    expect((await create(primary, "from-local", "main")).exitCode).toBe(0);
    expect(await git((await worktreePath(primary, "from-local"))!, "rev-parse", "HEAD")).toBe(local);
    expect(await git(primary, "rev-parse", "refs/remotes/origin/main")).toBe(cached);
  });
});

test("a failed fetch of a remote base stops new with no cached fallback and nothing created", async () => {
  await withRepository(async (primary, directory) => {
    const { publisher } = await fixture(primary, directory);
    await git(primary, "fetch", "origin");
    await git(publisher, "push", "origin", "--delete", "main");
    const before = await refs(primary);
    const worktrees = await trees(primary);
    const result = await create(primary, "from-gone", "origin/main");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Could not refresh remote branch origin/main");
    expect(await refs(primary)).toBe(before);
    expect(await trees(primary)).toBe(worktrees);
  });
});

test("new --base <remote>/<branch> in a repository with no commits refuses before fetching", async () => {
  await withRepository(async (primary, directory) => {
    const { remote } = await fixture(primary, directory);
    const empty = join(directory, "empty");
    await mkdir(empty);
    await git(empty, "init", "-b", "trunk");
    await git(empty, "remote", "add", "origin", remote);
    const result = await create(empty, "first", "origin/main");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("no commits yet");
    expect(await git(empty, "for-each-ref")).toBe("");
  });
});

test("open --base stays offline and does not fetch a never-fetched remote branch", async () => {
  await withRepository(async (primary, directory) => {
    const { publisher } = await fixture(primary, directory);
    await git(publisher, "push", "origin", "main:release");
    await git(primary, "branch", "opened", "trunk");
    const result = await cli(primary, "open", "opened", "--base", "origin/release", "--no-editor", "--no-agent");
    expect(result.exitCode).toBe(1);
    expect(await git(primary, "for-each-ref", "refs/remotes/origin/release")).toBe("");
    expect(await worktreePath(primary, "opened")).toBeUndefined();
  });
});

test("refs/tags/<name> never resolves through a branch, and hex or remote-prefixed tags need that form", async () => {
  await withRepository(async (primary, directory) => {
    await fixture(primary, directory);
    const release = await tagged(primary);
    await git(primary, "update-ref", "refs/heads/refs/tags/ghost", "trunk");
    await git(primary, "tag", "deadbeef", release);
    await git(primary, "tag", "origin/x", release);
    const before = await refs(primary);
    const worktrees = await trees(primary);
    for (const [base, reason] of [
      ["refs/tags/ghost", "Tag ghost does not exist in this repository"],
      ["refs/tags/", "Give a tag name after refs/tags/"],
      ["deadbeef", "Abbreviated commit hashes are not accepted"],
      ["origin/x", "Could not refresh remote branch origin/x"],
    ] as const) {
      const result = await create(primary, "refused", base);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(reason);
    }
    expect(await refs(primary)).toBe(before);
    expect(await trees(primary)).toBe(worktrees);
    for (const [name, base] of [["hex", "refs/tags/deadbeef"], ["prefixed", "refs/tags/origin/x"]] as const) {
      expect((await create(primary, name, base)).exitCode).toBe(0);
      expect(await git((await worktreePath(primary, name))!, "rev-parse", "HEAD")).toBe(release);
    }
  });
});

test("base --set keeps a remote branch named like a tag, and rebase and base --set refuse a missing tag unchanged", async () => {
  await withRepository(async (primary, directory) => {
    const { target } = await fixture(primary, directory);
    await tagged(primary);
    await commit(target, "feature.txt", "feature\n");
    await git(primary, "push", "origin", "trunk:v1");
    await git(primary, "fetch", "origin");
    const set = await cli(primary, "base", branch, "--set", "v1");
    expect(set.exitCode).toBe(0);
    expect((await saved(target)).ref).toBe("refs/remotes/origin/v1");

    const record = await saved(target);
    const tip = await git(target, "rev-parse", "HEAD");
    for (const args of [["rebase", branch, "--base", "refs/tags/absent"], ["base", branch, "--set", "refs/tags/absent"]]) {
      const refused = await cli(primary, ...args);
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain("Tag absent does not exist in this repository");
      expect(await saved(target)).toEqual(record);
      expect(await git(target, "rev-parse", "HEAD")).toBe(tip);
    }
  });
});

test("a failed refresh of a plain-name remote base stops new with nothing created", async () => {
  await withRepository(async (primary, directory) => {
    const { publisher } = await fixture(primary, directory);
    await git(publisher, "push", "origin", "main:release");
    await git(primary, "fetch", "origin");
    await git(publisher, "push", "origin", "--delete", "release");
    const before = await refs(primary);
    const worktrees = await trees(primary);
    const result = await create(primary, "from-release", "release");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Could not refresh remote branch origin/release");
    expect(await refs(primary)).toBe(before);
    expect(await trees(primary)).toBe(worktrees);
  });
});
