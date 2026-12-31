import { expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { createBranchDeleteHandler } from "../src/commands/branch-delete";
import { loadRepositoryConfig } from "../src/config";
import { deleteInspectedBranch, inspectBranchDeletion, restoreCommand } from "../src/git/branch-delete";
import { listBranches } from "../src/git/branches";
import { discoverRepository } from "../src/git/repository";
import { runNativeBranchDelete } from "../src/machine-branch-delete";
import { cleanUpReview } from "../src/review/cleanup";
import type { CommandContext } from "../src/services";
import type { BranchDeleteOptions } from "../src/types";
import { git, withRepository } from "./helpers/git";
import { fakeAuthorship } from "./helpers/github-pr";

const branch = "feature/one";
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const cli = (cwd: string, ...args: string[]) => execa(process.execPath, ["--no-env-file", entry, "branch", "delete", ...args], {
  cwd, reject: false, timeout: 30_000, env: { CI: "true", XDG_CONFIG_HOME: "/nonexistent/timber-test-config" },
});

const identity = ["-c", "user.name=Timber Test", "-c", "user.email=test@example.invalid"];

async function commit(primary: string, file: string, message: string): Promise<string> {
  await writeFile(join(primary, file), `${message}\n`);
  await git(primary, "add", "--", file);
  await git(primary, ...identity, "commit", "-m", message);
  return git(primary, "rev-parse", "HEAD");
}

/** feature/one with one commit, no worktree, based on trunk; the primary stays on trunk. */
async function feature(primary: string): Promise<string> {
  await writeFile(join(primary, ".timber.toml"), 'base_branch = "trunk"\n');
  await git(primary, "checkout", "-q", "-b", branch);
  const tip = await commit(primary, "feature.txt", `work on ${branch}`);
  await git(primary, "checkout", "-q", "trunk");
  return tip;
}

async function origin(primary: string, directory: string): Promise<string> {
  const remote = join(directory, "origin.git");
  await git(directory, "init", "-q", "--bare", "-b", "trunk", remote);
  await git(primary, "remote", "add", "origin", remote);
  await git(primary, "push", "-q", "origin", "trunk");
  return remote;
}

const tipOf = async (cwd: string, name = branch) =>
  (await execa("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], { cwd, reject: false })).stdout;

const refs = (cwd: string) => git(cwd, "for-each-ref", "--format=%(refname) %(objectname)");

interface Run { stdout: string; stderr: string; error: Error | null; prompts: number }

/** `answer` runs while the confirmation is open and returns the choice; without it there is no terminal. */
async function run(
  cwd: string, name = branch, options: BranchDeleteOptions = {}, answer?: () => Promise<string> | string,
): Promise<Run> {
  const result: Run = { stdout: "", stderr: "", error: null, prompts: 0 };
  const handler = createBranchDeleteHandler({
    discoverRepository, loadConfig: repository => loadRepositoryConfig(repository, {}), inspectBranchDeletion,
    deleteBranch: deleteInspectedBranch, cleanUpReview, listBranches, readReviewAuthorship: fakeAuthorship({}),
  });
  const context: CommandContext = {
    cwd,
    io: { stdout: text => { result.stdout += text; }, stderr: text => { result.stderr += text; } },
    ...(answer ? { choose: async () => { result.prompts++; return answer(); } } : {}),
  };
  try { await handler(name, options, context); }
  catch (error) { result.error = error as Error; }
  return result;
}

async function deleted(cwd: string, tip: string, result: Run, name = branch): Promise<void> {
  expect(result.error).toBeNull();
  expect(result.prompts).toBe(0);
  expect(await tipOf(cwd, name)).toBe("");
  expect(result.stdout).toContain(`Deleted local branch ${name} (was ${tip.slice(0, 12)} `);
  expect(result.stdout).toContain(`${restoreCommand({ branch: name, commit: tip })}\n`);
}

/** Refused without a terminal, listing the commit, with every ref intact. */
async function refused(cwd: string, tip: string, name = branch): Promise<string> {
  const before = await refs(cwd);
  const result = await run(cwd, name);
  expect(result.error?.message).toContain("not proven to be kept anywhere else");
  expect(result.error?.message).toContain(`  ${tip.slice(0, 12)} work on ${name}`);
  expect(await refs(cwd)).toBe(before);
  return result.error!.message;
}

test("a merged branch is deleted without asking, and the printed command restores it", async () => {
  await withRepository(async primary => {
    const tip = await feature(primary);
    await git(primary, ...identity, "merge", "-q", "--no-ff", branch, "-m", "merge");
    const result = await run(primary);
    await deleted(primary, tip, result);
    const restore = /with: (git branch .*)\n/u.exec(result.stdout)![1]!;
    await execa(restore, { cwd: primary, shell: true });
    expect(await tipOf(primary)).toBe(tip);
  });
});

// Each shell a person may paste the command into, by name: `shell: true` is only the default one.
const shells: [string, (command: string) => [string, string[]]][] = process.platform === "win32"
  ? [["cmd", command => ["cmd.exe", ["/d", "/s", "/c", `"${command}"`]]],
    ["PowerShell", command => ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]]]]
  : [["sh", command => ["sh", ["-c", command]]]];
test.each(shells)("the restore command works in %s", async (shell, command) => {
  await withRepository(async primary => {
    const tip = await git(primary, "rev-parse", "HEAD");
    const names = ["feature/one", "it's", "fix/a&b", "a,b;(c)", "@x", ...shell === "cmd" ? [] : ["a$HOME", "a`b", "50%PATH%"]];
    for (const name of names) {
      const [file, args] = command(restoreCommand({ branch: name, commit: tip }));
      await execa(file, args, { cwd: primary, windowsVerbatimArguments: shell === "cmd" });
      expect(await tipOf(primary, name)).toBe(tip);
    }
    expect((await refs(primary)).split("\n")).toHaveLength(names.length + 1);
  });
});

for (const [label, integrate] of [
  ["squash-merged", async (primary: string) => {
    await git(primary, "merge", "-q", "--squash", branch);
    await git(primary, ...identity, "commit", "-q", "-m", "squashed");
  }],
  ["rebase-merged", async (primary: string) => {
    await commit(primary, "other.txt", "advance trunk");
    await git(primary, ...identity, "cherry-pick", branch);
  }],
] as const) {
  test(`a ${label} branch is deleted without asking`, async () => {
    await withRepository(async primary => {
      const tip = await feature(primary);
      await integrate(primary);
      await deleted(primary, tip, await run(primary));
    });
  });
}

test("a pushed but unmerged branch is deleted and its remote branch stays", async () => {
  await withRepository(async (primary, directory) => {
    const remote = await origin(primary, directory);
    const tip = await feature(primary);
    await git(primary, "push", "-q", "-u", "origin", branch);
    await deleted(primary, tip, await run(primary));
    expect(await tipOf(remote)).toBe(tip);
  });
});

test("a branch rebased after its push holds commits found nowhere else", async () => {
  await withRepository(async (primary, directory) => {
    await origin(primary, directory);
    await feature(primary);
    await git(primary, "push", "-q", "-u", "origin", branch);
    await commit(primary, "other.txt", "advance trunk");
    await git(primary, "push", "-q", "origin", "trunk");
    await git(primary, ...identity, "rebase", "-q", "trunk", branch);
    const tip = await tipOf(primary);
    await git(primary, "checkout", "-q", "trunk");
    await refused(primary, tip);
  });
});

test("a never pushed branch is refused, kept on No, and deleted on Yes", async () => {
  await withRepository(async primary => {
    const tip = await feature(primary);
    await refused(primary, tip);
    const kept = await run(primary, branch, {}, () => "cancel");
    expect(kept.error).toBeNull();
    expect(kept.stdout).toBe("Cancelled. Local branch retained.\n");
    expect(await tipOf(primary)).toBe(tip);
    const forced = await run(primary, branch, {}, () => "delete");
    expect(forced.error).toBeNull();
    expect(forced.stderr).toContain(`work on ${branch}`);
    expect(await tipOf(primary)).toBe("");
  });
});

test("a deleted upstream does not authorize deleting unintegrated commits", async () => {
  await withRepository(async (primary, directory) => {
    const remote = await origin(primary, directory);
    const tip = await feature(primary);
    await git(primary, "push", "-q", "-u", "origin", branch);
    await git(remote, "update-ref", "-d", `refs/heads/${branch}`);
    expect(await refused(primary, tip)).toContain("Its upstream branch no longer exists.");
  });
});

test("a deleted upstream whose work was squash-merged on the remote is deleted", async () => {
  await withRepository(async (primary, directory) => {
    const remote = await origin(primary, directory);
    const tip = await feature(primary);
    await git(primary, "push", "-q", "-u", "origin", branch);
    // The host squash-merges and deletes the branch; the local base ref is stale until refreshed.
    const clone = join(directory, "host");
    await git(directory, "clone", "-q", remote, clone);
    await git(clone, ...identity, "merge", "-q", "--squash", `origin/${branch}`);
    await git(clone, ...identity, "commit", "-q", "-m", "squashed");
    await git(clone, "push", "-q", "origin", "trunk", `:${branch}`);
    await writeFile(join(primary, ".timber.toml"), 'base_branch = "origin/trunk"\n');
    await deleted(primary, tip, await run(primary));
  });
});

test("commits also held by another branch or tag are not lost, but a symbolic alias holds nothing", async () => {
  await withRepository(async primary => {
    const tip = await feature(primary);
    await git(primary, "symbolic-ref", "refs/heads/alias", `refs/heads/${branch}`);
    await refused(primary, tip);
    await git(primary, "branch", "child", tip);
    const result = await run(primary);
    await deleted(primary, tip, result);
    expect(await tipOf(primary, "child")).toBe(tip);
  });
});

test("the default branch, the configured base and checked-out branches are refused", async () => {
  await withRepository(async (primary, directory) => {
    await git(primary, "checkout", "-q", "-b", "work");
    await git(primary, "branch", "main");
    const linked = join(directory, "linked");
    await git(primary, "worktree", "add", "-q", "-b", "linked", linked);
    const before = await refs(primary);
    // With no remote or configuration, the only main branch is also the base.
    for (const [name, message] of [
      ["main", "is the base branch"], ["linked", "is checked out in the worktree at"], ["work", "is checked out in the primary worktree at"],
    ] as const) {
      const result = await run(primary, name, {}, () => "delete");
      expect(result.error?.message).toContain(message);
    }
    expect(await refs(primary)).toBe(before);
    await writeFile(join(primary, ".timber.toml"), 'base_branch = "trunk"\n');
    expect((await run(primary, "trunk", {}, () => "delete")).error?.message).toContain("is the configured base branch");
    expect((await run(primary, "main", {}, () => "delete")).error?.message).toContain("is possibly the default branch");
    expect(await refs(primary)).toBe(before);
  });
});

test("an uncached remote default is read from the remote", async () => {
  await withRepository(async (primary, directory) => {
    const remote = await origin(primary, directory);
    await git(primary, "branch", "develop");
    await git(primary, "push", "-q", "origin", "develop");
    await git(remote, "symbolic-ref", "HEAD", "refs/heads/develop");
    await execa("git", ["remote", "set-head", "origin", "--delete"], { cwd: primary, reject: false });
    await writeFile(join(primary, ".timber.toml"), 'base_branch = "trunk"\n');
    const before = await refs(primary);
    const result = await run(primary, "develop", {}, () => "delete");
    expect(result.error?.message).toContain("is a remote's default branch");
    expect(await refs(primary)).toBe(before);
  });
});

for (const [label, hold, message] of [
  ["a paused rebase", async (linked: string) => {
    await execa("git", [...identity, "rebase", "-q", "--exec", "false", "trunk~1"], { cwd: linked, reject: false });
  }, "has a rebase in progress"],
  ["a bisect", async (linked: string) => {
    await git(linked, "bisect", "start", "HEAD", "HEAD~2");
  }, "a bisect started on it"],
] as const) {
  test(`a branch held by ${label} is refused`, async () => {
    await withRepository(async (primary, directory) => {
      await commit(primary, "one.txt", "one");
      const linked = join(directory, "linked");
      await git(primary, "worktree", "add", "-q", "-b", branch, linked);
      for (const name of ["two", "three"]) await commit(linked, `${name}.txt`, name);
      await hold(linked);
      // Detach so only Git's saved state still names the branch.
      if (label === "a bisect") await git(linked, "checkout", "-q", "--detach");
      const tip = await tipOf(primary);
      const result = await run(primary, branch, {}, () => "delete");
      expect(result.error?.message).toContain(message);
      expect(await tipOf(primary)).toBe(tip);
    });
  });
}

test("a branch that rebase --update-refs will move is refused", async () => {
  await withRepository(async (primary, directory) => {
    const linked = join(directory, "linked");
    await git(primary, "worktree", "add", "-q", "-b", "stack", linked);
    await commit(linked, "one.txt", "one");
    await git(linked, "branch", branch);
    await commit(linked, "two.txt", "two");
    await commit(primary, "other.txt", "advance trunk");
    await execa("git", [...identity, "rebase", "-q", "--update-refs", "--exec", "false", "trunk"], { cwd: linked, reject: false });
    const tip = await tipOf(primary);
    const result = await run(primary, branch, {}, () => "delete");
    expect(result.error?.message).toContain("--update-refs will move it");
    expect(await tipOf(primary)).toBe(tip);
  });
});

test("a branch that moves while the person decides is kept", async () => {
  await withRepository(async primary => {
    await feature(primary);
    let moved = "";
    const result = await run(primary, branch, {}, async () => {
      await git(primary, "checkout", "-q", branch);
      moved = await commit(primary, "late.txt", "late work");
      await git(primary, "checkout", "-q", "trunk");
      return "delete";
    });
    expect(result.error?.message).toContain("changed after inspection");
    expect(await tipOf(primary)).toBe(moved);
  });
});

test("a branch is kept when more of it would be lost than the person was shown", async () => {
  await withRepository(async primary => {
    await feature(primary);
    await git(primary, "checkout", "-q", "-b", "other", branch);
    const tip = await commit(primary, "more.txt", "more work");
    await git(primary, "branch", "-f", "parent", `${tip}~1`);
    await git(primary, "checkout", "-q", "trunk");
    await git(primary, "branch", "-D", branch);
    const result = await run(primary, "other", {}, async () => {
      await git(primary, "branch", "-D", "parent");
      return "delete";
    });
    expect(result.error?.message).toContain("changed after inspection");
    expect(await tipOf(primary, "other")).toBe(tip);
  });
});

test("--dry-run reports the verdict and changes nothing", async () => {
  await withRepository(async primary => {
    await feature(primary);
    const before = await refs(primary);
    const unkept = await cli(primary, branch, "--dry-run");
    expect(unkept.exitCode).toBe(0);
    expect(unkept.stdout).toContain("Would delete it only after confirmation.");
    expect(unkept.stdout).toContain(`work on ${branch}`);
    await git(primary, "branch", "copy", branch);
    expect((await cli(primary, branch, "--dry-run")).stdout).toContain("Would delete it. Its commits are also in copy.");
    await git(primary, "branch", "-D", "copy");
    expect(await refs(primary)).toBe(before);
  });
});

test("the CLI refuses without a terminal, and refuses unknown and prefix names", async () => {
  await withRepository(async primary => {
    const tip = await feature(primary);
    const result = await cli(primary, branch);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Rerun in an interactive terminal");
    expect(await tipOf(primary)).toBe(tip);
    expect((await cli(primary, "feature")).stderr).toContain("No local branch is named feature.");
  });
});

const review = `refs/timber/reviews/${branch}`;

async function withReview(body: (primary: string, remote: string) => Promise<void>): Promise<void> {
  await withRepository(async (primary, directory) => {
    const remote = await origin(primary, directory);
    const tip = await feature(primary);
    await git(primary, ...identity, "merge", "-q", "--ff-only", branch);
    await git(primary, "push", "-q", "origin", "trunk", `${tip}:${review}`);
    await git(primary, "update-ref", review, tip);
    await body(primary, remote);
  });
}

test("local review refs are deleted and the remote review is kept", async () => {
  await withReview(async (primary, remote) => {
    const result = await run(primary);
    expect(result.error).toBeNull();
    expect(result.stdout).toContain(`Deleted local review ref ${review}`);
    expect(await refs(primary)).not.toContain(review);
    expect(await refs(remote)).toContain(review);
  });
});

async function native(cwd: string, action: string, extra: { approvalFile?: string; resultFile?: string; keepReview?: boolean; deleteReview?: boolean } = {}) {
  let stdout = "";
  const code = await runNativeBranchDelete(action, branch, extra, {
    cwd, io: { stdout: text => { stdout += text; }, stderr: () => {} },
  }, fakeAuthorship({}));
  return { code, stdout };
}

test("the app previews the unpreserved commits and applies only that preview", async () => {
  await withRepository(async (primary, directory) => {
    const tip = await feature(primary);
    const approvalFile = join(directory, "approval.json");
    const preview = JSON.parse((await native(primary, "preview")).stdout);
    expect(preview).toMatchObject({ schemaVersion: 1, confirmationRequired: true, preservation: "none", unpreservedCount: 1,
      branch: { name: branch, commit: tip }, unpreservedCommits: [{ commit: tip, subject: `work on ${branch}` }] });

    await writeFile(approvalFile, JSON.stringify({ ...preview, expiresAt: Date.now() - 1 }));
    await expect(native(primary, "apply", { approvalFile, resultFile: join(directory, "expired.json") })).rejects.toThrow("expired");

    await writeFile(approvalFile, JSON.stringify(preview));
    await git(primary, "checkout", "-q", branch);
    const moved = await commit(primary, "late.txt", "late work");
    await git(primary, "checkout", "-q", "trunk");
    await expect(native(primary, "apply", { approvalFile, resultFile: join(directory, "stale.json") })).rejects.toThrow("changed");
    expect(await tipOf(primary)).toBe(moved);

    await writeFile(approvalFile, (await native(primary, "preview")).stdout);
    const resultFile = join(directory, "result.json");
    expect((await native(primary, "apply", { approvalFile, resultFile })).code).toBe(0);
    expect(await tipOf(primary)).toBe("");
    expect(JSON.parse(await readFile(resultFile, "utf8"))).toMatchObject({ command: "branch-delete", outcome: "succeeded",
      branchDelete: { branch, commit: moved, preservation: "none", restore: restoreCommand({ branch, commit: moved }) } });
  });
});

test.skipIf(process.platform === "win32")("a refused remote review deletion still reports how to restore the branch", async () => {
  await withReview(async (primary, remote) => {
    const hook = join(remote, "hooks", "pre-receive");
    await writeFile(hook, "#!/bin/sh\necho 'reviews are frozen' >&2\nexit 1\n");
    await chmod(hook, 0o755);
    const tip = await tipOf(primary);
    const approvalFile = join(primary, "..", "approval.json");
    await writeFile(approvalFile, (await native(primary, "preview", { deleteReview: true })).stdout);
    const resultFile = join(primary, "..", "result.json");
    await expect(native(primary, "apply", { approvalFile, resultFile }))
      .rejects.toThrow(`The local branch ${branch} was removed, but review refs were left behind.`);
    expect(JSON.parse(await readFile(resultFile, "utf8"))).toMatchObject({ outcome: "failed", branchDelete: { commit: tip } });
  });
});

test("completion offers only branches that no worktree has", async () => {
  await withRepository(async (primary, directory) => {
    await git(primary, "branch", "loose");
    await git(primary, "worktree", "add", "-q", "-b", "linked", join(directory, "linked"));
    const completed = await execa(process.execPath, ["--no-env-file", entry, "__complete-words", "", "branch", "delete"], { cwd: primary });
    expect(completed.stdout).toContain("loose");
    expect(completed.stdout).not.toContain("linked");
    expect(completed.stdout).not.toContain("trunk");
  });
});

test("a commit base preserves nothing that only a symbolic alias or a stale tracking ref holds", async () => {
  await withRepository(async (primary, directory) => {
    await origin(primary, directory);
    const tip = await feature(primary);
    await git(primary, "symbolic-ref", "refs/heads/alias", `refs/heads/${branch}`);
    await git(primary, "update-ref", `refs/remotes/origin/${branch}`, tip);
    const before = await refs(primary);
    const result = await run(primary, branch, { base: tip });
    expect(result.error?.message).toContain("does not preserve this work");
    expect(result.error?.message).toContain(`  ${tip.slice(0, 12)} work on ${branch}`);
    expect(await refs(primary)).toBe(before);
    await git(primary, "tag", "kept", tip);
    await deleted(primary, tip, await run(primary, branch, { base: tip }));
  });
});

test("without a resolvable base, the whole branch is listed for confirmation", async () => {
  await withRepository(async primary => {
    await feature(primary);
    await writeFile(join(primary, ".timber.toml"), "");
    const before = await refs(primary);
    await git(primary, "branch", "-m", "trunk", "work");
    const result = await run(primary);
    expect(result.error?.message).toContain("Could not resolve a validated cleanup base");
    expect(result.error?.message).toContain("It has no remote upstream branch.");
    // The initial commit is also on the other branch, so only the feature commit would be lost.
    expect(result.error?.message).toContain("has 1 commit ");
    await git(primary, "branch", "-m", "work", "trunk");
    expect(await refs(primary)).toBe(before);
  });
});

test("a missing worktree that Git has not pruned still holds its branch", async () => {
  await withRepository(async (primary, directory) => {
    const linked = join(directory, "linked");
    await git(primary, "worktree", "add", "-q", "-b", branch, linked);
    await rm(linked, { recursive: true, force: true });
    const tip = await tipOf(primary);
    expect((await run(primary)).error?.message).toContain("Run git worktree prune");
    expect(await tipOf(primary)).toBe(tip);
  });
});

test("an am in progress, whose branch cannot be identified, refuses deletion", async () => {
  await withRepository(async primary => {
    const tip = await feature(primary);
    await mkdir(join(primary, ".git", "rebase-apply"));
    const result = await run(primary, branch, {}, () => "delete");
    expect(result.error?.message).toContain("cannot be identified");
    expect(await tipOf(primary)).toBe(tip);
  });
});

test.skipIf(process.platform === "win32")("a failure after the ref is gone still says how to restore it", async () => {
  await withRepository(async primary => {
    const tip = await feature(primary);
    await git(primary, ...identity, "merge", "-q", "--no-ff", branch, "-m", "merge");
    // As the branch is deleted, check it out and block the ref that restoring it would write.
    const hook = join(primary, ".git", "hooks", "reference-transaction");
    await writeFile(hook, `#!/bin/sh
[ "$1" = committed ] || exit 0
grep -q " 0\\{40\\} refs/heads/${branch}$" || exit 0
git symbolic-ref HEAD refs/heads/${branch}
printf '%s\\n' ${tip} > "$(git rev-parse --git-common-dir)/refs/heads/feature"
`);
    await chmod(hook, 0o755);
    const result = await run(primary);
    expect(result.error?.message).toContain("could not be restored");
    expect(result.error?.message).toContain(restoreCommand({ branch, commit: tip }));
  });
});
