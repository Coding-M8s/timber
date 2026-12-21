import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { samePath } from "../platform/paths";
import { backupGitBytes, streamBackupGit } from "./git";
import type { BackupProgress } from "./progress";
import { decodeName, observe, readLinkTarget, SnapshotError, snapshotBytes, writeAll, type SnapshotListing } from "./snapshot";
import { validPath, type BackupRecordV3 } from "./storage";

/*
 * A Git snapshot holds the tracked and untracked files of a worktree, byte for byte, in the
 * repository's own object database. `git add` is not used: it would run clean filters, convert
 * line endings and skip assume-unchanged paths. Ignored files are left out, as are the contents
 * of submodules and nested repositories.
 */

type GitMode = "100644" | "100755" | "120000" | "160000";

interface GitListing {
  /** Files, symlinks and gitlinks; a gitlink is a directory whose target is its commit. */
  entries: SnapshotListing;
  modes: Map<string, GitMode>;
}

interface GitEntry {
  path: string;
  mode: GitMode;
  oid: string;
  /** Zero for a gitlink. */
  size: number;
}

const identity = {
  GIT_AUTHOR_NAME: "Timber", GIT_AUTHOR_EMAIL: "timber@localhost",
  GIT_COMMITTER_NAME: "Timber", GIT_COMMITTER_EMAIL: "timber@localhost",
};
const batchPaths = 500;
const unreadable = "Git could not read or store the worktree; check file permissions and free space. No backup was created.";
const unusable = "Backup snapshot is incomplete or does not match its record; it cannot be used.";

async function run(cwd: string, args: readonly string[], options: Parameters<typeof backupGitBytes>[2] = {}, failure = unreadable) {
  const result = await backupGitBytes(cwd, args, options);
  if (result.exitCode !== 0) throw new SnapshotError(failure);
  return { stdout: Buffer.from(result.stdout), stderr: Buffer.from(result.stderr).toString("utf8") };
}

const line = (output: { stdout: Buffer }) => output.stdout.toString("utf8").trim();

/** NUL-terminated records; names that are not valid UTF-8 refuse, as for a file copy. */
const records = (output: { stdout: Buffer }) => decodeName(output.stdout).split("\0").filter(Boolean);

interface Tracked {
  modes: Map<string, string>;
  gitlinks: Map<string, string>;
}

/** Index entries by path; an unmerged path prefers our side, then theirs, then the common ancestor. */
async function trackedPaths(root: string): Promise<Tracked> {
  const preference = ["0", "2", "3", "1"];
  const entries = records(await run(root, ["ls-files", "-z", "--stage"])).map(record => {
    const [mode, oid, stage] = record.slice(0, record.indexOf("\t")).split(" ");
    return { mode: mode!, oid: oid!, stage: stage!, path: record.slice(record.indexOf("\t") + 1) };
  }).sort((a, b) => preference.indexOf(a.stage) - preference.indexOf(b.stage));
  const tracked: Tracked = { modes: new Map(), gitlinks: new Map() };
  for (const entry of entries) {
    if (!tracked.modes.has(entry.path)) tracked.modes.set(entry.path, entry.mode);
    if (entry.mode === "160000" && !tracked.gitlinks.has(entry.path)) tracked.gitlinks.set(entry.path, entry.oid);
  }
  return tracked;
}

async function untrackedPaths(root: string): Promise<string[]> {
  const listed = await run(root, ["ls-files", "-z", "--others", "--exclude-standard"]);
  // Git only warns about a directory it cannot open, and exits 0 without its files.
  if (listed.stderr.includes("could not open directory")) {
    throw new SnapshotError("Cannot read a directory in the worktree; check file access. No backup was created.");
  }
  // A trailing slash marks a nested repository or worktree, whose contents are not backed up.
  return records(listed).filter(path => !path.endsWith("/"));
}

async function inspect(path: string): Promise<BigIntStats | null> {
  try { return await lstat(path, { bigint: true }); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new SnapshotError("Cannot inspect a worktree entry; it may have changed during backup. No backup was created.");
  }
}

/**
 * Git treats a path below a symlink or other non-directory as deleted, so never read through one.
 * Paths below an excluded root (Git directories and other worktrees) are left out too.
 */
function directoryFilter(root: string, excludedRoots: readonly string[]): (path: string) => Promise<boolean> {
  const known = new Map<string, boolean>();
  return async path => {
    let current = root;
    for (const part of path.split("/").slice(0, -1)) {
      current = join(current, part);
      let usable = known.get(current);
      if (usable === undefined) {
        const info = await inspect(current);
        usable = info !== null && info.isDirectory() && !excludedRoots.some(excluded => samePath(excluded, current));
        known.set(current, usable);
      }
      if (!usable) return false;
    }
    return true;
  };
}

/** The checked-out commit of a populated submodule. `--git-dir` stops Git answering for the outer repository. */
async function submoduleCommit(directory: string): Promise<string | null> {
  if (await inspect(join(directory, ".git")) === null) return null;
  const result = await backupGitBytes(directory, ["--git-dir=.git", "rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  return result.exitCode === 0 ? Buffer.from(result.stdout).toString("utf8").trim() : null;
}

interface Observation {
  observed: ReturnType<typeof observe>;
  mode: GitMode;
}

/** How one path on disk is stored; null when it has nothing of its own to store. */
async function observePath(
  path: string, absolute: string, info: BigIntStats, tracked: Tracked, trustsFileMode: boolean,
): Promise<Observation | null> {
  if (info.isFile()) {
    const executable = trustsFileMode ? (info.mode & 0o100n) !== 0n : tracked.modes.get(path) === "100755";
    return { observed: observe(info, "file"), mode: executable ? "100755" : "100644" };
  }
  if (info.isSymbolicLink()) return { observed: observe(info, "symlink", await readLinkTarget(absolute)), mode: "120000" };
  if (!info.isDirectory()) {
    throw new SnapshotError("The worktree contains a socket, FIFO, device or other unsupported file type; move it aside before retrying. No backup was created.");
  }
  // A tracked file replaced by a directory is gone; what is inside arrives as untracked.
  const recorded = tracked.gitlinks.get(path);
  if (recorded === undefined) return null;
  // Only the commit matters: edits inside a submodule are not backed up and must not fail the run.
  const commit = await submoduleCommit(absolute) ?? recorded;
  return { observed: { ...observe(info, "directory", commit), size: 0n, mtimeNs: 0n, ctimeNs: 0n }, mode: "160000" };
}

/** Tracked and untracked paths as they are on disk now; a deleted path is simply absent. */
export async function walkGitWorktree(root: string, excludedRoots: readonly string[]): Promise<GitListing> {
  const tracked = await trackedPaths(root);
  const paths = [...new Set([...tracked.modes.keys(), ...await untrackedPaths(root)])].sort();
  const setting = await backupGitBytes(root, ["config", "--type=bool", "core.filemode"]);
  const trustsFileMode = Buffer.from(setting.stdout).toString("utf8").trim() !== "false";
  const present = directoryFilter(root, excludedRoots);
  const listing: GitListing = { entries: new Map(), modes: new Map() };
  for (const path of paths) {
    if (!validPath(path)) throw new SnapshotError("The worktree contains a file name backups do not support; no backup was created.");
    if (!await present(path)) continue;
    const absolute = join(root, path);
    const info = await inspect(absolute);
    const found = info === null ? null : await observePath(path, absolute, info, tracked, trustsFileMode);
    if (found === null) continue;
    listing.entries.set(path, found.observed);
    listing.modes.set(path, found.mode);
  }
  return listing;
}

/** `hash-object --stdin-paths` reads lines and unquotes C-style strings. */
function pathLine(path: string): string {
  if (!/[\n\r\\]|^"/u.test(path)) return `${path}\n`;
  return `"${path.replace(/[\\"]/gu, "\\$&").replace(/\n/gu, "\\n").replace(/\r/gu, "\\r")}"\n`;
}

/** Write every file and link target as a blob, exactly as it is on disk. */
async function storeBlobs(root: string, listing: GitListing, progress: BackupProgress | undefined): Promise<Map<string, string>> {
  const oids = new Map<string, string>();
  const total = { entries: listing.entries.size, bytes: snapshotBytes(listing.entries) };
  const files = [...listing.entries].filter(([, entry]) => entry.type === "file");
  let bytes = 0;
  progress?.update("Copying", { entries: 0, bytes }, total);
  for (let start = 0; start < files.length; start += batchPaths) {
    const batch = files.slice(start, start + batchPaths);
    const written = line(await run(root, ["hash-object", "-w", "--no-filters", "--stdin-paths"],
      { input: batch.map(([path]) => pathLine(path)).join("") })).split("\n");
    for (const [index, [path, entry]] of batch.entries()) {
      oids.set(path, written[index]!);
      bytes += Number(entry.size);
    }
    progress?.update("Copying", { entries: oids.size, bytes }, total);
  }
  for (const [path, entry] of listing.entries) {
    if (entry.type === "directory") oids.set(path, entry.target!);
    else if (entry.type === "symlink") {
      oids.set(path, line(await run(root, ["hash-object", "-w", "--no-filters", "--stdin"], { input: entry.target! })));
    }
  }
  return oids;
}

async function treeEntries(cwd: string, commit: string, failure: string): Promise<GitEntry[]> {
  const listed = await run(cwd, ["ls-tree", "-r", "-z", "-l", "--full-tree", commit], {}, failure);
  return records(listed).map(record => {
    // A missing blob has the size BAD, with exit status 0.
    const match = /^(100644|100755|120000|160000) [a-z]+ ([0-9a-f]+) +(\d+|-)\t([\s\S]+)$/u.exec(record);
    if (!match) throw new SnapshotError(failure);
    return { mode: match[1] as GitMode, oid: match[2]!, size: match[3] === "-" ? 0 : Number(match[3]), path: match[4]! };
  });
}

/**
 * Commit the listed files with `parent` as parent, through a temporary index: the real index and
 * any rebase state are not touched. Returns the commit; nothing names it yet.
 */
export async function storeGitSnapshot(
  root: string, listing: GitListing, indexPath: string, parent: string, message: string, progress?: BackupProgress,
): Promise<string> {
  const oids = await storeBlobs(root, listing, progress);
  const entries = [...listing.entries.keys()].map(path => ({ path, mode: listing.modes.get(path)!, oid: oids.get(path)! }));
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    const added = await run(root, ["update-index", "-z", "--index-info"],
      { env, input: entries.map(entry => `${entry.mode} ${entry.oid}\t${entry.path}\0`).join("") });
    // Git skips names it refuses to store, such as git~1, and still exits 0.
    if (added.stderr.includes("Ignoring path")) {
      throw new SnapshotError("The worktree contains a file name Git cannot store, such as git~1; rename it and retry. No backup was created.");
    }
    const tree = line(await run(root, ["write-tree"], { env }));
    const commit = line(await run(root, ["commit-tree", tree, "-p", parent, "-m", message], { env: identity }));
    const identify = (entry: Pick<GitEntry, "path" | "mode" | "oid">) => `${entry.mode} ${entry.oid} ${entry.path}`;
    const stored = (await treeEntries(root, commit, unreadable)).map(identify).sort();
    if (stored.join("\0") !== entries.map(identify).sort().join("\0")) {
      throw new SnapshotError("Git did not store every file of the worktree; no backup was created.");
    }
    return commit;
  } finally { await rm(indexPath, { force: true }); }
}

/** Check a stored snapshot against its record before anything is created from it. */
export async function readGitSnapshot(cwd: string, record: BackupRecordV3): Promise<GitEntry[]> {
  const parents = line(await run(cwd, ["rev-list", "--parents", "--no-walk", record.snapshot], {}, unusable));
  const entries = await treeEntries(cwd, record.snapshot, unusable);
  const bytes = entries.reduce((total, entry) => total + (entry.mode === "100644" || entry.mode === "100755" ? entry.size : 0), 0);
  if (parents !== `${record.snapshot} ${record.commit}` || entries.length !== record.entries || bytes !== record.bytes
    || !entries.every(entry => validPath(entry.path))) {
    throw new SnapshotError(unusable);
  }
  return entries;
}

/** Read `git cat-file --batch` output in order: header lines, then exactly the announced bytes. */
function batchReader(chunks: AsyncIterator<Uint8Array>) {
  let pending = Buffer.alloc(0);
  async function more(): Promise<void> {
    const next = await chunks.next();
    if (next.done) throw new SnapshotError(unusable);
    pending = Buffer.concat([pending, next.value]);
  }
  return {
    async line(): Promise<string> {
      while (!pending.includes(10)) await more();
      const end = pending.indexOf(10);
      const text = pending.toString("utf8", 0, end);
      pending = pending.subarray(end + 1);
      return text;
    },
    async bytes(size: number, sink: (chunk: Buffer) => Promise<void>): Promise<void> {
      for (let left = size; left > 0;) {
        if (!pending.length) await more();
        const part = pending.subarray(0, left);
        pending = pending.subarray(part.length);
        left -= part.length;
        await sink(part);
      }
    },
  };
}

/** Copy one blob from the batch stream, proving its bytes against its object ID. */
async function readBlob(
  reader: ReturnType<typeof batchReader>, entry: GitEntry, sink: (chunk: Buffer) => Promise<void>,
): Promise<void> {
  if (await reader.line() !== `${entry.oid} blob ${entry.size}`) throw new SnapshotError(unusable);
  const hash = createHash(entry.oid.length === 64 ? "sha256" : "sha1").update(`blob ${entry.size}\0`);
  await reader.bytes(entry.size, async chunk => { hash.update(chunk); await sink(chunk); });
  if (hash.digest("hex") !== entry.oid || await reader.line() !== "") throw new SnapshotError(unusable);
}

/**
 * Recreate the files under a fresh destination with their stored bytes, so no smudge filter or
 * line-ending conversion applies. Files are created exclusively and symlinks last, so no write
 * follows a link. Permissions follow the umask; only the executable bit is stored.
 */
export async function restoreGitSnapshot(destination: string, cwd: string, entries: readonly GitEntry[]): Promise<void> {
  for (const entry of entries) {
    await mkdir(join(destination, entry.mode === "160000" ? entry.path : dirname(entry.path)), { recursive: true });
  }
  const blobs = entries.filter(entry => entry.mode !== "160000");
  const links: { path: string; target: Buffer }[] = [];
  const child = streamBackupGit(cwd, ["cat-file", "--batch"], blobs.map(entry => `${entry.oid}\n`).join(""));
  try {
    const reader = batchReader(child.iterable({ binary: true })[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>);
    for (const entry of blobs) {
      if (entry.mode === "120000") {
        const chunks: Buffer[] = [];
        await readBlob(reader, entry, async chunk => { chunks.push(Buffer.from(chunk)); });
        links.push({ path: entry.path, target: Buffer.concat(chunks) });
        continue;
      }
      const file = await open(join(destination, entry.path),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, entry.mode === "100755" ? 0o777 : 0o666);
      try { await readBlob(reader, entry, chunk => writeAll(file, chunk)); }
      finally { await file.close(); }
    }
  } finally { child.kill(); }
  for (const link of links) await symlink(link.target, join(destination, link.path));
}
