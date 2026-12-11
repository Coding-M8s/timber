import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { git } from "./git";

/** Shared fixtures for the `__app-bot verify` tests on GitHub and Bitbucket. */
const VALID = "---\nlevel: pr\ntrigger:\n  label: bot:bug\n---\nFix it.\n";
export const LINES = "one\ntwo\nthree\nfour\nfive\n";
export const identity = ["-c", "user.name=Timber Test", "-c", "user.email=test@example.invalid"];
export const commit = (cwd: string, message: string) => git(cwd, ...identity, "commit", "-q", "-m", message);

/** A changed file as GitHub lists it. */
export type File = { filename: string; status: string; previous_filename?: string };

/**
 * A primary checkout whose origin is a local bare repository that reads as a
 * hosted remote, a bot file, and a linked worktree on `feature` from `trunk`.
 */
export async function fixture(primary: string, directory: string) {
  const bare = join(directory, "remote.git");
  const tree = join(directory, "feature tree");
  await git(primary, "config", "user.name", "Timber Test");
  await git(primary, "config", "user.email", "test@example.invalid");
  await writeFile(join(primary, "lines.txt"), LINES);
  await git(primary, "add", "lines.txt");
  await commit(primary, "lines");
  await git(directory, "clone", "-q", "--bare", primary, bare);
  await git(primary, "remote", "add", "origin", bare);
  await git(primary, "fetch", "-q", "origin");
  await mkdir(join(primary, ".timber", "bots"), { recursive: true });
  await writeFile(join(primary, ".timber", "bots", "fixer.md"), VALID);
  await git(primary, "worktree", "add", "-q", "-b", "feature", tree, "trunk");
  const fork = (await git(primary, "rev-parse", "trunk")).trim();
  return { bare, tree, fork };
}

/**
 * Push the feature branch and the merged trunk, and with `pullRef` the pull request's
 * head ref as GitHub keeps it. Then the primary forgets the merge, so verify must fetch it.
 */
export async function publish(primary: string, bare: string, fork: string, pullRef = true) {
  await git(primary, "push", "-q", bare, "trunk", "feature");
  if (pullRef) await git(bare, "update-ref", "refs/pull/1/head", (await git(primary, "rev-parse", "feature")).trim());
  await git(primary, "reset", "-q", "--hard", fork);
  // Newer Git updates origin's tracking refs on a push to its URL, so trunk's goes back.
  await git(primary, "update-ref", "refs/remotes/origin/trunk", fork);
  for (const pseudo of ["ORIG_HEAD", "AUTO_MERGE"]) {
    await execa("git", ["update-ref", "-d", pseudo], { cwd: primary, reject: false });
  }
  await git(primary, "reflog", "expire", "--expire=now", "--all");
  await git(primary, "gc", "-q", "--prune=now");
  // Git versions differ in the exit code for a missing object; any failure will do.
  expect((await execa("git", ["cat-file", "-e", `${(await git(bare, "rev-parse", "trunk")).trim()}^{commit}`], { cwd: primary, reject: false })).exitCode)
    .not.toBe(0);
}

/** Every ref and FETCH_HEAD, to show a run changed neither. */
export const refs = async (primary: string) => ({ refs: await git(primary, "for-each-ref", "--format=%(refname) %(objectname)"),
  fetchHead: existsSync(join(primary, ".git", "FETCH_HEAD")) ? await Bun.file(join(primary, ".git", "FETCH_HEAD")).text() : null });

/** Edit tracked.txt and add new.txt in one commit. */
export async function change(tree: string) {
  await writeFile(join(tree, "tracked.txt"), "changed\n");
  await writeFile(join(tree, "new.txt"), "new\n");
  await git(tree, "add", ".");
  await commit(tree, "change");
}
