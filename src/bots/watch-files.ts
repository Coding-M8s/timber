import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { within } from "../git/worktree-plan";
import type { BotWatch } from "./file";
import { readBounded } from "./read-bounded";
import { cleanLine } from "./text";

/**
 * The checkout side of a watch bot's approval: which files its jobs run and
 * what is in them. Jobs run from the primary checkout, so every path is
 * relative to it.
 */

/** The largest listed file Timber reads, in bytes. */
export const BOT_WATCH_FILE_BYTES = 1024 * 1024;

const NOT_THERE = ["ENOENT", "ENOTDIR", "ENAMETOOLONG"];

/** Whether something other than a folder is at the path. What cannot be read counts as a file. */
const namesFile = (path: string) => lstat(path).then(stats => !stats.isDirectory(),
  error => !NOT_THERE.includes((error as NodeJS.ErrnoException).code ?? ""));

/**
 * Why a job runs a file that approval would not cover, or null. An argument,
 * or what follows its first `=`, that names a file in the checkout must be in
 * `files`. Files reached any other way, such as an import, are not found.
 */
export async function unlistedRunFile(root: string, watch: BotWatch): Promise<string | null> {
  for (const [job, { run }] of Object.entries(watch.jobs)) {
    const named = run.flatMap(argument => argument.includes("=") ? [argument, argument.slice(argument.indexOf("=") + 1)] : [argument]);
    for (const argument of named) {
      const path = resolve(root, argument);
      if (argument === "" || !within(path, root) || !await namesFile(path)) continue;
      const listed = relative(root, path).split(sep).join("/");
      if (!watch.files.includes(listed))
        return `watch.jobs.${job}.run names ${JSON.stringify(cleanLine(listed.slice(0, 200)))}, which watch.files does not list.`;
    }
  }
  return null;
}

/**
 * Each listed file's path and the SHA-256 of its bytes, in the order listed.
 * Throws for a file that is missing, too large, not a regular file, or reached
 * through a symbolic link, so no digest can be approved for it. Files are read
 * one at a time.
 */
export async function watchFileDigests(root: string, files: readonly string[]): Promise<[string, string][]> {
  const physical = await realpath(root);
  const digests: [string, string][] = [];
  for (const file of files) {
    const path = join(physical, file);
    // A link anywhere on the way, inside the checkout or out of it, changes the real path.
    if (await realpath(path) !== path) throw new Error(`${file} is reached through a symbolic link.`);
    const bytes = await readBounded(path, BOT_WATCH_FILE_BYTES);
    if (typeof bytes === "string") throw new Error(`${file} is ${bytes}.`);
    digests.push([file, createHash("sha256").update(bytes).digest("hex")]);
  }
  return digests;
}
