import { expect, test } from "bun:test";
import { readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";
import { advance, commit, entry, fixture } from "./helpers/rebase";
import { expectMode } from "./helpers/platform";

// Closed stdin and no user or system Git configuration: no credential helper can answer.
const cli = (cwd: string, ...args: string[]) => execa(process.execPath, ["--no-env-file", entry, ...args], {
  cwd, reject: false, timeout: 30_000, stdin: "ignore",
  env: { CI: "true", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
});
const record = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const branch = "TIM-28-feature";
const upstream = `refs/remotes/origin/${branch}`;
const remoteTip = (remote: string, name = branch) => git(remote, "rev-parse", "--verify", `refs/heads/${name}`);
/** Every local ref and branch setting, to prove a stop changed nothing. */
const localState = async (cwd: string) => [
  await git(cwd, "for-each-ref", "--format=%(refname) %(objectname)"),
  (await execa("git", ["config", "--get-regexp", "^branch\\."], { cwd, reject: false })).stdout,
].join("\n");

test("a branch with no upstream is published and tracked, a later commit is pushed, and a rerun is up to date", async () => {
  await withRepository(async (primary, directory) => {
    const { remote, target } = await fixture(primary, directory);
    const first = await commit(target, "feature.txt", "feature\n");
    const output = join(directory, "publish result.json");
    const result = await cli(primary, "publish", "TIM-28", "--result-file", output);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`Published ${first} to origin/${branch}. Upstream set.`);
    const data = await record(output);
    expect(data).toMatchObject({ schemaVersion: 1, command: "publish", outcome: "succeeded", exitCode: 0,
      materialized: false, diagnostic: null, repository: { primaryWorktreeRoot: primary },
      worktree: { path: target, canonicalPath: await realpath(target), branch, head: first },
      publish: { result: "published", remote: "origin", upstream, pushedCommit: first, forced: false, replacedCommit: null } });
    expect(data).not.toHaveProperty("worktrees");
    await expectMode(output, 0o600);
    expect(await remoteTip(remote)).toBe(first);
    expect(await git(target, "rev-parse", "--symbolic-full-name", "@{upstream}")).toBe(upstream);

    // Human mode has the same behavior: a fast-forward push to the existing upstream.
    const second = await commit(target, "feature.txt", "more\n");
    const human = await cli(primary, "publish", target);
    expect(human.exitCode).toBe(0);
    expect(human.stdout.endsWith(`Published ${second} to origin/${branch}.`)).toBe(true);
    expect(await remoteTip(remote)).toBe(second);

    const again = join(directory, "again.json");
    const before = await localState(primary);
    const rerun = await cli(primary, "publish", branch, "--result-file", again);
    expect(rerun.exitCode).toBe(0);
    expect(rerun.stdout.endsWith("Already up to date.")).toBe(true);
    expect(await record(again)).toMatchObject({ outcome: "succeeded", exitCode: 0, diagnostic: null,
      publish: { result: "up-to-date", remote: "origin", upstream, pushedCommit: second } });
    expect(await localState(primary)).toBe(before);
    expect(await remoteTip(remote)).toBe(second);

    // A level branch that lost its upstream gets it back without pushing a commit.
    await git(target, "branch", "--unset-upstream");
    const restored = join(directory, "restored.json");
    const level = await cli(primary, "publish", target, "--result-file", restored);
    expect(level.exitCode).toBe(0);
    expect(level.stdout.endsWith("Already up to date. Upstream set.")).toBe(true);
    expect(await record(restored)).toMatchObject({ publish: { result: "up-to-date", remote: "origin", upstream, pushedCommit: second } });
    expect(await git(target, "rev-parse", "--symbolic-full-name", "@{upstream}")).toBe(upstream);
    expect(await remoteTip(remote)).toBe(second);
  });
});

test("a remote that moved on is refused without a force push or any local ref change", async () => {
  await withRepository(async (primary, directory) => {
    const { remote, publisher, target } = await fixture(primary, directory);
    await commit(target, "feature.txt", "feature\n");
    expect((await cli(primary, "publish", target)).exitCode).toBe(0);
    await git(publisher, "fetch", "origin");
    await git(publisher, "checkout", "-b", branch, `origin/${branch}`);
    const theirs = await commit(publisher, "theirs.txt", "theirs\n");
    await git(publisher, "push", "origin", branch);
    const mine = await commit(target, "mine.txt", "mine\n");
    const before = await localState(primary);
    const output = join(directory, "refused.json");
    const result = await cli(primary, "publish", target, "--result-file", output);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("has moved on");
    const data = await record(output);
    expect(data).toMatchObject({ command: "publish", outcome: "failed", exitCode: 1, worktree: { path: target, head: mine },
      publish: { result: "refused", remote: "origin", upstream, pushedCommit: null } });
    expect(data.diagnostic).toContain("Timber never force-pushes");
    expect(await localState(primary)).toBe(before);
    expect(await remoteTip(remote)).toBe(theirs);
    // Human mode refuses the same way.
    const human = await cli(primary, "publish", target);
    expect(human.exitCode).toBe(1);
    expect(human.stderr).toContain("has moved on");
    expect(await remoteTip(remote)).toBe(theirs);
  });
});

test("missing credentials fail with a sign-in reason and no prompt while standard input is closed", async () => {
  // Any request is answered with a credential challenge, as a private remote would.
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1",
    fetch: () => new Response("sign in", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="test"' } }) });
  try {
    await withRepository(async (primary, directory) => {
      const { target } = await fixture(primary, directory);
      await commit(target, "feature.txt", "feature\n");
      await git(primary, "remote", "set-url", "origin", `http://127.0.0.1:${server.port}/private.git`);
      const before = await localState(primary);
      const output = join(directory, "sign-in.json");
      const result = await cli(primary, "publish", target, "--result-file", output);
      expect(result.exitCode).toBe(1);
      expect(result.timedOut).toBe(false);
      const data = await record(output);
      expect(data).toMatchObject({ command: "publish", outcome: "failed", exitCode: 1,
        publish: { result: "failed", remote: "origin", upstream, pushedCommit: null } });
      expect(data.diagnostic).toContain("needs a sign-in");
      expect(await localState(primary)).toBe(before);
    });
  } finally {
    await server.stop(true);
  }
});

test("detached, missing, unmatched and differently named upstream targets are refused before any push", async () => {
  await withRepository(async (primary, directory) => {
    const { remote, target } = await fixture(primary, directory);
    const tip = await commit(target, "feature.txt", "feature\n");
    const main = await remoteTip(remote, "main");
    const refused = async (name: string, selector: string, message: string, worktree: unknown) => {
      const output = join(directory, `${name}.json`);
      const result = await cli(primary, "publish", "--result-file", output, "--", selector);
      expect(result.exitCode).toBe(1);
      const data = await record(output);
      expect(data).toMatchObject({ command: "publish", outcome: "failed", exitCode: 1, worktree,
        publish: { result: "refused", pushedCommit: null } });
      expect(data.diagnostic).toContain(message);
      return data;
    };

    // An upstream on another branch must never receive this branch's commits.
    await git(target, "branch", "--set-upstream-to=origin/main");
    const named = await refused("named", target, "different name", { path: target });
    expect(named.publish).toMatchObject({ remote: null, upstream: null });
    // A local branch as upstream is not a remote to publish to.
    await git(target, "branch", "--set-upstream-to=trunk");
    await refused("local", target, "local branch", { path: target });
    await git(target, "branch", "--unset-upstream");

    // Two remotes and no configured one: Timber does not guess.
    await git(primary, "remote", "add", "other", remote);
    const ambiguous = await refused("ambiguous", target, "Remote is missing or ambiguous", { path: target });
    expect(ambiguous.publish).toMatchObject({ remote: null, upstream: null });
    await git(primary, "remote", "remove", "other");

    await refused("unmatched", "no-such-branch", "No registered worktree matches", null);

    await git(target, "checkout", "--detach");
    await refused("detached", target, "detached HEAD", { path: target, branch: null, detached: true });
    await git(target, "checkout", branch);

    await rm(target, { recursive: true });
    await refused("missing", target, "missing or stale", { path: target, pathExists: false });

    expect(await remoteTip(remote, "main")).toBe(main);
    expect(await git(remote, "for-each-ref", "refs/heads")).not.toContain(branch);
    expect(await git(primary, "rev-parse", branch)).toBe(tip);
  });
});

/** A published branch whose only commit was then amended, on a remote whose default branch is main. */
async function rewritten(primary: string, directory: string) {
  const { remote, publisher, target } = await fixture(primary, directory);
  await git(remote, "symbolic-ref", "HEAD", "refs/heads/main");
  const old = await commit(target, "feature.txt", "feature\n");
  expect((await cli(primary, "publish", target)).exitCode).toBe(0);
  await git(target, "commit", "--amend", "-m", "rewritten");
  return { remote, publisher, target, old };
}

/** Run a leased publish that must be refused, and prove that no local or remote ref changed. */
async function leaseRefused(primary: string, directory: string, remote: string, args: string[], message: string) {
  const output = join(directory, `${crypto.randomUUID()}.json`);
  const local = await localState(primary);
  const refs = await git(remote, "for-each-ref", "--format=%(refname) %(objectname)");
  const result = await cli(primary, "publish", ...args, "--result-file", output);
  expect(result.exitCode).toBe(1);
  const data = await record(output);
  expect(data.diagnostic).toContain(message);
  expect(data).toMatchObject({ command: "publish", outcome: "failed", exitCode: 1,
    publish: { result: "refused", pushedCommit: null, forced: false, replacedCommit: null } });
  expect(await localState(primary)).toBe(local);
  expect(await git(remote, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(refs);
}

test("a rebased branch replaces the remote branch only with the commit it is at", async () => {
  await withRepository(async (primary, directory) => {
    const { remote, publisher, target, old } = await rewritten(primary, directory);
    await advance(publisher);
    await git(target, "fetch", "origin");
    await git(target, "rebase", "origin/main");
    const tip = await git(target, "rev-parse", "HEAD");
    // Without the flag the rewritten branch is still refused.
    const plain = await cli(primary, "publish", target);
    expect(plain.exitCode).toBe(1);
    expect(plain.stderr).toContain("has moved on");
    expect(await remoteTip(remote)).toBe(old);

    const output = join(directory, "forced.json");
    const result = await cli(primary, "publish", target, `--force-with-lease=${old}`, "--result-file", output);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`Force-published ${tip} to origin/${branch}, replacing ${old}.`);
    expect(await record(output)).toMatchObject({ outcome: "succeeded", exitCode: 0, diagnostic: null,
      publish: { result: "published", remote: "origin", upstream, pushedCommit: tip, forced: true, replacedCommit: old } });
    expect(await remoteTip(remote)).toBe(tip);
    expect(await git(primary, "rev-parse", upstream)).toBe(tip);

    // A rerun has nothing to replace, and a fast-forward under a lease discards nothing.
    const again = join(directory, "again.json");
    expect((await cli(primary, "publish", target, `--force-with-lease=${old}`, "--result-file", again)).exitCode).toBe(0);
    expect(await record(again)).toMatchObject({ publish: { result: "up-to-date", pushedCommit: tip, forced: false, replacedCommit: null } });
    const next = await commit(target, "feature.txt", "more\n");
    const forward = join(directory, "forward.json");
    expect((await cli(primary, "publish", target, `--force-with-lease=${tip.toUpperCase()}`, "--result-file", forward)).exitCode).toBe(0);
    expect(await record(forward)).toMatchObject({ publish: { result: "published", pushedCommit: next, forced: false, replacedCommit: null } });
    expect(await remoteTip(remote)).toBe(next);
  });
});

test("a leased publish is refused when the remote moved, even after a fetch brought the new commit in", async () => {
  await withRepository(async (primary, directory) => {
    const { remote, publisher, target, old } = await rewritten(primary, directory);
    await git(publisher, "fetch", "origin");
    await git(publisher, "checkout", "-b", branch, `origin/${branch}`);
    const theirs = await commit(publisher, "theirs.txt", "theirs\n");
    await git(publisher, "push", "origin", branch);
    await leaseRefused(primary, directory, remote, [target, `--force-with-lease=${old}`], `is no longer at ${old}`);
    await git(target, "fetch", "origin");
    expect(await git(target, "rev-parse", upstream)).toBe(theirs);
    await leaseRefused(primary, directory, remote, [target, `--force-with-lease=${old}`], `is no longer at ${old}`);

    // A deleted remote branch is not at the commit either, and is not created again.
    await git(publisher, "push", "origin", `:${branch}`);
    await leaseRefused(primary, directory, remote, [target, `--force-with-lease=${old}`], `is no longer at ${old}`);
  });
});

test("a leased publish refuses the live default branch of the remote it pushes to", async () => {
  await withRepository(async (primary, directory) => {
    const { remote, target, old } = await rewritten(primary, directory);
    // The default changed on the remote; the local record of it still says main.
    await git(primary, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    await git(remote, "symbolic-ref", "HEAD", `refs/heads/${branch}`);
    const lease = [target, `--force-with-lease=${old}`];
    await leaseRefused(primary, directory, remote, lease, "default branch");
    // No default to read is not proof that this branch is safe to replace.
    await git(remote, "update-ref", "--no-deref", "HEAD", old);
    await leaseRefused(primary, directory, remote, lease, "Could not determine the default branch");

    // A separate push URL is the repository that would be changed, so its default decides.
    const pushed = join(directory, "pushed.git");
    await git(directory, "clone", "--bare", remote, pushed);
    await git(pushed, "symbolic-ref", "HEAD", `refs/heads/${branch}`);
    await git(remote, "symbolic-ref", "HEAD", "refs/heads/main");
    await git(primary, "remote", "set-url", "--push", "origin", pushed);
    await leaseRefused(primary, directory, pushed, lease, "default branch");
    // Two push URLs could end half replaced.
    await git(primary, "remote", "set-url", "--add", "--push", "origin", remote);
    await leaseRefused(primary, directory, remote, lease, "several push URLs");
  });
});

test("a leased publish refuses a branch with no upstream and anything but a full commit ID", async () => {
  await withRepository(async (primary, directory) => {
    const { remote, target, old } = await rewritten(primary, directory);
    for (const value of ["", old.slice(0, 12), "0".repeat(40), "a".repeat(64)]) {
      await leaseRefused(primary, directory, remote, [target, `--force-with-lease=${value}`], "full commit ID");
    }
    await git(target, "branch", "--unset-upstream");
    await leaseRefused(primary, directory, remote, [target, `--force-with-lease=${old}`], "no upstream");
    // The commit is required, so the flag alone never falls back to the remote-tracking ref.
    const bare = await cli(primary, "publish", target, "--force-with-lease");
    expect(bare.exitCode).toBe(1);
    expect(bare.stderr).toContain("argument missing");
  });
});
