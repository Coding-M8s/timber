import { rmSync } from "node:fs";
import { lstat, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { execaSync } from "execa";
import { backupGit as git, backupGitEnvironment as environment, disabledHooks } from "./git";
import { FormattedError, safeDisplay, shellQuoteForDisplay } from "../display";
import { gitOperation } from "../git/operations";
import { assertWorktreeIdentity, listWorktreeInventory } from "../git/worktrees";
import { samePath } from "../platform/paths";
import type { CommandIO } from "../services";
import type { TerminalTextPrompt } from "../selection";
import type { BackupProgress } from "./progress";
import { ownerFile, writeOwner } from "./leftover";
import { cleanupExpiredBackups, readInventory, reviewBackupDeletion } from "./lifecycle";
import { PrivateFolderError } from "../platform/private-storage";
import { describeRetention, isExpired, type BackupSettings } from "./retention";
import type { RepositoryContext, Worktree, WorktreeInventory } from "../types";
import { gitCommand, longPathArgs } from "../platform/git-command";
import { readGitSnapshot, restoreGitSnapshot, storeGitSnapshot, walkGitWorktree } from "./git-snapshot";
import {
  assertStorageSpace, concurrentChange, copySnapshot, restoreSnapshot, sameListing, SnapshotError, snapshotBytes, verifyBlobs, walkWorktree,
} from "./snapshot";
import {
  BackupRecordError, backupIdPattern, backupRef, createPrivateDirectory, digest, ensureBackupsRoot, formatBytes, newBackupId, readPublishedBackup,
  recoveryBranch, refTarget, writePrivateFile, type BackupRecord, type BackupRecordV2, type PublishedBackup,
} from "./storage";

async function output(cwd: string, args: readonly string[]): Promise<string> {
  const result = await git(cwd, args);
  if (result.exitCode !== 0) throw new Error("Git could not verify backup inputs; check repository access.");
  return result.stdout;
}

interface Source {
  tree: WorktreeInventory;
  gitDirectory: string;
  /** Other registered worktree roots, excluded when nested inside the source. */
  others: string[];
  /** The branch of the paused rebase being backed up; undefined for an ordinary backup. */
  pausedBranch: string | undefined;
}

/** Asks preflight to read the paused rebase's branch from the worktree itself. */
const readPausedRebase: unique symbol = Symbol("read the paused rebase's branch");
type PausedRebaseRead = typeof readPausedRebase;

/** Identity checks need registration only; status scans could run repository filters. */
function uninspected(tree: WorktreeInventory): Worktree {
  return { ...tree, pathExists: true, status: { kind: "unknown", reason: "Not inspected" } };
}

/**
 * The branch whose rebase is paused in this worktree, read from Git's merge-backend
 * rebase state (as timber rebase starts one). Refuses when no rebase is paused there.
 */
async function pausedRebaseBranchOf(path: string): Promise<string> {
  const operation = await gitOperation(path);
  if (operation === "rebase/am") {
    throw new Error(`The rebase paused at ${safeDisplay(path)} uses Git's apply backend; only a paused merge-backend rebase (as timber rebase starts) can be backed up. No backup was created.`);
  }
  if (operation !== "rebase") {
    throw new Error(`Expected a paused rebase at ${safeDisplay(path)}; no backup was created.`);
  }
  const headName = await git(path, ["rev-parse", "--git-path", "rebase-merge/head-name"]);
  let name: string;
  try { name = (await readFile(resolve(path, headName.stdout.replace(/\n$/u, "")), "utf8")).replace(/\n$/u, ""); }
  catch { throw new Error("Cannot identify the paused rebase's branch; no backup was created."); }
  if (!name.startsWith("refs/heads/") || name === "refs/heads/") {
    throw new Error("Cannot identify the paused rebase's branch; no backup was created.");
  }
  return name.slice("refs/heads/".length);
}

async function assertPausedRebase(tree: WorktreeInventory, branch: string): Promise<void> {
  if (await pausedRebaseBranchOf(tree.path) !== branch) {
    throw new Error("The paused rebase belongs to another branch; no backup was created.");
  }
}

/** Fresh identity and idle-state checks for the selected source worktree. */
async function preflight(
  repository: RepositoryContext, selected: Pick<Worktree, "path" | "branch" | "head">, pausedRebaseBranch?: string | PausedRebaseRead,
): Promise<Source> {
  let pausedBranch: string | undefined;
  if (!isAbsolute(selected.path)) throw new Error("Backup requires an absolute registered worktree path.");
  const trees = await listWorktreeInventory(repository);
  const matches = trees.filter(tree => samePath(tree.path, selected.path));
  if (matches.length !== 1) throw new Error("Selected worktree is no longer uniquely registered; no backup was created.");
  const tree = matches[0]!;
  if (tree.prunable !== null || tree.locked !== null) {
    throw new Error("Selected worktree is missing, stale or locked; repair it explicitly before backing it up.");
  }
  await assertWorktreeIdentity(repository, uninspected(tree));
  // The paused branch is read only after the registration and identity checks above.
  if (pausedRebaseBranch === readPausedRebase) pausedBranch = await pausedRebaseBranchOf(tree.path);
  else if (pausedRebaseBranch !== undefined) { await assertPausedRebase(tree, pausedRebaseBranch); pausedBranch = pausedRebaseBranch; }
  else {
    const operation = await gitOperation(tree.path);
    if (operation !== null) {
      throw new Error(`An existing ${operation} operation is in progress at ${safeDisplay(tree.path)}; finish or abort it explicitly before backing up.`);
    }
  }
  if (tree.head === null) throw new Error("Cannot back up an unborn worktree; create a first commit before retrying.");
  if (tree.branch !== selected.branch || tree.head !== selected.head) {
    throw new Error("Selected worktree branch or commit changed; rerun timber backup create.");
  }
  const symbolic = await git(tree.path, ["symbolic-ref", "--quiet", "HEAD"]);
  const head = await output(tree.path, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const branchMatches = tree.branch === null
    ? symbolic.exitCode === 1
    : symbolic.exitCode === 0 && symbolic.stdout === `refs/heads/${tree.branch}`;
  if (!branchMatches || head !== tree.head) throw new Error("Selected worktree branch or commit changed; rerun timber backup create.");
  const sparse = await git(tree.path, ["config", "--bool", "core.sparseCheckout"]);
  if (sparse.exitCode === 0 && sparse.stdout === "true") {
    throw new Error("Sparse-checkout worktrees are not supported; restoring one would show excluded paths as deletions. Disable sparse checkout or back up another worktree.");
  }
  const gitDirectory = await output(tree.path, ["rev-parse", "--absolute-git-dir"]);
  return {
    tree, gitDirectory, pausedBranch,
    // Git admin directories are excluded by path as well as by the `.git` name.
    others: [...trees.filter(other => !samePath(other.path, tree.path)).map(other => other.path),
      gitDirectory, await realpath(repository.commonGitDir)],
  };
}

/** Unknown inspection failures count as existing so nothing is overwritten. */
async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}

export interface BackupCreateOptions {
  /** Keep this backup indefinitely (`--keep`). */
  keep: boolean;
  /** Effective retention and warning settings, captured into the record. */
  settings: BackupSettings;
  /** Present only when interactive; without it a storage warning refuses. */
  ask?: TerminalTextPrompt | undefined;
  now?: () => Date;
  /**
   * Set by `timber rebase --resolve` and `timber backup create --paused-rebase`: accept
   * a paused merge-backend rebase of this branch (detached HEAD) and record the branch.
   * The backup is then a Git snapshot without ignored files; the index and rebase state
   * are not captured.
   */
  pausedRebaseBranch?: string;
  /**
   * Set by `timber backup create --paused-rebase`: as `pausedRebaseBranch`, with the
   * branch read from the worktree's rebase state once its identity is checked.
   */
  pausedRebase?: boolean;
  /** Present only on a terminal: shows copy and verification progress, cleared before any later output. */
  progress?: BackupProgress | undefined;
  /** Filled in once the backup is published, and only then. */
  report?: { id: string | null } & Partial<Omit<BackupCreateReport, "id" | "pausedRebase">>;
}

export type BackupCreateResult = "created" | "refused" | "cancelled";

/** Observed facts for the app record of one `backup create`; filled in once the backup is published. */
export interface BackupCreateReport {
  result: BackupCreateResult;
  /** The published backup ID; null unless created. */
  id: string | null;
  /** True when `--paused-rebase` was given. */
  pausedRebase: boolean;
  /** The backed-up worktree's registered path; null unless created. */
  worktree: string | null;
  /** The branch recorded in the backup, the paused rebase's for `--paused-rebase`; null unless created or for a detached HEAD. */
  branch: string | null;
  /** The commit the backup keeps; null unless created. */
  commit: string | null;
}

/** Until a backup is published, a stop is a refusal that created nothing. */
export function createBackupCreateReport(pausedRebase: boolean): BackupCreateReport {
  return { result: "refused", id: null, pausedRebase, worktree: null, branch: null, commit: null };
}

const defaultCreateOptions: BackupCreateOptions = { keep: false, settings: { retentionDays: 7, warningBytes: 5 * 1024 ** 3 } };

/** A refused storage folder already says what to fix; anything else gets the general message. */
function unreadableBackups(error: unknown, message: string): Error {
  return error instanceof PrivateFolderError ? error : new Error(message);
}

interface StorageUse { count: number; total: number; expired: number; eligible: number }

async function storageUse(repository: RepositoryContext, now: Date): Promise<StorageUse> {
  let inventory;
  try { inventory = await readInventory(repository); }
  catch (error) { throw unreadableBackups(error, "Cannot read existing recovery backups to check storage; no backup was created. Inspect them with timber backup list."); }
  const use: StorageUse = { count: 0, total: 0, expired: 0, eligible: 0 };
  for (const item of inventory.items) {
    if (item.kind !== "backup") continue;
    use.count++;
    use.total += item.record.bytes;
    if (isExpired(item.record, now)) use.expired += item.record.bytes;
    if (!item.protection.protected) use.eligible += item.record.bytes;
  }
  return use;
}

function storageWarning(bytes: number, use: StorageUse, threshold: number): string[] {
  return [
    `Backup storage warning: this backup is about ${formatBytes(bytes)}. With it, recovery backups would total ${formatBytes(use.total + bytes)},`
      + ` over the ${formatBytes(threshold)} warning threshold (backup_storage_warning).`,
    `Existing: ${use.count} backup${use.count === 1 ? "" : "s"}, ${formatBytes(use.total)}; expired ${formatBytes(use.expired)};`
      + ` eligible for deletion (not protected) ${formatBytes(use.eligible)}.`,
  ];
}

/** The size of what would be backed up: a paused rebase leaves ignored files out. */
async function measuredBytes(source: Source): Promise<number> {
  if (source.pausedBranch === undefined) return snapshotBytes(await walkWorktree(source.tree.path, source.others));
  return snapshotBytes((await walkGitWorktree(source.tree.path, source.others)).entries);
}

/**
 * Warn before backups exceed the configured threshold. Returns false when cancelled.
 * Without a terminal it refuses rather than waiting or assuming consent.
 */
async function confirmStorage(
  repository: RepositoryContext, source: Source, settings: BackupSettings, io: CommandIO, ask: TerminalTextPrompt | undefined, now: () => Date,
): Promise<boolean> {
  const threshold = settings.warningBytes;
  if (threshold === null) return true;
  for (;;) {
    const bytes = await measuredBytes(source);
    const use = await storageUse(repository, now());
    if (use.total + bytes <= threshold) return true;
    const warning = storageWarning(bytes, use, threshold);
    if (!ask) {
      throw new FormattedError([...warning,
        "No backup was created. Run timber backup create in an interactive terminal to continue, delete backups with",
        "timber backup cleanup or timber backup done, or raise or turn off backup_storage_warning with timber setup.",
      ].join("\n"));
    }
    io.stdout(warning.join("\n") + "\n");
    const answer = await ask("Type c to continue, r to review backups for deletion, or press Enter to cancel [c/r/N] ");
    if (answer === "c" || answer === "C") return true;
    if (answer !== "r" && answer !== "R") {
      io.stdout("Cancelled; no backup was created.\n");
      return false;
    }
    await reviewBackupDeletion(repository, { all: false }, io, ask, now());
  }
}

/** What one capture produced, before it is recorded and published. */
interface Capture {
  /** The object the private ref will name. */
  target: string;
  entries: number;
  bytes: number;
  /** The file copy's manifest; null for a Git snapshot, which has none. */
  manifest: string | null;
  verify?: () => Promise<void>;
}

/** A private copy of every file, ignored ones included. */
async function copyFiles(source: Source, root: string, working: string, progress: BackupProgress | undefined): Promise<Capture> {
  const before = await walkWorktree(source.tree.path, source.others);
  const bytes = snapshotBytes(before);
  await assertStorageSpace(root, bytes);
  const total = { entries: before.size, bytes };
  const manifest = await copySnapshot(source.tree.path, before, working, done => progress?.update("Copying", done, total));
  if (!sameListing(before, await walkWorktree(source.tree.path, source.others))) throw concurrentChange();
  return { target: source.tree.head!, entries: manifest.length, bytes, manifest: JSON.stringify(manifest) + "\n",
    verify: () => verifyBlobs(working, manifest, done => progress?.update("Verifying", done, total)) };
}

/** Tracked and untracked files stored by Git, so a paused rebase never waits for ignored folders. */
async function storeInGit(
  source: Source, root: string, working: string, id: string, progress: BackupProgress | undefined,
): Promise<Capture> {
  const before = await walkGitWorktree(source.tree.path, source.others);
  const bytes = snapshotBytes(before.entries);
  await assertStorageSpace(root, bytes);
  const target = await storeGitSnapshot(source.tree.path, before, join(working, "index"), source.tree.head!, `Timber backup ${id}`, progress);
  const after = await walkGitWorktree(source.tree.path, source.others);
  if (!sameListing(before.entries, after.entries)) throw concurrentChange();
  return { target, entries: before.entries.size, bytes, manifest: null };
}

type RecordFacts = Omit<BackupRecordV2, "version" | "origin" | "manifestSha256" | "retentionStartedAt">;

function recordFor(facts: RecordFacts, taken: Capture): BackupRecord {
  // A backup of a paused rebase waits for that rebase's observed end before its retention starts.
  return taken.manifest === null
    ? { ...facts, version: 3, origin: "rebase", retentionStartedAt: null, snapshot: taken.target }
    : { ...facts, version: 2, origin: "manual", manifestSha256: digest(taken.manifest) };
}

/** Where a published backup is and what it left out. */
function contentLines(record: BackupRecord, published: string): { stored: string; ignored: string } {
  if (record.version === 3) {
    return { stored: `Stored in this repository's Git objects, kept by ${record.ref}; record in ${safeDisplay(published)}`,
      ignored: "Ignored files, such as .env, are not included in this backup." };
  }
  return { stored: `Stored privately in: ${safeDisplay(published)}`,
    ignored: "Ignored files, including secrets such as .env, were copied into the backup." };
}

/** Publish a verified snapshot and private ref, or nothing that looks usable. */
export async function createBackup(
  repository: RepositoryContext, selected: Worktree, io: CommandIO, options: BackupCreateOptions = defaultCreateOptions,
): Promise<number> {
  const now = options.now ?? (() => new Date());
  const source = await preflight(repository, selected, options.pausedRebaseBranch ?? (options.pausedRebase ? readPausedRebase : undefined));
  const paused = source.pausedBranch;
  // Copying a large folder can take a while; say so, and what is left out, before any slow step starts.
  io.stdout(`Backing up ${safeDisplay(source.tree.path)}, ${paused === undefined ? "including ignored files" : "tracked and untracked files (ignored files are not included)"}...\n`);
  const progress = options.progress;
  // Erasing the progress line is output only; it must never stop the cleanup of private copies.
  const clearProgress = () => { try { progress?.clear(); } catch { /* Output only. */ } };
  // Expired, unprotected backups go first; a partial deletion is reported and makes the run exit 1.
  let cleanup;
  try { cleanup = await cleanupExpiredBackups(repository, io, now(), { quietWhenNone: true }); }
  catch (error) { throw unreadableBackups(error, "Cannot read existing recovery backups for expiry cleanup; no backup was created. Inspect them with timber backup list."); }
  if (cleanup.partial) io.stderr("Expiry cleanup did not fully delete every expired backup; creating the new backup anyway.\n");
  if (!await confirmStorage(repository, source, options.settings, io, options.ask, now)) return 0;
  const commonGitDir = await realpath(repository.commonGitDir);
  const root = await ensureBackupsRoot(commonGitDir);
  const id = newBackupId(now());
  const ref = backupRef(id);
  const commit = source.tree.head!;
  const working = join(root, `.incomplete-${id}`);
  const published = join(root, id);
  try { await createPrivateDirectory(working); }
  catch { throw new Error("Cannot create private backup storage; check Git directory permissions. No backup was created."); }
  /** What the private ref names, once this run has created it. */
  let pinned: string | null = null;
  let record: BackupRecord;
  // An interrupt must not leave a private copy of ignored secrets, or a ref to an unpublished backup, behind.
  const interrupted = (signal: NodeJS.Signals) => {
    clearProgress();
    rmSync(working, { recursive: true, force: true });
    if (pinned !== null) { try { execaSync(gitCommand(), ["-c", `core.hooksPath=${disabledHooks}`, "update-ref", "-d", ref, pinned], { cwd: source.tree.path, stdin: "ignore", reject: false, env: environment }); } catch { /* Best effort. */ } }
    process.removeListener("SIGINT", onInterrupt); process.removeListener("SIGTERM", onTerminate);
    process.kill(process.pid, signal);
  };
  const onInterrupt = () => interrupted("SIGINT");
  const onTerminate = () => interrupted("SIGTERM");
  process.on("SIGINT", onInterrupt); process.on("SIGTERM", onTerminate);
  try {
    // Tells a later backup done that this run is still going.
    await writeOwner(working);
    const taken = paused === undefined ? await copyFiles(source, root, working, progress)
      : await storeInGit(source, root, working, id, progress);
    const recheck = await preflight(repository, source.tree, paused);
    if (!samePath(recheck.gitDirectory, source.gitDirectory)) throw new Error("Selected worktree Git identity changed; no backup was created.");
    await taken.verify?.();
    clearProgress();
    record = recordFor({
      id, createdAt: now().toISOString(), commonGitDir,
      worktreePath: resolve(source.tree.path), worktreeGitDir: await realpath(source.gitDirectory),
      branch: paused ?? source.tree.branch, commit, ref, entries: taken.entries, bytes: taken.bytes,
      retentionDays: options.settings.retentionDays, keep: options.keep,
    }, taken);
    try {
      if (taken.manifest !== null) await writePrivateFile(join(working, "manifest.json"), taken.manifest);
      await writePrivateFile(join(working, "record.json"), JSON.stringify(record) + "\n");
    } catch { throw new Error("Could not write the backup record; check Git directory permissions and free space. No backup was created."); }
    // Create-only: an empty old value requires that the ref does not exist yet.
    const created = await git(source.tree.path, ["update-ref", "-m", "timber backup create", ref, taken.target, ""]);
    if (created.exitCode !== 0) throw new Error("Could not create the private backup ref; no backup was created.");
    pinned = taken.target;
    if (await output(source.tree.path, ["rev-parse", "--verify", `${ref}^{commit}`]) !== pinned) {
      throw new Error("Private backup ref changed unexpectedly; no backup was created.");
    }
    if (await exists(published)) throw new Error("A backup with this ID already exists; retry to generate a new ID.");
    try {
      // A published backup holds only its own files.
      await unlink(join(working, ownerFile));
      await rename(working, published);
    } catch { throw new Error("Could not publish the backup; no backup was created."); }
    if (options.report) Object.assign(options.report, { result: "created", id, worktree: source.tree.path, branch: paused ?? source.tree.branch, commit });
  } catch (error) {
    clearProgress();
    await rm(working, { recursive: true, force: true }).catch(() => {});
    if (pinned !== null) await git(source.tree.path, ["update-ref", "-d", ref, pinned]).catch(() => {});
    if (error instanceof SnapshotError || error instanceof BackupRecordError) throw new Error(error.message);
    throw error;
  } finally {
    process.removeListener("SIGINT", onInterrupt); process.removeListener("SIGTERM", onTerminate);
  }
  // Report only after publication; an output failure must not roll back a published backup.
  const content = contentLines(record!, published);
  io.stdout([
    `Backup created: ${id}`,
    `Worktree: ${safeDisplay(source.tree.path)}`,
    `Branch: ${paused !== undefined ? `${safeDisplay(paused)} (paused rebase)` : source.tree.branch === null ? "detached HEAD" : safeDisplay(source.tree.branch)}`,
    `Commit: ${commit}`,
    `Entries: ${record!.entries}, ${formatBytes(record!.bytes)}`,
    content.stored,
    `Retention: ${describeRetention(record!, now(), false)}`,
    ...await totalLine(repository, now()),
    content.ignored,
    "Expired backups that are not protected are deleted by a later timber backup create or timber backup cleanup;",
    options.keep ? "nothing runs in the background." : `nothing runs in the background. Keep this one with: timber backup keep ${id}`,
    `Restore into a new directory with: timber backup restore ${id} <new-directory>`,
    "",
  ].join("\n"));
  return cleanup.partial ? 1 : 0;
}

/** Reporting only; a read failure after publication must not fail the created backup. */
async function totalLine(repository: RepositoryContext, now: Date): Promise<string[]> {
  try {
    const use = await storageUse(repository, now);
    return [`Recovery backups now: ${use.count}, ${formatBytes(use.total)}`];
  } catch { return []; }
}

async function destinationPath(cwd: string, input: string, commonGitDir: string): Promise<string> {
  if (!input.trim()) throw new Error("Provide a new destination directory for the restored backup.");
  const destination = resolve(cwd, input);
  if (await exists(destination)) {
    throw new Error(`Destination already exists: ${safeDisplay(destination)}. Choose a new directory; restore never overwrites existing files.`);
  }
  let parent: string;
  try {
    parent = await realpath(dirname(destination));
    if (!(await stat(parent)).isDirectory()) throw new Error("not a directory");
  } catch { throw new Error("The destination's parent directory must already exist."); }
  const physical = join(parent, basename(destination));
  const inside = relative(commonGitDir, physical);
  if (inside === "" || (inside !== ".." && !inside.startsWith(".." + sep) && !isAbsolute(inside))) {
    throw new Error("Cannot restore into the repository's Git directory; choose a directory outside it.");
  }
  return physical;
}

export type BackupRestoreResult = "restored" | "refused" | "partial";

/** Observed facts for the app record of one restore; filled in as each one is verified. */
export interface BackupRestoreReport {
  result: BackupRestoreResult;
  /** The requested ID once it is a well-formed backup ID; raw input is never echoed. */
  id: string | null;
  /** Recovery worktree path; null unless restored. */
  worktree: string | null;
  /** Recovery branch; null unless restored. */
  branch: string | null;
  /** Commit the recovery branch points at; null unless restored. */
  commit: string | null;
  /** Present only for a partial restore: what was observed to remain after the failure. */
  remaining: { worktree: string | null; branch: string | null } | null;
  /** Manual commands, run in the repository, that remove only what was observed to remain. */
  cleanup: string[];
}

/** Until a restore proves otherwise, a stop is a refusal that created nothing. */
export function createBackupRestoreReport(): BackupRestoreReport {
  return { result: "refused", id: null, worktree: null, branch: null, commit: null, remaining: null, cleanup: [] };
}

/** The manual removal command; on Windows it must also accept paths over 260 characters. */
function removeWorktreeCommand(path: string): string {
  return `${["git", ...longPathArgs, "worktree", "remove", "--force", "--"].join(" ")} ${shellQuoteForDisplay(path)}`;
}

/** Record what a failed restore actually left; an uncheckable path or branch counts as remaining. */
async function reportLeftovers(report: BackupRestoreReport, gitCwd: string, destination: string, branch: string): Promise<void> {
  const worktree = await exists(destination) ? destination : null;
  const left = await git(gitCwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).catch(() => null);
  const branchLeft = left === null || left.exitCode !== 1 ? branch : null;
  if (worktree === null && branchLeft === null) return;
  report.result = "partial";
  report.remaining = { worktree, branch: branchLeft };
  report.cleanup = [
    ...(worktree === null ? [] : [removeWorktreeCommand(worktree)]),
    ...(branchLeft === null ? [] : [`git branch -D -- ${shellQuoteForDisplay(branchLeft)}`]),
  ];
}

function incompleteRestore(destination: string, branch: string, id: string): FormattedError {
  return new FormattedError([
    `Restore of backup ${id} did not complete; the recovery workspace at ${safeDisplay(destination)} is incomplete and must not be used.`,
    "The backup and the source worktree were not changed. Remove the incomplete workspace manually, then retry:",
    `  ${removeWorktreeCommand(destination)}`,
    `  git branch -D -- ${shellQuoteForDisplay(branch)}`,
  ].join("\n"));
}

/** Check every stored file before anything is created; returns how to write them into a new worktree. */
async function verifiedFiles(
  gitCwd: string, { record, manifest, directory }: PublishedBackup,
): Promise<(destination: string) => Promise<void>> {
  try {
    if (record.version === 3) {
      const entries = await readGitSnapshot(gitCwd, record);
      return destination => restoreGitSnapshot(destination, gitCwd, entries);
    }
    await verifyBlobs(directory, manifest);
    return destination => restoreSnapshot(destination, directory, manifest);
  } catch (error) { throw new Error(error instanceof Error ? error.message : "Backup snapshot cannot be verified."); }
}

/** Recover into a new worktree and branch; never touches the source or the backup. */
export async function restoreBackup(
  repository: RepositoryContext, id: string, destinationInput: string, cwd: string, io: CommandIO,
  report: BackupRestoreReport = createBackupRestoreReport(),
): Promise<number> {
  if (backupIdPattern.test(id)) report.id = id;
  const commonGitDir = await realpath(repository.commonGitDir);
  let backup;
  try { backup = await readPublishedBackup(commonGitDir, id); }
  catch (error) { throw new Error(error instanceof Error ? error.message : "Backup cannot be read."); }
  const { record } = backup;
  // Location inside this common Git directory plus the pinned ref prove membership;
  // the recorded absolute path is informational so a moved repository stays restorable.
  const gitCwd = repository.primaryWorktreeRoot;
  const pinned = await git(gitCwd, ["rev-parse", "--verify", `${record.ref}^{commit}`]);
  if (pinned.exitCode !== 0 || pinned.stdout !== refTarget(record)) {
    throw new Error("The backup's private Git ref is missing or no longer names its commit; it was not restored.");
  }
  const restoreFiles = await verifiedFiles(gitCwd, backup);
  const destination = await destinationPath(cwd, destinationInput, commonGitDir);
  const branch = recoveryBranch(record.id);
  const existing = await git(gitCwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (existing.exitCode === 0) throw new Error(`Recovery branch ${safeDisplay(branch)} already exists; inspect or remove it before restoring again.`);
  if (existing.exitCode !== 1) throw new Error("Cannot check for an existing recovery branch; backup was not restored.");

  const added = await git(gitCwd, ["worktree", "add", "--no-checkout", "-b", branch,
    "--", destination, record.commit]);
  if (added.exitCode !== 0) {
    await reportLeftovers(report, gitCwd, destination, branch);
    if (await exists(destination)) throw incompleteRestore(destination, branch, record.id);
    const leftover = await git(gitCwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    if (leftover.exitCode !== 1) {
      throw new FormattedError(`Git could not create the recovery worktree, but it may have created branch ${safeDisplay(branch)}. Nothing else was restored; the backup and source were not changed. After checking it, remove the branch before retrying:\n  git branch -D -- ${shellQuoteForDisplay(branch)}`);
    }
    throw new Error("Git could not create the recovery worktree; nothing was restored. Check that the destination's parent is writable and that no branch named recovery exists.");
  }
  try {
    const trees = await listWorktreeInventory(repository);
    const tree = trees.find(candidate => samePath(candidate.path, destination));
    if (!tree || tree.branch !== branch || tree.head !== record.commit) throw new Error("Recovery worktree identity mismatch");
    await assertWorktreeIdentity(repository, uninspected(tree));
    await restoreFiles(destination);
    const index = await git(destination, ["read-tree", record.commit]);
    if (index.exitCode !== 0) throw new Error("read-tree failed");
  } catch {
    await reportLeftovers(report, gitCwd, destination, branch);
    throw incompleteRestore(destination, branch, record.id);
  }
  report.result = "restored";
  report.worktree = destination;
  report.branch = branch;
  report.commit = record.commit;
  io.stdout([
    `Restored backup ${record.id}`,
    `Recovery worktree: ${safeDisplay(destination)}`,
    `Recovery branch: ${safeDisplay(branch)} at ${record.commit}`,
    `Original branch: ${record.branch === null ? "detached HEAD" : safeDisplay(record.branch)}`,
    "Backed-up changes appear as unstaged or untracked files; original staging was not restored.",
    ...record.version === 3 ? ["Ignored files were not in this backup."] : [],
    "No hooks, setup, editors or agents were run. The backup was kept unchanged.",
    `Inspect with: git -C ${shellQuoteForDisplay(destination)} status`,
    "",
  ].join("\n"));
  return 0;
}
