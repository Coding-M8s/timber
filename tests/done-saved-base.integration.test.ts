import { expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";
import { absent, cli, commit, entry, mergedIntoParent, removed, retained, saveBase, snapshot, target, upstream } from "./helpers/done";

test("done uses the saved epic base instead of config: squash", async () => {
  await withRepository(async (primary, directory) => {
    const { path } = await mergedIntoParent(primary, directory, true, false);
    await saveBase(primary, path, "refs/heads/feature/parent");
    const parent = await git(primary, "rev-parse", "feature/parent");
    const trunk = await git(primary, "rev-parse", "trunk");
    const config = await readFile(join(primary, ".timber.toml"));
    const result = await cli(primary, path);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    await removed(primary, path, "feature/one", true);
    expect(await git(primary, "rev-parse", "feature/parent")).toBe(parent);
    expect(await git(primary, "rev-parse", "trunk")).toBe(trunk);
    expect(await readFile(join(primary, ".timber.toml"))).toEqual(config);
  });
});

test("done explicit base overrides the saved choice without rewriting it", async () => {
  await withRepository(async (primary, directory) => {
    const { path } = await mergedIntoParent(primary, directory);
    const file = await saveBase(primary, path, "refs/heads/trunk");
    const record = await readFile(file, "utf8");
    const before = await snapshot(primary);
    expect((await cli(primary, path)).exitCode).toBe(1);
    await retained(primary, path, before);
    expect(await readFile(file, "utf8")).toBe(record);
    const result = await cli(primary, path, "--base", "refs/heads/feature/parent");
    expect(result.exitCode).toBe(0);
    await removed(primary, path, "feature/one", true);
  });
});

test.each(["self", "malformed", "stale", "missing-commit", "broken"])("done refuses a %s saved base even with published work", async scenario => {
  await withRepository(async (primary, directory) => {
    const path = await target(primary, directory);
    await upstream(primary, directory, path);
    const file = await saveBase(primary, path, scenario === "self" ? "refs/heads/feature/one" : "refs/heads/trunk");
    const before = await snapshot(primary);
    if (scenario === "malformed") await writeFile(file, "invalid JSON");
    else if (scenario !== "self") {
      const { ref, ...identity } = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify(scenario === "stale" ? { ...identity, ref, worktreePath: primary }
        : scenario === "missing-commit" ? { ...identity, commit: "1".repeat(40) }
          : { ...identity, ref: "refs/heads/broken" }));
    }
    const broken = join(primary, ".git", "refs", "heads", "broken");
    if (scenario === "broken") await writeFile(broken, `${"1".repeat(40)}\n`);
    const record = await readFile(file, "utf8");
    const result = await cli(primary, path, "--keep-branch");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/base/i);
    if (scenario === "broken") await rm(broken);
    await retained(primary, path, before);
    expect(await readFile(file, "utf8")).toBe(record);
    const override = await cli(primary, path, "--base", "refs/heads/trunk");
    expect(override.exitCode).toBe(scenario === "malformed" ? 1 : 0);
    if (scenario === "malformed") await retained(primary, path, before);
    else await removed(primary, path, "feature/one", true);
  });
});

// A shadow is a local branch named like the missing ref; it lacks the work, so substituting it would refuse.
test.each([
  ["plain", "refs/heads/release"], ["keep-branch", "refs/heads/release"],
  ["local-shadow", "refs/heads/release"], ["remote-shadow", "refs/remotes/backup/release"],
])("done removes merged work whose saved base branch is gone: %s", async (scenario, ref) => {
  await withRepository(async (primary, directory) => {
    const path = await target(primary, directory);
    if (scenario.endsWith("shadow")) await git(primary, "branch", ref);
    await commit(path);
    await git(primary, "merge", "--ff-only", "feature/one");
    await saveBase(primary, path, ref);
    const before = await snapshot(primary);
    const explicit = await cli(primary, path, "--base", ref === "refs/heads/release" ? "refs/heads/absent" : "refs/remotes/backup/absent");
    expect(explicit.exitCode).toBe(1);
    await retained(primary, path, before);
    const result = await cli(primary, path, ...(scenario === "keep-branch" ? ["--keep-branch"] : []));
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    await removed(primary, path, "feature/one", scenario !== "keep-branch");
  });
});

test("done still refuses unmerged unpublished work when the saved base branch is gone", async () => {
  await withRepository(async (primary, directory) => {
    const path = await target(primary, directory);
    await commit(path);
    const file = await saveBase(primary, path, "refs/heads/release");
    const record = await readFile(file, "utf8");
    const before = await snapshot(primary);
    const result = await cli(primary, path);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/not contained in trunk/);
    await retained(primary, path, before);
    expect(await readFile(file, "utf8")).toBe(record);
  });
});

test("done removes a branch with a deleted upstream when the saved base branch is gone", async () => {
  await withRepository(async (primary, directory) => {
    const path = await target(primary, directory);
    await commit(path);
    const remote = await upstream(primary, directory, path);
    await git(remote, "update-ref", "-d", "refs/heads/feature/one");
    await saveBase(primary, path, "refs/heads/release");
    const result = await cli(primary, path);
    expect(result.exitCode).toBe(0);
    await removed(primary, path, "feature/one", true);
  });
});

test.each([
  "merged", "pruned", "upstream-deleted", "unmerged", "unreachable", "also-configured",
])("done handles a saved remote base deleted on the server: %s", async scenario => {
  await withRepository(async (primary, directory) => {
    const path = await target(primary, directory);
    const remote = join(directory, "base.git");
    await git(directory, "init", "--bare", remote);
    await git(primary, "remote", "add", "backup", remote);
    await git(primary, "push", "backup", "trunk");
    const original = await git(primary, "rev-parse", "trunk");
    const child = await commit(path);
    // The cached base contains the work, so using it as evidence would wrongly allow removal.
    await git(primary, "push", "backup", "feature/one:release");
    await git(remote, "update-ref", "-d", "refs/heads/release");
    if (scenario === "upstream-deleted") {
      await git(path, "push", "--set-upstream", "backup", "feature/one");
      await git(remote, "update-ref", "-d", "refs/heads/feature/one");
    } else if (scenario !== "unmerged") {
      // Merged on the server only; the cached default stays stale until cleanup refreshes it.
      await git(primary, "push", "backup", "feature/one:trunk");
      await git(primary, "update-ref", "refs/remotes/backup/trunk", original);
    }
    if (scenario === "pruned") await git(primary, "update-ref", "-d", "refs/remotes/backup/release");
    if (scenario === "unreachable") await git(primary, "remote", "set-url", "backup", join(directory, "unavailable.git"));
    const base = scenario === "also-configured" ? "backup/release" : "backup/trunk";
    await writeFile(join(primary, ".timber.toml"), `base_branch = "${base}"\n`);
    const file = await saveBase(primary, path, "refs/remotes/backup/release");
    const record = await readFile(file, "utf8");
    const before = await snapshot(primary);

    const result = await cli(primary, path);
    if (scenario === "unmerged" || scenario === "unreachable" || scenario === "also-configured") {
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(scenario === "unmerged" ? /not contained in backup\/trunk/ : /refresh/i);
      await retained(primary, path, before);
      expect(await readFile(file, "utf8")).toBe(record);
      return;
    }
    expect(result.exitCode).toBe(0);
    await removed(primary, path, "feature/one", true);
    if (scenario !== "pruned") expect(await git(primary, "rev-parse", "backup/release")).toBe(child);
    if (scenario !== "upstream-deleted") expect(await git(primary, "rev-parse", "backup/trunk")).toBe(child);
  });
});

test("done refuses when the saved base branch is deleted during cleanup", async () => {
  await withRepository(async (primary, directory) => {
    const path = await target(primary, directory);
    await git(primary, "branch", "release");
    await saveBase(primary, path, "refs/heads/release");
    await writeFile(join(primary, ".timber.toml"), `base_branch = "trunk"\n[hooks]\npre_delete = ['git update-ref -d refs/heads/release']\n`);
    const result = await cli(primary, path);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/base.*changed/i);
    expect(await absent(path)).toBe(false);
  });
});

test("done rechecks the saved base association after hooks even when both bases contain the branch", async () => {
  await withRepository(async (primary, directory) => {
    const path = await target(primary, directory);
    const file = await saveBase(primary, path, "refs/heads/trunk");
    await git(primary, "branch", "other");
    const hook = join(directory, "change-base.sh");
    // In-place sed flags differ between GNU and BSD, so rewrite through a temporary file.
    await writeFile(hook, 'sed "s@refs/heads/trunk@refs/heads/other@" "$TIMBER_BASE_RECORD" > "$TIMBER_BASE_RECORD.next" && mv "$TIMBER_BASE_RECORD.next" "$TIMBER_BASE_RECORD"\n');
    await writeFile(join(primary, ".timber.toml"), `base_branch = "trunk"\n[hooks]\npre_delete = ['sh "${hook}"']\n`);
    const before = await snapshot(primary);
    const result = await execa(process.execPath, [entry, "done", path], {
      cwd: primary, reject: false, timeout: 30_000, env: { CI: "true", TIMBER_BASE_RECORD: file },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/base.*changed/i);
    await retained(primary, path, before);
  });
});
