import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { execa } from "execa";
import {
  cleanupBackups, deleteConfirmedBackup, listBackups, readBackupList, reviewBackupDeletion, setBackupKeep,
} from "../src/backup/lifecycle";
import { createBackup, restoreBackup, type BackupCreateOptions } from "../src/backup/service";
import { discoverRepository } from "../src/git/repository";
import { listWorktrees } from "../src/git/worktrees";
import { git, withRepository } from "./helpers/git";

// A paused rebase is backed up as a Git snapshot (#342): tracked and untracked files, no ignored ones.
const branch = "feature/snapshot";
const identity = ["-c", "user.name=Timber Test", "-c", "user.email=test@example.invalid"];
const posix = process.platform !== "win32";
/** Permission refusals need a filesystem that enforces them for this user. */
const enforced = posix && process.getuid?.() !== 0;

const commitAll = async (cwd: string, message: string) => {
  await git(cwd, "add", "-A");
  await git(cwd, ...identity, "commit", "-m", message);
};

async function put(root: string, path: string, content: string): Promise<void> {
  await fs.mkdir(dirname(join(root, path)), { recursive: true });
  await fs.writeFile(join(root, path), content);
}

/** Rebase `target`, on `branch`, onto a conflicting trunk so it pauses. */
async function pause(target: string): Promise<void> {
  const rebase = await execa("git", [...identity, "rebase", "trunk"], { cwd: target, reject: false, env: { GIT_EDITOR: "true" } });
  expect(rebase.exitCode).not.toBe(0);
}

/** A feature worktree paused on a content conflict and a delete/modify conflict. */
async function pausedWorktree(primary: string, directory: string): Promise<string> {
  await put(primary, ".gitignore", ".env\nignored/\n");
  await put(primary, "removed upstream.txt", "original\n");
  await put(primary, "assumed.txt", "original\n");
  await put(primary, "dir/inner.txt", "tracked inside dir\n");
  await commitAll(primary, "shared files");
  const target = join(directory, "feature worktree");
  await git(primary, "worktree", "add", "-b", branch, target);
  await put(target, "tracked.txt", "feature side\n");
  await put(target, "removed upstream.txt", "changed on feature\n");
  await commitAll(target, "feature edit");
  await put(primary, "tracked.txt", "trunk side\n");
  await git(primary, "rm", "-q", "removed upstream.txt");
  await commitAll(primary, "trunk edit");
  await pause(target);
  return target;
}

function output() {
  let stdout = "", stderr = "";
  return {
    io: { stdout: (text: string) => { stdout += text; }, stderr: (text: string) => { stderr += text; } },
    get stdout() { return stdout; },
    get stderr() { return stderr; },
  };
}

async function select(primary: string, target: string) {
  const repository = await discoverRepository(primary);
  return { repository, selected: (await listWorktrees(repository)).find(tree => tree.path === target)! };
}

const options = (extra: Partial<BackupCreateOptions> = {}): BackupCreateOptions =>
  ({ keep: false, settings: { retentionDays: 7, warningBytes: null }, pausedRebaseBranch: branch, ...extra });

async function backUp(primary: string, target: string, extra: Partial<BackupCreateOptions> = {}) {
  const { repository, selected } = await select(primary, target);
  const report = { id: null as string | null };
  const out = output();
  expect(await createBackup(repository, selected, out.io, options({ report, ...extra }))).toBe(0);
  return { repository, selected, id: report.id!, ref: `refs/timber/backups/${report.id}`, stdout: out.stdout };
}

async function restore(primary: string, id: string, destination: string): Promise<string> {
  const out = output();
  expect(await restoreBackup(await discoverRepository(primary), id, destination, primary, out.io)).toBe(0);
  return out.stdout;
}

const snapshotPaths = async (primary: string, ref: string) =>
  (await git(primary, "ls-tree", "-r", "-z", "--name-only", ref)).split("\0").filter(Boolean);
const timberRefs = (primary: string) => git(primary, "for-each-ref", "--format=%(refname)", "refs/timber/");
const stored = (primary: string) => fs.readdir(join(primary, ".git/timber/backups")).catch(() => [] as string[]);
const gitDirectory = (target: string) => git(target, "rev-parse", "--absolute-git-dir");

/** Index bytes, rebase state, refs outside Timber and status: what a backup must not change. */
async function untouched(primary: string, target: string) {
  const admin = await gitDirectory(target);
  const state = join(admin, "rebase-merge");
  return {
    index: await fs.readFile(join(admin, "index")),
    rebase: await Promise.all((await fs.readdir(state)).sort().map(async name => [name, await fs.readFile(join(state, name), "utf8")])),
    refs: (await git(primary, "for-each-ref", "--format=%(refname) %(objectname)")).split("\n")
      .filter(line => !line.startsWith("refs/timber/")),
    head: await git(target, "rev-parse", "HEAD"),
    status: await git(target, "status", "--porcelain=v2", "--ignored", "--untracked-files=all"),
  };
}

test("the snapshot holds tracked and untracked files as they are on disk, and changes nothing", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    await put(target, ".env", "SECRET=1\n");
    await put(target, "ignored/build.bin", "ignored\n");
    await put(target, "ignored/forced.txt", "ignored but staged\n");
    await git(target, "add", "-f", "ignored/forced.txt");
    await put(target, "untracked file.txt", "untracked\n");
    await put(target, "run.sh", "#!/bin/sh\n");
    await fs.chmod(join(target, "run.sh"), 0o755);
    await git(target, "update-index", "--assume-unchanged", "assumed.txt");
    await put(target, "assumed.txt", "edited but assumed unchanged\n");
    await fs.rm(join(target, "old name.txt"));
    // Git sees dir/inner.txt as deleted; the backup must not read through the link.
    await put(directory, "outside/inner.txt", "outside the worktree\n");
    await fs.rm(join(target, "dir"), { recursive: true });
    await fs.symlink(join(directory, "outside"), join(target, "dir"));
    await fs.symlink("tracked.txt", join(target, "relative link"));
    await git(target, "init", "-q", "vendor/empty repo");
    await git(target, "init", "-q", "vendor/nested");
    await put(target, "vendor/nested/own.txt", "nested repository\n");
    await commitAll(join(target, "vendor/nested"), "nested");
    const oddNames = posix ? ["new\nline.txt", "back\\slash.txt", "\"quoted.txt", "tab\there.txt", "trailing\r"] : [];
    for (const name of oddNames) await put(target, name, `content of ${JSON.stringify(name)}\n`);
    const conflicted = await fs.readFile(join(target, "tracked.txt"), "utf8");
    expect(conflicted).toContain("<<<<<<<");
    const before = await untouched(primary, target);

    const { id, ref, stdout } = await backUp(primary, target);

    expect(await untouched(primary, target)).toEqual(before);
    expect(stdout).toContain(`Backing up ${target}, tracked and untracked files (ignored files are not included)...\n`);
    expect(stdout).toContain("Ignored files, such as .env, are not included in this backup.");
    expect(await git(primary, "rev-parse", `${ref}^`)).toBe(before.head);
    expect((await snapshotPaths(primary, ref)).sort()).toEqual([
      ".gitignore", "assumed.txt", "dir", "ignored/forced.txt", "relative link", "removed upstream.txt", "run.sh",
      "tracked.txt", "untracked file.txt", ...oddNames,
    ].sort());

    const destination = join(directory, "restored");
    expect(await restore(primary, id, destination)).toContain("Ignored files were not in this backup.");
    const read = (path: string) => fs.readFile(join(destination, path), "utf8");
    expect(await read("tracked.txt")).toBe(conflicted);
    expect(await read("removed upstream.txt")).toBe("changed on feature\n");
    expect(await read("assumed.txt")).toBe("edited but assumed unchanged\n");
    expect(await read("ignored/forced.txt")).toBe("ignored but staged\n");
    expect(await read("untracked file.txt")).toBe("untracked\n");
    for (const name of oddNames) expect(await read(name)).toBe(`content of ${JSON.stringify(name)}\n`);
    if (posix) expect((await fs.lstat(join(destination, "run.sh"))).mode & 0o100).toBe(0o100);
    expect(await fs.readlink(join(destination, "relative link"))).toBe("tracked.txt");
    expect(await fs.readlink(join(destination, "dir"))).toBe(join(directory, "outside"));
    expect(await fs.readdir(destination)).not.toContain("old name.txt");
    expect(await fs.readdir(destination)).not.toContain(".env");
    expect(await git(destination, "rev-parse", "HEAD")).toBe(before.head);
  });
});

test("clean filters, line-ending conversion and ident are not applied, on backup or restore", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    const marker = join(directory, "filter ran");
    await git(primary, "config", "core.autocrlf", "true");
    await git(primary, "config", "filter.loud.clean", `touch '${marker}'; tr a-z A-Z`);
    await git(primary, "config", "filter.loud.smudge", `touch '${marker}'; tr A-Z a-z`);
    const files: Record<string, string> = {
      ".gitattributes": "*.filtered filter=loud\n*.ident ident\n*.unix text eol=lf\n",
      "windows.txt": "one\r\ntwo\r\n", "mixed.unix": "one\r\ntwo\n", "note.filtered": "Mixed Case\n",
      "version.ident": "$Id: 0123456789 $\n",
    };
    for (const [name, content] of Object.entries(files)) await put(target, name, content);
    const { repository, selected } = await select(primary, target);
    await fs.rm(marker, { force: true });
    const report = { id: null as string | null };
    expect(await createBackup(repository, selected, output().io, options({ report }))).toBe(0);
    const destination = join(directory, "restored");
    await restore(primary, report.id!, destination);
    for (const [name, content] of Object.entries(files)) {
      expect(await fs.readFile(join(destination, name), "utf8")).toBe(content);
    }
    expect(await Bun.file(marker).exists()).toBe(false);
  });
});

test("a submodule is recorded at its checked-out commit, without its files", async () => {
  await withRepository(async (primary, directory) => {
    const library = join(directory, "library");
    await git(directory, "init", "-q", library);
    await put(library, "code.txt", "one\n");
    await commitAll(library, "one");
    const first = await git(library, "rev-parse", "HEAD");
    await git(primary, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "populated");
    await git(primary, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "empty");
    await commitAll(primary, "submodules");
    const target = await pausedWorktree(primary, directory);
    await git(target, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init", "populated");
    await put(join(target, "populated"), "code.txt", "two\n");
    await commitAll(join(target, "populated"), "two");
    const moved = await git(join(target, "populated"), "rev-parse", "HEAD");
    await put(join(target, "populated"), "uncommitted.txt", "not backed up\n");

    const { id, ref } = await backUp(primary, target);
    expect(await git(primary, "ls-tree", ref, "populated", "empty")).toBe(
      `160000 commit ${first}\tempty\n160000 commit ${moved}\tpopulated`);
    const destination = join(directory, "restored");
    await restore(primary, id, destination);
    expect(await fs.readdir(join(destination, "populated"))).toEqual([]);
  });
});

test("a Git directory inside the worktree under another name is left out", async () => {
  await withRepository(async (_primary, directory) => {
    const work = join(directory, "separate");
    await git(directory, "init", "-q", "-b", "trunk", `--separate-git-dir=${join(work, "store")}`, work);
    await git(work, "config", "maintenance.auto", "false");
    await put(work, "tracked.txt", "original\n");
    await git(work, "add", "tracked.txt");
    await git(work, ...identity, "commit", "-m", "initial");
    await git(work, "checkout", "-q", "-b", branch);
    await put(work, "tracked.txt", "feature side\n");
    await git(work, ...identity, "commit", "-am", "feature");
    await git(work, "checkout", "-q", "trunk");
    await put(work, "tracked.txt", "trunk side\n");
    await git(work, ...identity, "commit", "-am", "trunk");
    await git(work, "checkout", "-q", branch);
    await pause(work);
    const { ref } = await backUp(work, work);
    expect(await snapshotPaths(work, ref)).toEqual(["tracked.txt"]);
  });
});

/** The backup refuses with `message`, leaving no ref, no storage and an unchanged index. */
async function expectRefusal(primary: string, target: string, message: string): Promise<void> {
  const { repository, selected } = await select(primary, target);
  const index = await fs.readFile(join(await gitDirectory(target), "index"));
  const report = { id: null as string | null };
  await expect(createBackup(repository, selected, output().io, options({ report }))).rejects.toThrow(message);
  expect(report.id).toBeNull();
  expect(await stored(primary)).toEqual([]);
  expect(await timberRefs(primary)).toBe("");
  expect(await fs.readFile(join(await gitDirectory(target), "index"))).toEqual(index);
}

test.skipIf(!enforced)("a directory or file that cannot be read refuses the whole backup", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    await put(target, "private/untracked.txt", "cannot be listed\n");
    await fs.chmod(join(target, "private"), 0o000);
    try { await expectRefusal(primary, target, "Cannot read a directory in the worktree"); }
    finally { await fs.chmod(join(target, "private"), 0o755); }
    await fs.chmod(join(target, "private/untracked.txt"), 0o000);
    await expectRefusal(primary, target, "Git could not read or store the worktree");
  });
});

test.skipIf(!posix)("a name Git cannot store and an unsupported file type refuse the whole backup", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    await put(target, "git~1", "refused by core.protectNTFS\n");
    await expectRefusal(primary, target, "a file name Git cannot store");
    await fs.rm(join(target, "git~1"));
    await fs.rm(join(target, "assumed.txt"));
    await execa("mkfifo", [join(target, "assumed.txt")]);
    await expectRefusal(primary, target, "unsupported file type");
  });
});

test("a failure after the ref is created removes the ref and the private directory", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    const actualRename = fs.rename;
    const intercept = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(from).includes(".incomplete-")) {
        expect(await timberRefs(primary)).not.toBe("");
        throw new Error("synthetic publish failure");
      }
      return actualRename(from, to);
    });
    try { await expectRefusal(primary, target, "Could not publish the backup"); }
    finally { intercept.mockRestore(); }
  });
});

test("ignored files do not count towards the storage warning, and progress is cleared", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    await put(target, "ignored/large.bin", "x".repeat(100_000));
    const events: string[] = [];
    await backUp(primary, target, {
      settings: { retentionDays: 7, warningBytes: 50_000 },
      progress: { update: phase => { events.push(phase); }, clear: () => { events.push("clear"); } },
    });
    expect(events).toContain("Copying");
    expect(events.at(-1)).toBe("clear");
  });
});

test("list, keep, app delete, done and cleanup handle a snapshot backup", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    const head = await git(target, "rev-parse", "HEAD");
    const first = await backUp(primary, target);
    const repository = first.repository;
    const listed = output();
    expect(await listBackups(repository, listed.io)).toBe(0);
    expect(listed.stdout).toContain(first.id);
    expect(listed.stdout).toContain("Contents: tracked and untracked files; ignored files not included");
    expect((await readBackupList(primary, discoverRepository)).backups).toEqual([expect.objectContaining({ id: first.id, commit: head })]);
    for (const keep of [true, false]) {
      expect(await setBackupKeep(repository, first.id, keep, output().io)).toBe(0);
    }
    const [entry] = (await readBackupList(primary, discoverRepository)).backups;
    await git(target, "rebase", "--abort");
    expect(await deleteConfirmedBackup(repository, first.id, entry!.recordSha256, output().io)).toBe(0);
    expect(await timberRefs(primary)).toBe("");
    expect(await stored(primary)).toEqual([]);

    await pause(target);
    const second = await backUp(primary, target);
    await git(target, "rebase", "--abort");
    expect(await reviewBackupDeletion(repository, { all: true }, output().io, async () => "y")).toBe(0);
    expect(await timberRefs(primary)).toBe("");
    expect(await stored(primary)).toEqual([]);

    await pause(target);
    const third = await backUp(primary, target);
    expect(third.id).not.toBe(second.id);
    await git(target, "rebase", "--abort");
    // Retention starts when the abort is observed; a week later the backup has expired.
    expect(await cleanupBackups(repository, output().io)).toBe(0);
    expect(await stored(primary)).toEqual([third.id]);
    expect(await cleanupBackups(repository, output().io, new Date(Date.now() + 8 * 24 * 60 * 60 * 1000))).toBe(0);
    expect(await timberRefs(primary)).toBe("");
    expect(await stored(primary)).toEqual([]);
  });
});

test("an interrupted deletion of a snapshot backup is finished by backup done", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    const { repository, id } = await backUp(primary, target);
    await git(target, "rebase", "--abort");
    const root = join(primary, ".git/timber/backups");
    await fs.rename(join(root, id), join(root, `.deleting-${id}`));
    expect(await reviewBackupDeletion(repository, { all: true }, output().io, async () => "y")).toBe(0);
    expect(await timberRefs(primary)).toBe("");
    expect(await stored(primary)).toEqual([]);
  });
});

test("a moved ref or a missing object makes a snapshot unrestorable, without creating anything", async () => {
  await withRepository(async (primary, directory) => {
    const target = await pausedWorktree(primary, directory);
    await put(target, "only in the backup.txt", "unique content\n");
    const { repository, id, ref } = await backUp(primary, target);
    await git(target, "rebase", "--abort");
    const worktrees = await git(primary, "worktree", "list", "--porcelain");
    const destination = join(directory, "restored");
    const refused = async (message: string) => {
      await expect(restoreBackup(repository, id, destination, primary, output().io)).rejects.toThrow(message);
      expect(await git(primary, "worktree", "list", "--porcelain")).toBe(worktrees);
      expect(await git(primary, "for-each-ref", "--format=%(refname)", "refs/heads/recovery/")).toBe("");
    };
    const snapshot = await git(primary, "rev-parse", ref);
    const blob = await git(primary, "rev-parse", `${ref}:only in the backup.txt`);

    await git(primary, "update-ref", ref, "trunk");
    await refused("private Git ref is missing or no longer names its commit");
    const listed = output();
    await listBackups(repository, listed.io);
    expect(listed.stdout).toContain("private Git ref is missing or no longer names its commit");
    expect(await reviewBackupDeletion(repository, { all: true }, output().io, async () => "y")).toBe(0);
    expect(await stored(primary)).toEqual([id]);
    expect(await git(primary, "rev-parse", ref)).toBe(await git(primary, "rev-parse", "trunk"));

    await git(primary, "update-ref", ref, snapshot);
    await fs.rm(join(primary, ".git/objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    await refused("Backup snapshot is incomplete or does not match its record");
  });
});

test("a paused-rebase backup made as a file copy by an earlier release still lists, expires and restores", async () => {
  await withRepository(async (primary, directory) => {
    const target = join(directory, "earlier worktree");
    await git(primary, "worktree", "add", "-b", branch, target);
    await put(target, ".env", "SECRET=1\n");
    const { repository, selected } = await select(primary, target);
    const report = { id: null as string | null };
    expect(await createBackup(repository, selected, output().io,
      { keep: false, settings: { retentionDays: 7, warningBytes: null }, report })).toBe(0);
    const path = join(primary, ".git/timber/backups", report.id!, "record.json");
    const record = JSON.parse(await fs.readFile(path, "utf8")) as Record<string, unknown>;
    await fs.writeFile(path, JSON.stringify({ ...record, origin: "rebase", retentionStartedAt: null }) + "\n");

    const destination = join(directory, "restored");
    await restore(primary, report.id!, destination);
    expect(await fs.readFile(join(destination, ".env"), "utf8")).toBe("SECRET=1\n");

    // The reflog entry of an aborted rebase of this branch starts its retention, as for a new snapshot.
    await put(target, "tracked.txt", "feature side\n");
    await git(target, ...identity, "commit", "-am", "feature");
    await put(primary, "tracked.txt", "trunk side\n");
    await git(primary, ...identity, "commit", "-am", "trunk");
    await pause(target);
    await git(target, "rebase", "--abort");
    expect(await cleanupBackups(repository, output().io)).toBe(0);
    expect(JSON.parse(await fs.readFile(path, "utf8"))).toMatchObject({ version: 2, retentionStartedAt: expect.any(String) });
    expect(await cleanupBackups(repository, output().io, new Date(Date.now() + 8 * 24 * 60 * 60 * 1000))).toBe(0);
    expect(await stored(primary)).toEqual([]);
    expect(await timberRefs(primary)).toBe("");
  });
});
