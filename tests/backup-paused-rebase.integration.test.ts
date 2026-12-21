import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { createBackup } from "../src/backup/service";
import { discoverRepository } from "../src/git/repository";
import { listWorktrees } from "../src/git/worktrees";
import { git, withRepository } from "./helpers/git";

// `backup create --paused-rebase` (#312): the backup `timber rebase --resolve` makes, for app consumers.
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const cli = (cwd: string, args: string[], configHome = "/nonexistent/timber-test-config") =>
  execa(process.execPath, ["--no-env-file", entry, ...args], {
    cwd, reject: false, timeout: 15_000, env: { CI: "true", GIT_EDITOR: "false", XDG_CONFIG_HOME: configHome },
  });
const identity = ["-c", "user.name=Timber Test", "-c", "user.email=test@example.invalid"];
const branch = "feature/paused-backup";
const secret = "SYNTHETIC_TOKEN=paused-backup-not-a-real-secret\n";

/** A feature worktree with an ignored secret, paused on a conflicting rebase onto trunk. */
async function pausedWorktree(primary: string, directory: string): Promise<string> {
  const target = join(directory, "feature worktree");
  await git(primary, "worktree", "add", "-b", branch, target);
  await fs.writeFile(join(target, ".env"), secret);
  await fs.writeFile(join(target, "tracked.txt"), "feature side\n");
  await git(target, "add", "tracked.txt");
  await git(target, ...identity, "commit", "-m", "feature edit");
  await fs.writeFile(join(primary, "tracked.txt"), "trunk side\n");
  await git(primary, "add", "tracked.txt");
  await git(primary, ...identity, "commit", "-m", "trunk edit");
  const rebase = await execa("git", [...identity, "rebase", "trunk"], { cwd: target, reject: false, env: { GIT_EDITOR: "true" } });
  expect(rebase.exitCode).not.toBe(0);
  expect(await git(target, "diff", "--name-only", "--diff-filter=U")).toBe("tracked.txt");
  return target;
}

async function backupEntries(primary: string): Promise<string[]> {
  try { return (await fs.readdir(join(primary, ".git/timber/backups"))).sort(); }
  catch { return []; }
}

async function timberRefs(primary: string): Promise<string> {
  return git(primary, "for-each-ref", "--format=%(refname)", "refs/timber/");
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(path, "utf8")) as Record<string, unknown>;
}

test("--paused-rebase backs up a paused rebase by branch, without its ignored files, and lists it", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    const head = await git(target, "rev-parse", "HEAD");
    const created = await cli(primary, ["backup", "create", "--paused-rebase", branch]);
    expect(created.stderr).toBe("");
    expect(created.exitCode).toBe(0);
    expect(created.stdout).toContain(`Branch: ${branch} (paused rebase)`);
    const id = /^Backup created: (\S+)$/mu.exec(created.stdout)?.[1];
    expect(id).toBeDefined();
    const stored = join(primary, ".git/timber/backups", id!);
    expect(await readJson(join(stored, "record.json"))).toMatchObject({ origin: "rebase", branch, commit: head, retentionStartedAt: null });
    expect(created.stdout).toContain("Ignored files, such as .env, are not included in this backup.");
    expect(await fs.readdir(stored)).toEqual(["record.json"]);
    const files = await git(primary, "ls-tree", "-r", "--name-only", `refs/timber/backups/${id}`);
    expect(files.split("\n")).toContain("tracked.txt");
    expect(files).not.toContain(".env");
    const listed = JSON.parse((await cli(primary, ["backup", "list", "--json"])).stdout) as { backups: { id: string; branch: string }[] };
    expect(listed.backups).toEqual([expect.objectContaining({ id, branch })]);
    // The paused rebase is left exactly as it was.
    expect(await git(target, "diff", "--name-only", "--diff-filter=U")).toBe("tracked.txt");
    expect(await git(target, "rev-parse", "HEAD")).toBe(head);
  });
});

test("--paused-rebase takes the worktree's absolute path too", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    const created = await cli(primary, ["backup", "create", "--paused-rebase", target]);
    expect(created.exitCode).toBe(0);
    expect(created.stdout).toContain(`Branch: ${branch} (paused rebase)`);
    expect(await backupEntries(primary)).toHaveLength(1);
  });
});

test("without --paused-rebase a paused rebase is still refused with today's message", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    const refused = await cli(primary, ["backup", "create", target]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("An existing rebase operation is in progress at");
    expect(refused.stderr).toContain("finish or abort it explicitly before backing up.");
    expect(await backupEntries(primary)).toEqual([]);
    expect(await timberRefs(primary)).toBe("");
  });
});

test("--paused-rebase refuses, creating nothing, where no rebase is paused", async () => {
  await withRepository(async (primary, directory) => {
    const target = join(directory, "idle worktree");
    await git(primary, "worktree", "add", "-b", "feature/idle", target);
    const refused = await cli(primary, ["backup", "create", "--paused-rebase", target]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("Expected a paused rebase at");
    expect(refused.stderr).toContain("no backup was created.");
    expect(await backupEntries(primary)).toEqual([]);
    expect(await timberRefs(primary)).toBe("");
  });
});

test("--paused-rebase refuses a locked worktree, creating nothing", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    await git(primary, "worktree", "lock", target);
    const refused = await cli(primary, ["backup", "create", "--paused-rebase", target]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("missing, stale or locked");
    expect(await backupEntries(primary)).toEqual([]);
    expect(await timberRefs(primary)).toBe("");
  });
});

test("a paused rebase of another branch is refused, creating nothing", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    const repository = await discoverRepository(primary);
    const selected = (await listWorktrees(repository)).find(tree => tree.path === target)!;
    const io = { stdout: () => {}, stderr: () => {} };
    await expect(createBackup(repository, selected, io,
      { keep: false, settings: { retentionDays: 7, warningBytes: null }, pausedRebaseBranch: "feature/other" }))
      .rejects.toThrow("The paused rebase belongs to another branch; no backup was created.");
    expect(await backupEntries(primary)).toEqual([]);
    expect(await timberRefs(primary)).toBe("");
  });
});

test("--result-file records a created backup and prints no record to stdout", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    const head = await git(target, "rev-parse", "HEAD");
    const resultFile = join(directory, "create.json");
    const created = await cli(primary, ["backup", "create", "--paused-rebase", "--result-file", resultFile, target]);
    expect(created.exitCode).toBe(0);
    expect(created.stdout).not.toContain("schemaVersion");
    const [id] = await backupEntries(primary);
    expect(await readJson(resultFile)).toMatchObject({
      schemaVersion: 1, command: "backup-create", outcome: "succeeded", exitCode: 0, worktree: null, materialized: false, diagnostic: null,
      backupCreate: { result: "created", id, pausedRebase: true, worktree: target, branch, commit: head },
    });
  });
});

test("--result-file records a refusal that created nothing", async () => {
  await withRepository(async (primary, directory) => {
    const target = join(directory, "idle worktree");
    await git(primary, "worktree", "add", "-b", "feature/idle", target);
    const resultFile = join(directory, "refused.json");
    const refused = await cli(primary, ["backup", "create", "--paused-rebase", "--result-file", resultFile, target]);
    expect(refused.exitCode).toBe(1);
    const record = await readJson(resultFile);
    expect(record).toMatchObject({
      command: "backup-create", outcome: "failed", exitCode: 1,
      backupCreate: { result: "refused", id: null, pausedRebase: true, worktree: null, branch: null, commit: null },
    });
    expect(record.diagnostic).toContain("Expected a paused rebase at");
    expect(await backupEntries(primary)).toEqual([]);
  });
});

test("--result-file refuses an existing file before any backup work", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    const resultFile = join(directory, "taken.json");
    await fs.writeFile(resultFile, "keep\n");
    const refused = await cli(primary, ["backup", "create", "--paused-rebase", "--result-file", resultFile, target]);
    expect(refused.exitCode).not.toBe(0);
    expect(await fs.readFile(resultFile, "utf8")).toBe("keep\n");
    expect(await backupEntries(primary)).toEqual([]);
  });
});

test("--paused-rebase refuses a stale worktree with the stale refusal, creating nothing", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    await fs.rename(target, join(directory, "moved away"));
    const refused = await cli(primary, ["backup", "create", "--paused-rebase", target]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("missing, stale or locked");
    expect(await backupEntries(primary)).toEqual([]);
    expect(await timberRefs(primary)).toBe("");
  });
});

test("--paused-rebase refuses a locked idle worktree as locked, not as missing a rebase", async () => {
  await withRepository(async (primary, directory) => {
    const target = join(directory, "idle worktree");
    await git(primary, "worktree", "add", "-b", "feature/idle", target);
    await git(primary, "worktree", "lock", target);
    const refused = await cli(primary, ["backup", "create", "--paused-rebase", target]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("missing, stale or locked");
    expect(refused.stderr).not.toContain("Expected a paused rebase");
  });
});

test("--paused-rebase names the apply backend when the rebase was paused by it", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    await git(target, "rebase", "--abort");
    const rebase = await execa("git", [...identity, "rebase", "--apply", "trunk"], { cwd: target, reject: false, env: { GIT_EDITOR: "true" } });
    expect(rebase.exitCode).not.toBe(0);
    const refused = await cli(primary, ["backup", "create", "--paused-rebase", target]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("uses Git's apply backend");
    expect(await backupEntries(primary)).toEqual([]);
  });
});

test("--paused-rebase refuses a rebase started from a detached HEAD, whose branch cannot be read", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    await git(target, "rebase", "--abort");
    await git(target, "checkout", "--detach");
    const rebase = await execa("git", [...identity, "rebase", "trunk"], { cwd: target, reject: false, env: { GIT_EDITOR: "true" } });
    expect(rebase.exitCode).not.toBe(0);
    const refused = await cli(primary, ["backup", "create", "--paused-rebase", target]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("Cannot identify the paused rebase's branch; no backup was created.");
    expect(await backupEntries(primary)).toEqual([]);
  });
});

test("--result-file records a storage warning without a terminal as a refusal that says so", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    const configHome = join(directory, "config home");
    await fs.mkdir(join(configHome, "timber"), { recursive: true });
    await fs.writeFile(join(configHome, "timber/config.toml"), 'backup_storage_warning = "1B"\n');
    const resultFile = join(directory, "warned.json");
    const refused = await cli(primary, ["backup", "create", "--paused-rebase", "--result-file", resultFile, target], configHome);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("Backup storage warning");
    const record = await readJson(resultFile);
    expect(record).toMatchObject({ outcome: "failed", backupCreate: { result: "refused", id: null } });
    expect(record.diagnostic).toContain("backup_storage_warning");
    expect(await backupEntries(primary)).toEqual([]);
  });
});

test("--result-file records an ordinary backup without --paused-rebase", async () => {
  await withRepository(async (primary, directory) => {
    const target = join(directory, "idle worktree");
    await git(primary, "worktree", "add", "-b", "feature/idle", target);
    const resultFile = join(directory, "plain.json");
    const created = await cli(primary, ["backup", "create", "--result-file", resultFile, "feature/idle"]);
    expect(created.exitCode).toBe(0);
    const [id] = await backupEntries(primary);
    expect(await readJson(resultFile)).toMatchObject({
      outcome: "succeeded", backupCreate: { result: "created", id, pausedRebase: false, worktree: target, branch: "feature/idle" },
    });
  });
});
