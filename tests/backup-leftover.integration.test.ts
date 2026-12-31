import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { execa } from "execa";
import { inspectLeftover, ownerFile, writeOwner } from "../src/backup/leftover";
import type { BackupListRecord } from "../src/backup/lifecycle";
import { runAppBackup } from "../src/commands/app-backup";
import {
  admin, backup, cli, entries, feature, pausedRebase, prompt, review, root, secret, spawnCli, storageSnapshot, timberRefs,
} from "./helpers/backup";
import { git, withRepository } from "./helpers/git";
import { makePrivate } from "./helpers/platform";

/* Forced stops use a Git wrapper script, which Windows cannot run. */
const posix = process.platform !== "win32";
const removableReason = "incomplete creation left by an interrupted backup; not a usable backup";
const runningReason = "incomplete creation of a backup that is still being made";
const recentReason = "incomplete creation that may still be running; not removable until nothing in it has changed for 24 hours";
const fixtureId = "20260101T000000Z-0000000a";

const killAfterCopy = 'if ls "$TIMBER_BACKUPS"/.incomplete-*/000001 >/dev/null 2>&1; then kill -9 $PPID; exit 1; fi';
const killAt = (pattern: string) => `case "$*" in *"${pattern}"*) "$TIMBER_REAL_GIT" "$@"; kill -9 $PPID; exit 1 ;; esac`;
const killAfterRef = killAt("update-ref -m timber backup create");

/** Put a script ahead of Git for one CLI run, so it can stop or pause Timber at an exact step. */
async function gitWrapper(primary: string, directory: string, script: string): Promise<Record<string, string>> {
  const bin = join(directory, "git wrapper");
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(join(bin, "git"), `#!/bin/sh\n${script}\nexec "$TIMBER_REAL_GIT" "$@"\n`);
  await fs.chmod(join(bin, "git"), 0o755);
  return { PATH: `${bin}${delimiter}${process.env.PATH}`, TIMBER_REAL_GIT: Bun.which("git")!, TIMBER_BACKUPS: root(primary),
    TIMBER_FLAG: join(directory, "flag") };
}

function leftoverAt(primary: string, id: string) {
  return { id, name: `.incomplete-${id}`, directory: join(root(primary), `.incomplete-${id}`) };
}

/** Kill a real `backup create` with SIGKILL, which no handler can clean up after. */
async function interrupted(primary: string, directory: string, script: string, args = ["feature/lifecycle"]) {
  const before = await entries(primary);
  const killed = await spawnCli(primary, ["backup", "create", ...args], await gitWrapper(primary, directory, script));
  expect(killed.signal).toBe("SIGKILL");
  const made = (await entries(primary)).filter(name => !before.includes(name));
  expect(made).toEqual([expect.stringMatching(/^\.incomplete-/u)]);
  return leftoverAt(primary, made[0]!.slice(".incomplete-".length));
}

/** A leftover as a release without an owner file leaves one. */
async function unmarked(primary: string, id = fixtureId, files: Record<string, string> = { "000001": secret }) {
  const leftover = leftoverAt(primary, id);
  await fs.mkdir(leftover.directory, { recursive: true, mode: 0o700 });
  await makePrivate(dirname(root(primary)), root(primary), leftover.directory);
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(join(leftover.directory, name), content, { mode: 0o600 });
    await makePrivate(join(leftover.directory, name));
  }
  return leftover;
}

async function changedAt(directory: string, when: Date): Promise<void> {
  for (const name of await fs.readdir(directory)) await fs.utimes(join(directory, name), when, when);
  await fs.utimes(directory, when, when);
}
const age = (directory: string) => changedAt(directory, new Date(Date.now() - 2 * 24 * 60 * 60 * 1000));

async function listJson(primary: string): Promise<BackupListRecord> {
  return JSON.parse((await cli(primary, "backup", "list", "--json")).stdout) as BackupListRecord;
}

async function judged(primary: string, name: string) {
  return (await listJson(primary)).notUsable.find(item => item.name === name);
}

/** Answer no to everything, to see what would have been offered. */
async function declineAll(primary: string) {
  const asked: string[] = [];
  const result = await review(primary, false, async question => { asked.push(question); return ""; });
  return { ...result, asked };
}

async function appDelete(primary: string, directory: string, name: string) {
  let stdout = "";
  const io = { stdout: (text: string) => { stdout += text; }, stderr: () => {} };
  const resultFile = join(directory, `result-${Bun.randomUUIDv7()}.json`);
  let error = "";
  try { await runAppBackup("delete", { name, resultFile }, { cwd: primary, io }); }
  catch (caught) { error = (caught as Error).message; }
  const record = JSON.parse(await fs.readFile(resultFile, "utf8")) as { backupDelete: Record<string, unknown> };
  return { stdout, error, record };
}

test.skipIf(!posix).each([
  ["before its record was written", killAfterCopy, false],
  ["after its private ref was created", killAfterRef, true],
])("a backup killed %s is marked removable, and done removes it only after y", async (_name, script, hasRef) => {
  await withRepository(async (primary, directory) => {
    await feature(primary, directory);
    const published = await backup(primary, "feature/lifecycle");
    const { id, name, directory: left } = await interrupted(primary, directory, script);
    expect((await timberRefs(primary)).includes(id)).toBe(hasRef);

    expect((await listJson(primary)).notUsable).toEqual([{ name, reason: removableReason, removable: true }]);
    const listed = await cli(primary, "backup", "list");
    expect(listed.stdout).toContain(`Interrupted backups (remove with timber backup done):\n  ${name}: ${removableReason}\n`);
    expect(listed.stdout).not.toContain("Not usable (");

    const before = await storageSnapshot(primary);
    const refs = await timberRefs(primary);
    const kept = await declineAll(primary);
    expect(kept.asked).toEqual([published, id].map(each => expect.stringContaining(`Delete backup ${each}?`)));
    expect(kept.stdout).toContain(`${id}\n  Interrupted backup, cannot be restored: ${left} remains\n  Size: `);
    expect(kept.stdout.includes("  Branch: feature/lifecycle\n  Created: ")).toBe(true);
    expect(kept.stdout).not.toContain("Not usable");
    expect(await storageSnapshot(primary)).toEqual(before);
    expect(await timberRefs(primary)).toBe(refs);

    const result = await review(primary, false, prompt(["", "y"]).ask);
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(result.stdout).toContain(`Deleted backup ${id}\n`);
    expect(await entries(primary)).toEqual([published]);
    expect(await timberRefs(primary)).toBe(`refs/timber/backups/${published} ${await git(primary, "rev-parse", "HEAD")}`);
  });
});

test.skipIf(!posix)("a killed paused-rebase snapshot, with its temporary index, can be removed", async () => {
  await withRepository(async (primary, directory) => {
    const target = await feature(primary, directory);
    await pausedRebase(primary, target);
    const { id, directory: left } = await interrupted(primary, directory, killAt("update-index"), ["--paused-rebase", target]);
    expect((await fs.readdir(left)).some(name => name === "index" || name === "index.lock")).toBe(true);
    const result = await review(primary, false, prompt(["y"]).ask);
    expect(result.stdout).toContain(`Deleted backup ${id}\n`);
    expect(await entries(primary)).toEqual([]);
  });
});

test.skipIf(!posix)("a backup that is still being made is never offered or removed", async () => {
  await withRepository(async (primary, directory) => {
    await feature(primary, directory);
    const env = await gitWrapper(primary, directory, [
      'case "$*" in *"update-ref -m timber backup create"*)',
      '  "$TIMBER_REAL_GIT" "$@" || exit 1; : > "$TIMBER_FLAG.paused"; waited=0',
      '  while [ ! -e "$TIMBER_FLAG.go" ] && [ $waited -lt 200 ]; do sleep 0.05; waited=$((waited + 1)); done',
      "  exit 0 ;;",
      "esac",
    ].join("\n"));
    const creating = spawnCli(primary, ["backup", "create", "feature/lifecycle"], env);
    while (!await Bun.file(`${env.TIMBER_FLAG}.paused`).exists()) await Bun.sleep(25);
    const { id, name, directory: left } = leftoverAt(primary, (await entries(primary))[0]!.slice(".incomplete-".length));
    // Old files must not matter while the process that owns them is running.
    await age(left);
    const before = await storageSnapshot(primary);
    const refs = await timberRefs(primary);

    expect(await judged(primary, name)).toEqual({ name, reason: runningReason, removable: false });
    const done = await review(primary, true, prompt([]).ask);
    expect(done.stdout).toContain(`Not usable, not offered: ${name} (${runningReason})`);
    expect(done.stdout).toContain("No backups are eligible for deletion");
    expect((await appDelete(primary, directory, name)).error).toContain(`it is not removable: ${runningReason}`);
    expect(await storageSnapshot(primary)).toEqual(before);
    expect(await timberRefs(primary)).toBe(refs);

    await fs.writeFile(`${env.TIMBER_FLAG}.go`, "");
    expect((await creating).exitCode).toBe(0);
    // The published backup holds no owner file, so it is exactly what earlier releases read.
    expect(await fs.readdir(join(root(primary), id))).not.toContain(ownerFile);
    expect((await listJson(primary)).backups.map(item => item.id)).toEqual([id]);
  });
});

test("--all counts and sizes leftovers with the backups, and one y deletes them together", async () => {
  await withRepository(async (primary, directory) => {
    await feature(primary, directory);
    const published = await backup(primary, "feature/lifecycle");
    const { id, directory: left } = await unmarked(primary, fixtureId, { "000001": "x".repeat(3000) });
    await age(left);

    const declined = prompt([""]);
    const cancelled = await review(primary, true, declined.ask);
    expect(declined.asked).toEqual([expect.stringContaining("Delete all 2 backups (")]);
    expect(cancelled.stdout).toContain("Selected 2 eligible backups (");
    expect(cancelled.stdout).toContain(`  ${id} interrupted backup 2.9 KiB\n`);
    expect(await entries(primary)).toEqual([`.incomplete-${id}`, published]);

    const result = await review(primary, true, prompt(["y"]).ask);
    expect(result.stdout).toContain("Deleted 2 backups.");
    expect(await entries(primary)).toEqual([]);
  });
});

test("a leftover without an owner is removable only after 24 quiet hours", async () => {
  await withRepository(async (primary, directory) => {
    await feature(primary, directory);
    await backup(primary, "feature/lifecycle");
    const { name, directory: left } = await unmarked(primary);
    for (const when of [new Date(), new Date(Date.now() - 23 * 60 * 60 * 1000), new Date(Date.now() + 60_000)]) {
      await changedAt(left, when);
      expect(await judged(primary, name)).toEqual({ name, reason: recentReason, removable: false });
    }
    expect((await appDelete(primary, directory, name)).error).toContain(`it is not removable: ${recentReason}`);
    expect((await declineAll(primary)).asked).toHaveLength(1);
    // Age is taken from the files: removing some of them must not restart the wait.
    await age(left);
    await fs.utimes(left, new Date(), new Date());
    expect(await judged(primary, name)).toEqual({ name, reason: removableReason, removable: true });
  });
});

test.each([
  ["an empty directory", {}],
  ["a partly written record", { "000001": secret, "record.json": "{\"version\":" }],
  ["a partly written manifest", { "000001": secret, "manifest.json": "[{" }],
])("a kill can leave %s, which is removable without a ref", async (_name, files: Record<string, string>) => {
  await withRepository(async (primary, directory) => {
    await feature(primary, directory);
    await backup(primary, "feature/lifecycle");
    const { name, directory: left } = await unmarked(primary, fixtureId, files);
    await age(left);
    expect((await appDelete(primary, directory, name)).record.backupDelete).toMatchObject({ result: "deleted", id: fixtureId });
    expect(await entries(primary)).not.toContain(name);
  });
});

type Owner = { pid: number; start: string | null; scope: string | null; extra?: boolean };

test.skipIf(!posix).each([
  ["names this live process", (owner: Owner) => owner, "running"],
  ["names a process that is gone", (owner: Owner, gone: number) => ({ ...owner, pid: gone }), "removable"],
  ["names a pid since reused", (owner: Owner) => ({ ...owner, start: "1" }), "removable"],
  ["was written in another container or machine", (owner: Owner, gone: number) => ({ ...owner, pid: gone, scope: "elsewhere" }), "unknown"],
  ["has no scope", (owner: Owner, gone: number) => ({ ...owner, pid: gone, scope: null }), "unknown"],
  ["names process zero", (owner: Owner) => ({ ...owner, pid: 0 }), "unknown"],
  ["names a process group", (owner: Owner) => ({ ...owner, pid: -1 }), "unknown"],
  ["has an unexpected key", (owner: Owner, gone: number) => ({ ...owner, pid: gone, extra: true }), "unknown"],
] as const)("an owner file that %s is judged %s", async (_name, change, expected) => {
  const parent = await fs.mkdtemp(join(tmpdir(), "timber leftover "));
  try {
    const left = join(parent, `.incomplete-${fixtureId}`);
    await fs.mkdir(left, { mode: 0o700 });
    await fs.writeFile(join(left, "000001"), secret, { mode: 0o600 });
    await writeOwner(left);
    const path = join(left, ownerFile);
    const child = execa("true");
    await child;
    const written = JSON.parse(await fs.readFile(path, "utf8")) as Owner;
    await fs.writeFile(path, JSON.stringify(change(written, child.pid!)));

    // A reason keeps the leftover; contents mean it may be removed.
    const removable = expect.objectContaining({ files: expect.arrayContaining(["000001"]) });
    expect(await inspectLeftover(left, fixtureId))
      .toEqual(expected === "running" ? runningReason : expected === "unknown" ? recentReason : removable);
    await age(left);
    expect(await inspectLeftover(left, fixtureId)).toEqual(expected === "running" ? runningReason : removable);
  } finally { await fs.rm(parent, { recursive: true, force: true }); }
});

interface Kept {
  primary: string;
  directory: string;
  target: string;
}

/** An aged, ownerless leftover changed into something Timber must not remove. */
async function agedWith(primary: string, change: (left: string) => Promise<unknown>) {
  const leftover = await unmarked(primary);
  await change(leftover.directory);
  await age(leftover.directory);
  return leftover;
}

test.each([
  ["a ref that moved from its record", "private ref does not match its record", async ({ primary, directory }: Kept) => {
    const leftover = await interrupted(primary, directory, killAfterRef);
    await git(primary, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-m", "moved");
    await git(primary, "update-ref", `refs/timber/backups/${leftover.id}`, "HEAD");
    return leftover;
  }],
  ["a ref and no record", "private ref does not match its record", async ({ primary }: Kept) => {
    await git(primary, "update-ref", `refs/timber/backups/${fixtureId}`, "HEAD");
    return agedWith(primary, async () => {});
  }],
  ["a file Timber does not write", "unexpected contents", async ({ primary }: Kept) =>
    agedWith(primary, left => fs.writeFile(join(left, "notes.txt"), "keep me\n"))],
  ["a directory inside", "unexpected contents", async ({ primary }: Kept) =>
    agedWith(primary, left => fs.mkdir(join(left, "000002")))],
  ["a link inside", "unexpected contents", async ({ primary, directory }: Kept) => {
    await fs.writeFile(join(directory, "outside"), "keep me\n");
    return agedWith(primary, left => fs.symlink(join(directory, "outside"), join(left, "000002")));
  }],
  ["a link in place of the directory", "cannot be inspected", async ({ primary, directory }: Kept) => {
    const leftover = await agedWith(primary, async () => {});
    await fs.rename(leftover.directory, join(directory, "elsewhere"));
    await fs.symlink(join(directory, "elsewhere"), leftover.directory);
    return leftover;
  }],
  ["a published backup of the same ID", "shares its ID with another entry", async ({ primary }: Kept) => {
    const leftover = await unmarked(primary, (await entries(primary))[0]!);
    await age(leftover.directory);
    return leftover;
  }],
  ["a ref and an active rebase", "is protected: its source worktree has a rebase in progress", async ({ primary, directory, target }: Kept) => {
    const leftover = await interrupted(primary, directory, killAfterRef);
    await fs.mkdir(join(await admin(target), "rebase-merge"));
    await fs.writeFile(join(await admin(target), "rebase-merge", "head-name"), "refs/heads/feature/lifecycle\n");
    return leftover;
  }],
] as const)("a leftover with %s is never removed", async (_name, reason, arrange) => {
  if (!posix) return;
  await withRepository(async (primary, directory) => {
    const target = await feature(primary, directory);
    await backup(primary, "feature/lifecycle");
    const { name } = await arrange({ primary, directory, target });
    const before = await storageSnapshot(primary);
    const refs = await timberRefs(primary);

    const item = await judged(primary, name);
    expect(item?.removable).toBe(false);
    expect(item?.reason).toContain(reason);
    const done = await declineAll(primary);
    expect(done.stdout).toContain(`Not usable, not offered: ${name} (${item!.reason})`);
    expect(done.stdout).not.toContain("Interrupted backup, cannot be restored");
    const refused = await appDelete(primary, directory, name);
    expect(refused.error).toContain(reason);
    expect(refused.record.backupDelete).toMatchObject({ result: "refused" });
    expect(await storageSnapshot(primary)).toEqual(before);
    expect(await timberRefs(primary)).toBe(refs);
  });
});

test.each([
  ["a file appears", "it changed after it was selected", (left: string) => fs.writeFile(join(left, "000009"), "late\n")],
  ["its owner turns out to be running", runningReason, (left: string) => writeOwner(left)],
  ["a ref appears", "does not match its record", (_left: string, primary: string) =>
    git(primary, "update-ref", `refs/timber/backups/${fixtureId}`, "HEAD")],
] as const)("when %s between the question and y, done keeps the leftover", async (_name, reason, change) => {
  await withRepository(async (primary, directory) => {
    await feature(primary, directory);
    await backup(primary, "feature/lifecycle");
    const { id, directory: left } = await unmarked(primary);
    await age(left);
    let changed: Record<string, string> = {};
    const result = await review(primary, false, prompt(["", async () => {
      await change(left, primary);
      changed = await storageSnapshot(primary);
      return "y";
    }]).ask);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`Kept backup ${id}: it changed after it was selected`);
    expect(result.stderr).toContain(reason);
    expect(await storageSnapshot(primary)).toEqual(changed);
  });
});

test("__app-backup delete --name removes only the named leftover and refuses anything else", async () => {
  await withRepository(async (primary, directory) => {
    await feature(primary, directory);
    const published = await backup(primary, "feature/lifecycle");
    const first = await unmarked(primary);
    const second = await unmarked(primary, "20260101T000000Z-0000000b");
    await age(first.directory);
    await age(second.directory);
    const before = await storageSnapshot(primary);
    const refs = await timberRefs(primary);
    const resultFile = join(directory, "result.json");
    const run = (...args: string[]) => cli(primary, "__app-backup", "delete", ...args);

    for (const name of [published, `.incomplete-${published}`, `.deleting-${first.id}`, `refs/timber/backups/${published}`,
      "../outside", ".incomplete-../../outside", ".incomplete-20000101T000000Z-00000000"]) {
      const refused = await appDelete(primary, directory, name);
      expect(refused.record.backupDelete).toMatchObject({ result: "refused" });
      expect(refused.error).toContain("Nothing was deleted");
    }
    for (const args of [["--name", first.name],
      ["--name", first.name, "--id", first.id, "--result-file", resultFile],
      ["--name", first.name, "--record-sha256", "a".repeat(64), "--result-file", resultFile]]) {
      expect((await run(...args)).exitCode).toBe(1);
    }
    await expect(fs.lstat(resultFile)).rejects.toThrow();
    const byId = await run("--id", first.id, "--record-sha256", "a".repeat(64), "--result-file", join(directory, "by-id.json"));
    expect(byId.stderr).toContain(`Kept backup ${first.id}: it is not usable`);
    expect(await storageSnapshot(primary)).toEqual(before);

    const deleted = await run("--name", first.name, "--result-file", resultFile);
    expect(deleted).toMatchObject({ exitCode: 0, stderr: "", stdout: `Deleted backup ${first.id}` });
    expect(JSON.parse(await fs.readFile(resultFile, "utf8"))).toMatchObject({
      command: "backup-delete", outcome: "succeeded", diagnostic: null,
      backupDelete: { result: "deleted", id: first.id, remaining: null, cleanup: [] },
    });
    expect(await entries(primary)).toEqual([second.name, published]);
    expect(await timberRefs(primary)).toBe(refs);
  });
});

test("a partial removal is reported, and a later run finishes it", async () => {
  await withRepository(async (primary, directory) => {
    await feature(primary, directory);
    await backup(primary, "feature/lifecycle");
    const { id, name, directory: left } = await unmarked(primary, fixtureId, { "000001": secret, "record.json": "{" });
    await age(left);
    const actual = fs.unlink;
    const intercept = spyOn(fs, "unlink").mockImplementation(async path => {
      if (path === join(left, "record.json")) throw new Error("injected");
      return actual(path);
    });
    let failed;
    try { failed = await appDelete(primary, directory, name); }
    finally { intercept.mockRestore(); }
    expect(failed.error).toContain(`Interrupted backup ${id} was only partly removed`);
    expect(failed.record.backupDelete).toMatchObject({ result: "partial", id, cleanup: [`rm -r -- '${left}'`] });
    expect(await fs.readdir(left)).toEqual(["record.json"]);

    expect((await appDelete(primary, directory, name)).record.backupDelete).toMatchObject({ result: "deleted" });
    expect(await entries(primary)).not.toContain(name);
  });
});
