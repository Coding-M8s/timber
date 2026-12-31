import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { applyCleanup, previewCleanup } from "../src/machine-done";
import { absent, commit, upstream } from "./helpers/done";
import { git, withRepository } from "./helpers/git";
import { traced, type TraceEvent } from "./helpers/trace";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const io = { stdout: (_text: string) => {}, stderr: (_text: string) => {} };
const options = { keepBranch: false, discardIgnored: true };
const changed = "Worktree, files, settings or repository changed";
const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
const shellIdentity = identity.join(" ").replace("user.name=Test", "user.name=T");

/**
 * A linked worktree on a local base with one commit pushed to its upstream, which trunk lacks.
 * With `deleted`, the upstream branch is then removed on the remote, as after a squash merge.
 */
async function setup(primary: string, directory: string, deleted: boolean, hook?: string, base = 'base_branch = "trunk"\n') {
  const path = join(directory, "linked");
  const hooks = hook === undefined ? "" : `[hooks]\npre_delete = [${JSON.stringify(hook)}]\n`;
  await writeFile(join(primary, ".timber.toml"), base + hooks);
  await git(primary, "worktree", "add", "-b", "feature", path);
  await commit(path);
  const remote = await upstream(primary, directory, path, "feature");
  if (deleted) await git(remote, "update-ref", "-d", "refs/heads/feature");
  return { path, remote };
}

async function retained(primary: string, path: string) {
  // Git lists Windows paths with forward slashes.
  expect(await git(primary, "worktree", "list", "--porcelain")).toContain(path.replaceAll("\\", "/"));
  expect(await git(primary, "branch", "--list", "feature")).toContain("feature");
}

/** Git processes Timber or its hooks started; Git's own children carry their parent's sid and a slash. */
const started = (events: readonly TraceEvent[]) =>
  events.filter(event => event.event === "start" && !event.sid.includes("/")).map(event => event.argv!.slice(1));

async function tracedApply(primary: string, directory: string, path: string) {
  const approval = join(directory, "approval.json");
  await writeFile(approval, JSON.stringify(await previewCleanup(primary, path, options)));
  const { result, events } = await traced(primary, directory,
    ["__ide-done", "apply", "--approval-file", approval, "--result-file", join(directory, "result.json"), "--", path]);
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(await absent(path)).toBe(true);
  return started(events);
}

/** The full snapshot check runs between the last network read or hook before removal and the removal. */
function expectCheckBeforeRemoval(runs: readonly string[][], after: (args: string[]) => boolean) {
  const removal = runs.findIndex(args => args.includes("worktree") && args.includes("remove"));
  expect(removal).toBeGreaterThan(0);
  const last = runs.slice(0, removal).findLastIndex(after);
  expect(last).toBeGreaterThan(0);
  const check = runs.slice(last + 1, removal);
  expect(check.filter(args => args.includes("status") && args.includes("--ignored"))).toHaveLength(1);
  expect(check.filter(args => args.includes("diff"))).toHaveLength(2);
}

const network = (args: string[]) => args[0] === "ls-remote" || args[0] === "fetch";

test("one apply starts far fewer Git processes and checks the snapshot right before removal", async () => {
  await withRepository(async (primary, directory) => {
    const { path, remote } = await setup(primary, directory, false);
    // As measured in issue #398: a remote default base, and a deleted upstream.
    await git(primary, "push", "backup", "trunk");
    await git(primary, "remote", "set-head", "backup", "trunk");
    await git(remote, "update-ref", "-d", "refs/heads/feature");
    await writeFile(join(primary, ".timber.toml"), "");
    const runs = await tracedApply(primary, directory, path);
    // Counts the processes Timber started, not Git's own children such as upload-pack.
    // It was 227 for this case before issue #398.
    expect(runs.length).toBeLessThanOrEqual(100);
    expectCheckBeforeRemoval(runs, network);
  });
});

test("the snapshot check before removal follows pre-deletion hooks", async () => {
  await withRepository(async (primary, directory) => {
    const { path } = await setup(primary, directory, true, "git cat-file -t HEAD");
    const runs = await tracedApply(primary, directory, path);
    expectCheckBeforeRemoval(runs, args => args[0] === "cat-file" || network(args));
    expect(runs.some(args => args[0] === "cat-file")).toBe(true);
  });
});

const changes = {
  file: {
    now: (path: string) => writeFile(join(path, "new.txt"), "new"),
    hook: "printf new > new.txt",
  },
  commit: {
    now: (path: string) => git(path, ...identity, "commit", "--allow-empty", "-m", "later"),
    hook: `git ${shellIdentity} commit -q --allow-empty -m later`,
  },
  branch: {
    now: (path: string) => git(path, "switch", "-c", "other"),
    hook: "git switch -q -c other",
  },
  base: {
    now: (_path: string, primary: string) => git(primary, ...identity, "commit", "--allow-empty", "-m", "base moved"),
    hook: `git -C "$TIMBER_REPO" ${shellIdentity} commit -q --allow-empty -m moved`,
  },
  setting: {
    now: (_path: string, primary: string) => writeFile(join(primary, ".timber.toml"), 'base_branch = "trunk"\n[hooks]\npre_delete = ["true"]\n'),
    hook: `printf 'base_branch = "trunk"\\n' > "$TIMBER_REPO/.timber.toml"`,
  },
};
const kinds = Object.keys(changes) as (keyof typeof changes)[];

test.each(kinds)("apply refuses a %s changed after the preview", async kind => {
  await withRepository(async (primary, directory) => {
    const { path } = await setup(primary, directory, true);
    const preview = await previewCleanup(primary, path, options);
    await changes[kind].now(path, primary);
    await expect(applyCleanup(primary, path, preview, io)).rejects.toThrow(changed);
    await retained(primary, path);
  });
});

test.each(kinds)("apply refuses a %s changed by a pre-deletion hook", async kind => {
  await withRepository(async (primary, directory) => {
    const { path } = await setup(primary, directory, true, `printf ran > "$TIMBER_REPO/../hook-ran" && ${changes[kind].hook}`);
    const preview = await previewCleanup(primary, path, options);
    await expect(applyCleanup(primary, path, preview, io)).rejects.toThrow(changed);
    expect(await readFile(join(directory, "hook-ran"), "utf8")).toBe("ran");
    await retained(primary, path);
  });
});

test.each([
  ["deleted", false, `git -C "$TIMBER_REPO/../upstream.git" update-ref -d refs/heads/feature`,
    "Live upstream publication changed after pre-deletion hooks"],
  ["recreated", true, "git push -q backup feature", "Live upstream state changed before removal"],
] as const)("apply refuses an upstream %s by a pre-deletion hook", async (_name, deleted, hook, message) => {
  await withRepository(async (primary, directory) => {
    const { path } = await setup(primary, directory, deleted, hook);
    const preview = await previewCleanup(primary, path, options);
    await expect(applyCleanup(primary, path, preview, io)).rejects.toThrow(message);
    await retained(primary, path);
  });
});

// The preview does not fetch and binds no upstream state: apply judges the upstream it finds.
test.each([["deleted", false], ["recreated", true]] as const)(
  "apply accepts an upstream %s between the preview and apply", async (_name, deleted) => {
    await withRepository(async (primary, directory) => {
      const { path, remote } = await setup(primary, directory, deleted);
      const preview = await previewCleanup(primary, path, options);
      if (deleted) await git(path, "push", "backup", "feature");
      else await git(remote, "update-ref", "-d", "refs/heads/feature");
      await applyCleanup(primary, path, preview, io);
      expect(await absent(path)).toBe(true);
    });
  });

test("a target changed while the base is fetched is refused before any pre-deletion hook", async () => {
  await withRepository(async (primary, directory) => {
    const { path } = await setup(primary, directory, false, `printf ran > "$TIMBER_REPO/../hook-ran"`, "");
    // A remote default base, which apply fetches.
    await git(primary, "push", "backup", "trunk");
    await git(primary, "remote", "set-head", "backup", "trunk");
    const preview = await previewCleanup(primary, path, options);
    // Git runs this for each read of the remote, the first of which follows apply's first check.
    const shell = (value: string) => `'${value.replaceAll("\\", "/")}'`;
    await git(primary, "config", "remote.backup.uploadpack",
      `printf new > ${shell(join(path, "new.txt"))}; git-upload-pack`);
    await expect(applyCleanup(primary, path, preview, io)).rejects.toThrow(changed);
    expect(await absent(join(directory, "hook-ran"))).toBe(true);
    await retained(primary, path);
  });
});

test("apply from inside the target removes it", async () => {
  await withRepository(async (primary, directory) => {
    const { path } = await setup(primary, directory, true);
    const preview = await previewCleanup(path, path, options);
    const result = await applyCleanup(path, path, preview, io);
    expect(result.deletedLocalBranch).toBe("feature");
    expect(await absent(path)).toBe(true);
  });
});

test.each(["unregistered target", "stale snapshot"])("a refused apply records what it had read: %s", async kind => {
  await withRepository(async (primary, directory) => {
    const { path } = await setup(primary, directory, true);
    const approval = join(directory, "approval.json"), resultFile = join(directory, "result.json");
    await writeFile(approval, JSON.stringify(await previewCleanup(primary, path, options)));
    const target = kind === "unregistered target" ? join(directory, "missing") : path;
    if (kind === "stale snapshot") await writeFile(join(path, "new.txt"), "new");
    const applied = await execa(process.execPath,
      [entry, "__ide-done", "apply", "--approval-file", approval, "--result-file", resultFile, "--", target],
      { cwd: primary, reject: false, env: { CI: "true" } });
    expect(applied.exitCode).toBe(1);
    const record = JSON.parse(await readFile(resultFile, "utf8"));
    expect(record).toMatchObject({ command: "done", outcome: "failed", repository: { primaryWorktreeRoot: primary } });
    if (kind === "unregistered target") expect(record.worktree).toBeNull();
    else expect(record.worktree).toMatchObject({ path, branch: "feature" });
    await retained(primary, path);
  });
});
