import { expect } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { reviewBackupDeletion } from "../../src/backup/lifecycle";
import { discoverRepository } from "../../src/git/repository";
import type { TerminalTextPrompt } from "../../src/selection";
import { git } from "./git";

const entry = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
export const spawnCli = (cwd: string, args: readonly string[], env: Record<string, string> = {}) =>
  execa(process.execPath, ["--no-env-file", entry, ...args], {
    cwd, reject: false, timeout: 15_000, env: { CI: "true", GIT_EDITOR: "false", XDG_CONFIG_HOME: "/nonexistent/timber-test-config", ...env },
  });
export const cli = (cwd: string, ...args: string[]) => spawnCli(cwd, args);
export const secret = "SYNTHETIC_TOKEN=lifecycle-not-a-real-secret\n";

export function root(primary: string): string {
  return join(primary, ".git/timber/backups");
}

export async function entries(primary: string): Promise<string[]> {
  try { return (await fs.readdir(root(primary))).sort(); }
  catch { return []; }
}

export async function timberRefs(primary: string): Promise<string> {
  return git(primary, "for-each-ref", "--format=%(refname) %(objectname)", "refs/timber/");
}

/** Every file under the backup root with its bytes, so preservation checks are exact. */
export async function storageSnapshot(primary: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const walk = async (directory: string, prefix: string) => {
    let names: string[];
    try { names = (await fs.readdir(directory)).sort(); } catch { return; }
    for (const name of names) {
      const path = join(directory, name);
      const info = await fs.lstat(path);
      if (info.isSymbolicLink()) result[prefix + name] = `-> ${await fs.readlink(path)}`;
      else if (info.isDirectory()) { result[prefix + name + "/"] = "dir"; await walk(path, `${prefix}${name}/`); }
      else result[prefix + name] = await fs.readFile(path, "utf8");
    }
  };
  await walk(root(primary), "");
  return result;
}

export async function feature(primary: string, directory: string, branch = "feature/lifecycle", name = "feature worktree") {
  const target = join(directory, name);
  await git(primary, "worktree", "add", "-b", branch, target);
  await fs.writeFile(join(target, "untracked.txt"), "untracked work\n");
  await fs.writeFile(join(target, ".env"), secret);
  return target;
}

export async function backup(primary: string, input: string): Promise<string> {
  const created = await cli(primary, "backup", "create", input);
  expect(created.stderr).toBe("");
  expect(created.exitCode).toBe(0);
  const id = /^Backup created: (\S+)$/mu.exec(created.stdout)?.[1];
  if (!id) throw new Error("No backup ID in output");
  return id;
}

/** Scripted terminal prompt: the only test double, at the TTY seam. */
export function prompt(answers: (string | null | (() => Promise<string | null>))[]) {
  const asked: string[] = [];
  const ask: TerminalTextPrompt = async message => {
    asked.push(message);
    if (!answers.length) throw new Error(`Unexpected prompt: ${message}`);
    const next = answers.shift()!;
    return typeof next === "function" ? next() : next;
  };
  return { ask, asked };
}

export async function review(primary: string, all: boolean, ask: TerminalTextPrompt) {
  let stdout = "";
  let stderr = "";
  const exitCode = await reviewBackupDeletion(await discoverRepository(primary), { all },
    { stdout: text => { stdout += text; }, stderr: text => { stderr += text; } }, ask);
  return { exitCode, stdout, stderr };
}

export async function admin(target: string): Promise<string> {
  return git(target, "rev-parse", "--absolute-git-dir");
}

export const identity = ["-c", "user.name=Timber Test", "-c", "user.email=test@example.invalid"];

/** Pause a real rebase on conflict in the backed-up worktree. */
export async function pausedRebase(primary: string, target: string) {
  await fs.writeFile(join(target, "tracked.txt"), "feature side\n");
  await git(target, "add", "tracked.txt");
  await git(target, ...identity, "commit", "-m", "feature edit");
  await fs.writeFile(join(primary, "tracked.txt"), "trunk side\n");
  await git(primary, "add", "tracked.txt");
  await git(primary, ...identity, "commit", "-m", "trunk edit");
  const rebase = await execa("git", [...identity, "rebase", "trunk"], { cwd: target, reject: false, env: { GIT_EDITOR: "true" } });
  expect(rebase.exitCode).not.toBe(0);
  expect((await fs.lstat(join(await admin(target), "rebase-merge"))).isDirectory()).toBe(true);
}
