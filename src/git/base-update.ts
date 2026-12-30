// What `timber rebase` and `timber merge` share: selecting and pinning a base, verifying the
// worktree, running one owned Git command and saving the base that was used.
import { createIgnoredPathIndex } from "./ignored-path-index";
import { WorktreeReadPhase } from "./worktree-read-phase";
import { samePath } from "../platform/paths";
import { cancelGitTree, childExitCode } from "../platform/signals";
import { isAbsolute } from "node:path";
import { execa } from "execa";
import { baseRefDisplay, shellQuoteForDisplay, jsonDisplay, safeDisplay, FormattedError } from "../display";
import type { CommandIO } from "../services";
import type { RepositoryConfig, RepositoryContext, Worktree } from "../types";
import { inspectWorktree, listWorktreeInventory } from "./worktrees";
import { gitOperation } from "./operations";
import { readBaseAssociation, writeBaseAssociation } from "./base-metadata";
import { isFullCommitHash, refuseAbbreviatedHash, resolveTagBase, verifyCommitBase } from "./commit-base";
import { gitCommand, longPathArgs } from "../platform/git-command";
import { PrivateFolderError } from "../platform/private-storage";

export const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** The command, as its diagnostics name it. */
export interface BaseUpdateWording {
  /** Also the name `gitOperation` reports while Git has this command paused. */
  verb: "rebase" | "merge";
  title: "Rebase" | "Merge";
  gerund: "rebasing" | "merging";
}
const rebaseVerbs: BaseUpdateWording = { verb: "rebase", title: "Rebase", gerund: "rebasing" };

export type BaseUpdateResult<Done extends string> = Done | "up-to-date" | "conflicts" | "refused" | "failed";

/** Observed facts for the machine record; filled in as each one is verified. */
export interface BaseUpdateReport<Done extends string> {
  result: BaseUpdateResult<Done>;
  /** Canonical base ref that was selected. */
  base: string | null;
  /** Pinned commit the branch was (or would have been) rebased onto or merged with. */
  baseCommit: string | null;
  /** Verified branch tip before the update. */
  originalTip: string | null;
  /** Worktree-relative unmerged paths; empty unless result is "conflicts". */
  conflicts: string[];
  /** True only after the base association was actually written. */
  baseSaved: boolean;
}

/** Until an update proves otherwise, a stop is a refusal that changed nothing. */
export function createBaseUpdateReport<Done extends string>(): BaseUpdateReport<Done> {
  return { result: "refused", base: null, baseCommit: null, originalTip: null, conflicts: [], baseSaved: false };
}

// An operation that broke (network, Git, hook, metadata), unlike a safety refusal.
const operationFailures = new WeakSet<Error>();
function operationFailure<E extends Error>(error: E): E {
  operationFailures.add(error);
  return error;
}

/** True when a rebase, merge or base check broke (network, Git, metadata) rather than refused. */
export function isOperationFailure(error: unknown): boolean {
  return error instanceof Error && operationFailures.has(error);
}

export const baseUpdateEnvironment = {
  GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "false", SSH_ASKPASS: "false", GCM_INTERACTIVE: "Never",
  GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true", GIT_OPTIONAL_LOCKS: "0",
};

export async function git(cwd: string, args: readonly string[], timeout?: number, verbs = rebaseVerbs) {
  try {
    return await execa(gitCommand(), [...longPathArgs, ...args], {
      cwd, stdin: "ignore", reject: false, env: baseUpdateEnvironment, stripFinalNewline: false,
      ...(timeout === undefined ? {} : { timeout }),
    });
  } catch {
    throw operationFailure(new Error(`Could not start or complete Git for ${verbs.verb}; check Git installation, repository access and network availability. No automatic recovery was attempted.`));
  }
}

async function output(cwd: string, args: readonly string[], verbs: BaseUpdateWording, timeout?: number): Promise<string> {
  const result = await git(cwd, args, timeout, verbs);
  if (result.exitCode !== 0) throw new Error(`Git could not verify ${verbs.verb} inputs; check repository access and remote/base selection.`);
  return result.stdout.replace(/\n$/, "");
}

export interface OwnedGitResult {
  exitCode: number | undefined;
  signal: NodeJS.Signals | undefined;
  /** Signal Timber received and forwarded while Git ran. */
  requestedSignal: NodeJS.Signals | null;
}

/**
 * Await one owned noninteractive Git process group with closed stdin and disabled
 * editors. Cancellation signals that group, including Git hook descendants.
 * Throws only when Git could not be started or awaited.
 */
export async function runOwnedGit(cwd: string, args: readonly string[], env: Record<string, string> = {}): Promise<OwnedGitResult> {
  let requestedSignal: NodeJS.Signals | null = null;
  const child = execa(gitCommand(), [...longPathArgs, ...args], {
    cwd, stdin: "ignore", reject: false, env: { ...baseUpdateEnvironment, ...env }, detached: process.platform !== "win32",
  });
  // POSIX owns a process group. Windows shares the console for Ctrl-C and
  // uses an explicitly cancelled child tree for process-directed shutdown.
  let cancellation: Promise<void> | undefined;
  const forward = (signal: NodeJS.Signals) => {
    requestedSignal = signal;
    if (process.platform === "win32" && signal === "SIGINT" && process.stdin.isTTY) return;
    cancellation ??= cancelGitTree(child.pid, signal).catch(() => {});
  };
  const interrupt = () => forward("SIGINT");
  const terminate = () => forward("SIGTERM");
  process.on("SIGINT", interrupt); process.on("SIGTERM", terminate);
  try {
    const result = await child;
    return { exitCode: result.exitCode, signal: result.signal, requestedSignal };
  } finally {
    process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", terminate); await cancellation;
  }
}

/** Native continue/abort guidance for a paused rebase in the given worktree. */
export function rebaseRecovery(path: string): string {
  const quoted = shellQuoteForDisplay(path);
  return `Inspect Git state. Resolve and stage conflicts, then run: git -C ${quoted} rebase --continue\nContinuing can reveal conflicts in later commits. To restore the original branch state explicitly: git -C ${quoted} rebase --abort`;
}

/** Native continue/abort guidance for a paused merge in the given worktree. */
export function mergeRecovery(path: string, step = "Resolve and stage conflicts"): string {
  const quoted = shellQuoteForDisplay(path);
  return `Inspect Git state. ${step}, then run: git -C ${quoted} merge --continue\nTo restore the branch to its state before the merge: git -C ${quoted} merge --abort`;
}

function operationGuidance(operation: string, path: string, verbs: BaseUpdateWording): string {
  if (operation.includes("rebase")) return rebaseRecovery(path);
  // A rejecting hook leaves a merge in progress with no conflicts.
  if (operation === "merge" && verbs.verb === "merge") return mergeRecovery(path, "Resolve and stage any conflicts");
  return "Use Git's native continue/abort commands for that operation.";
}

async function assertIdle(path: string, verbs: BaseUpdateWording): Promise<void> {
  const operation = await gitOperation(path);
  if (operation !== null) {
    throw new FormattedError(`An existing ${operation} operation is in progress at ${safeDisplay(path)}; finish or abort it explicitly before retrying.\n${operationGuidance(operation, path, verbs)}`);
  }
}

async function preflight(
  repository: RepositoryContext, selected: Worktree, verbs: BaseUpdateWording,
  gitDirectory?: string, phase = new WorktreeReadPhase(repository),
): Promise<Worktree> {
  const { verb, title } = verbs;
  if (!isAbsolute(selected.path)) throw new Error(`${title} requires an absolute registered worktree path.`);
  const trees = await listWorktreeInventory(repository);
  const matches = trees.filter(tree => samePath(tree.path, selected.path));
  if (matches.length !== 1) throw new Error("Selected worktree is no longer uniquely registered.");
  const tree = await inspectWorktree(repository, matches[0]!, phase);
  if (!tree.pathExists || tree.prunable !== null || tree.locked !== null) throw new Error(`Selected worktree is missing, stale or locked; repair it explicitly before ${verb}.`);
  await phase.gitDirectory(tree);
  // Paused rebase usually has detached HEAD; explain recovery before detached refusal.
  await assertIdle(tree.path, verbs);
  if (tree.branch === null || tree.head === null) throw new Error(`Cannot ${verb} a detached or unborn worktree; check out an existing branch explicitly.`);
  if (trees.some(other => !samePath(other.path, tree.path) && other.branch === tree.branch)) throw new Error(`Selected branch is checked out in another worktree; ${verb} would change its shared branch ref.`);
  if (tree.branch !== selected.branch || tree.head !== selected.head) throw new Error(`Selected worktree branch or original tip changed; rerun timber ${verb}.`);
  const actualGitDirectory = await phase.gitDirectory(tree);
  if (gitDirectory !== undefined && !samePath(actualGitDirectory, gitDirectory)) throw new Error(`Selected worktree Git identity changed; ${verb} was not started.`);
  if (await output(tree.path, ["symbolic-ref", "--quiet", "HEAD"], verbs) !== `refs/heads/${tree.branch}`
    || await output(tree.path, ["rev-parse", "--verify", "HEAD^{commit}"], verbs) !== selected.head) {
    throw new Error(`Selected worktree branch or original tip changed; ${verb} was not started.`);
  }
  if (tree.status.kind !== "known") throw new Error(`Cannot verify worktree file status; ${verb} was not started.`);
  if (tree.status.modified.length || tree.status.untracked.length) throw new Error(`${title} requires a clean index/worktree with no staged, unstaged, unmerged or untracked files; preserve them first.`);
  return tree;
}

/** Command wording for base diagnostics shared by `rebase --base` and `base --set`. */
export interface BaseWording {
  /** Option that selects a replacement, such as "--base". */
  flag: string;
  /** What did not happen when discovery fails, such as "Rebase was not started." */
  stopped: string;
}

/**
 * Validate an explicit base with the same forms and checks as `rebase --base`, without fetching:
 * a full commit hash must name an existing commit, and an abbreviated one naming no branch is refused;
 * a tag is peeled to its commit (see resolveTagBase);
 * refs/heads/<branch> must be a direct existing local branch other than `targetBranch`;
 * other forms must name a live branch on the configured, sole or named remote.
 */
export async function selectBaseRef(
  repository: RepositoryContext, config: RepositoryConfig, input: string, cwd: string,
  targetBranch: string | null, wording: BaseWording,
): Promise<{ ref: string; commit: string; local: boolean }> {
  if (isFullCommitHash(input)) {
    const commit = await verifyCommitBase(cwd, input, wording.flag);
    return { ref: commit, commit, local: true };
  }
  await refuseAbbreviatedHash(cwd, input, wording.flag);
  const tag = await resolveTagBase(cwd, input, repository.remotes, wording.flag);
  if (tag !== null) return { ref: tag, commit: tag, local: true };
  if (input.startsWith("refs/heads/")) {
    if (targetBranch !== null && input === `refs/heads/${targetBranch}`) {
      throw new Error(`Cannot use the worktree's own branch as its base; select another branch with ${wording.flag}.`);
    }
    return { ref: input, commit: await localBase(cwd, input, wording, rebaseVerbs), local: true };
  }
  const base = await remoteBase(repository, config, input, cwd, wording, rebaseVerbs);
  return { ref: base.ref, commit: base.advertisedCommit, local: false };
}

async function remoteBase(
  repository: RepositoryContext, config: RepositoryConfig, explicit: string | undefined, cwd: string,
  wording: BaseWording, verbs: BaseUpdateWording,
) {
  const input = explicit ?? config.baseBranch;
  const canonical = input?.startsWith("refs/remotes/") === true;
  const qualified = input === null ? undefined : [...repository.remotes].sort((a, b) => b.name.length - a.name.length)
    .find(remote => input.startsWith((canonical ? "refs/remotes/" : "") + remote.name + "/"));
  if (canonical && !qualified) throw new Error(`Saved remote base no longer exists; choose a replacement with ${wording.flag} <ref>.`);
  const remoteName = qualified?.name ?? config.remote ?? (repository.remotes.length === 1 ? repository.remotes[0]!.name : null);
  const remote = repository.remotes.find(candidate => candidate.name === remoteName);
  if (!remote) throw new Error(`Remote is missing or ambiguous; configure remote, use ${wording.flag} <remote/branch>, or use ${wording.flag} refs/heads/<branch> for a local base.`);
  const requested = qualified ? input!.slice(qualified.name.length + 1 + (canonical ? "refs/remotes/".length : 0)) : input;
  if (requested !== null) {
    const checked = await git(cwd, ["check-ref-format", `refs/heads/${requested}`], undefined, verbs);
    if (requested === "HEAD" || checked.exitCode !== 0) throw new Error("Invalid remote base branch; use a plain branch or remote/branch.");
  }
  let advertisement: string;
  try { advertisement = await output(cwd, ["ls-remote", "--symref", "--", remote.name, "HEAD", "refs/heads/*"], verbs, 10_000); }
  catch { throw operationFailure(new Error(`Could not discover the live remote base; check authentication/network access. ${wording.stopped}`)); }
  const heads = new Map<string, string>();
  let defaultName: string | null = null;
  for (const line of advertisement.split("\n").filter(Boolean)) {
    const symbolic = /^ref: refs\/heads\/(.+)\tHEAD$/u.exec(line);
    if (symbolic) { defaultName = symbolic[1]!; continue; }
    const row = /^(\S+)\t(.+)$/u.exec(line);
    if (!row || !objectId.test(row[1]!)) throw new Error("Cannot validate live remote branch advertisement.");
    if (row[2]!.startsWith("refs/heads/")) heads.set(row[2]!.slice(11), row[1]!);
  }
  const cachedDefault = remote.defaultBranchRef?.startsWith(`refs/remotes/${remote.name}/`)
    ? remote.defaultBranchRef.slice(`refs/remotes/${remote.name}/`.length) : null;
  const fallback = ["main", "master"].filter(name => heads.has(name));
  const name = requested ?? defaultName ?? cachedDefault ?? (fallback.length === 1 ? fallback[0]! : null);
  if (!name || !heads.has(name)) throw new Error(`Remote base is missing or ambiguous; use ${wording.flag} <remote/branch>.`);
  return { remote: remote.name, name, advertisedCommit: heads.get(name)!, ref: `refs/remotes/${remote.name}/${name}` };
}

/** Refuse when a file of any revision Git may write would land on ignored content. */
async function preserveIgnored(tree: Worktree, revisions: () => Promise<readonly string[]>, verbs: BaseUpdateWording): Promise<void> {
  if (tree.status.kind !== "known" || !tree.status.ignored.length) return;
  const ignoredCollision = createIgnoredPathIndex(tree.status.ignored);
  for (const revision of await revisions()) {
    if (!objectId.test(revision)) throw new Error("Cannot validate commits for ignored-file preservation.");
    const result = await git(tree.path, ["ls-tree", "-r", "--name-only", "-z", revision], undefined, verbs);
    if (result.exitCode !== 0) throw new Error(`Cannot verify ignored-file preservation; ${verbs.verb} was not started.`);
    for (const tracked of result.stdout.split("\0").filter(Boolean)) {
      const ignoredPath = ignoredCollision(tracked);
      if (ignoredPath !== undefined) {
        throw new Error(`${verbs.title} could overwrite ignored content at ${jsonDisplay(ignoredPath)}; move or preserve it elsewhere before retrying.`);
      }
    }
  }
}

async function localBase(cwd: string, ref: string, wording: BaseWording, verbs: BaseUpdateWording): Promise<string> {
  const valid = await git(cwd, ["check-ref-format", ref], undefined, verbs);
  const symbolic = await git(cwd, ["symbolic-ref", "--quiet", ref], undefined, verbs);
  if (valid.exitCode !== 0 || symbolic.exitCode !== 1) {
    throw new Error(`Local base must be a valid direct branch ref; select refs/heads/<branch> with ${wording.flag}.`);
  }
  const result = await git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`], undefined, verbs);
  const commit = result.stdout.trim();
  if (result.exitCode !== 0 || !objectId.test(commit)) {
    throw new Error(`Local base is missing or invalid; choose a replacement with ${wording.flag} refs/heads/<branch>.`);
  }
  return commit;
}

/** How one command differs from the other once the base is pinned. */
export interface BaseUpdateStrategy<Done extends string> {
  wording: BaseUpdateWording;
  done: Done;
  completed: string;
  /** Refuse, before any change, a base this command cannot apply. */
  assertApplicable?(tree: Worktree, commit: string): Promise<void>;
  /** Commits or trees whose files Git may write into the worktree. */
  writtenRevisions(tree: Worktree, commit: string): Promise<readonly string[]>;
  /** Run the Git command. `base` is how a person named the pinned commit. */
  run(tree: Worktree, commit: string, base: string): Promise<OwnedGitResult>;
  /** The branch Git's paused state belongs to, as a full ref. */
  pausedBranch(path: string, gitDirectory: string): Promise<string>;
  /** Guidance for a paused update with conflicts. */
  recovery(path: string): string;
  /** Guidance for a stop that left the operation in progress without conflicts. */
  failedRecovery(path: string): string;
  /** `rebase --resolve`: report a verified conflict pause without manual guidance; the caller continues. */
  assisted?: boolean;
}

/** One run of a command against one verified worktree. */
interface Update<Done extends string> {
  strategy: BaseUpdateStrategy<Done>;
  repository: RepositoryContext;
  selected: Worktree;
  config: RepositoryConfig;
  explicitBase: string | undefined;
  io: CommandIO;
  report: BaseUpdateReport<Done>;
}

/** The base as verified and fixed for this run. */
interface PinnedBase {
  kind: "commit" | "local" | "remote";
  /** What is saved for the worktree: a canonical branch ref, or the commit itself. */
  ref: string;
  commit: string;
  /** How the output shows the base. */
  label: string;
  /** What a person calls it, for a commit message. */
  name: string;
}

const baseWording = ({ title }: BaseUpdateWording): BaseWording => ({ flag: "--base", stopped: `${title} was not started.` });

/** Select a remembered/explicit base, fetching only remote bases, and apply it to the branch. */
export async function updateFromBase<Done extends string>(
  strategy: BaseUpdateStrategy<Done>, repository: RepositoryContext, selected: Worktree, config: RepositoryConfig,
  explicitBase: string | undefined, io: CommandIO, report: BaseUpdateReport<Done>,
): Promise<number> {
  try {
    return await updateSelected({ strategy, repository, selected, config, explicitBase, io, report });
  } catch (error) {
    // A paused update stays "conflicts" even when saving its base failed.
    if (report.result === "refused" && isOperationFailure(error)) report.result = "failed";
    throw error;
  }
}

/** The base to use, as typed or saved; a typed tag becomes the commit it points to. */
async function requestedBase<Done extends string>(
  { repository, selected, explicitBase }: Update<Done>, phase: WorktreeReadPhase,
): Promise<{ input: string | undefined; tag: string | null }> {
  const association = await readBaseAssociation(repository, selected, phase);
  if (association.kind === "invalid" && (association.reason !== "stale" || explicitBase === undefined)) {
    throw new Error("Cannot read saved base association; inspect the worktree's private Git metadata, then select a replacement with --base <ref>.");
  }
  if (explicitBase !== undefined) {
    if (isFullCommitHash(explicitBase)) return { input: explicitBase, tag: null };
    await refuseAbbreviatedHash(selected.path, explicitBase, "--base");
    // A tag is pinned to its commit, so it applies and saves like a commit base.
    const commit = await resolveTagBase(selected.path, explicitBase, repository.remotes, "--base");
    return commit === null ? { input: explicitBase, tag: null } : { input: commit, tag: explicitBase.replace(/^refs\/tags\//, "") };
  }
  if (association.kind === "assigned") return { input: association.ref, tag: null };
  return { input: association.kind === "commit" ? association.commit : undefined, tag: null };
}

async function pinBase<Done extends string>(update: Update<Done>, gitDirectory: string, phase: WorktreeReadPhase): Promise<PinnedBase> {
  const { strategy, repository, selected, io, report } = update;
  const verbs = strategy.wording;
  const { input, tag } = await requestedBase(update, phase);
  if (input !== undefined && isFullCommitHash(input)) {
    // A commit never moves, so there is nothing to fetch and no freshness warning.
    const commit = await verifyCommitBase(selected.path, input, "--base");
    report.base = commit;
    return { kind: "commit", ref: commit, commit, label: commit, name: tag === null ? "pinned commit" : `tag '${tag}'` };
  }
  if (!input?.startsWith("refs/heads/")) return fetchRemoteBase(update, input, gitDirectory);
  if (input === `refs/heads/${selected.branch}`) throw new Error(`Cannot use the target branch itself as its ${verbs.verb} base; select another branch with --base.`);
  const commit = await localBase(selected.path, input, baseWording(verbs), verbs);
  const name = input.slice("refs/heads/".length);
  report.base = input;
  io.stderr(`warning: Using local branch '${safeDisplay(name)}' as the base. Timber will not fetch or pull it. Make sure it is up to date before ${verbs.gerund}.\n`);
  return { kind: "local", ref: input, commit, label: baseRefDisplay(input, repository.remotes), name };
}

async function fetchRemoteBase<Done extends string>(
  { strategy, repository, selected, config, report }: Update<Done>, input: string | undefined, gitDirectory: string,
): Promise<PinnedBase> {
  const verbs = strategy.wording;
  const base = await remoteBase(repository, config, input, selected.path, baseWording(verbs), verbs);
  report.base = base.ref;
  await preflight(repository, selected, verbs, gitDirectory);
  const fetched = await git(selected.path, [
    "fetch", "--no-tags", "--no-prune", "--no-prune-tags", "--no-recurse-submodules", "--refmap=", "--", base.remote,
    `refs/heads/${base.name}`,
  ], 10_000, verbs);
  if (fetched.exitCode !== 0) throw operationFailure(new Error(`Remote base fetch failed; check branch existence/authentication/network access. ${verbs.title} was not started; no cached fallback was used.`));
  const commit = await output(selected.path, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"], verbs);
  if (!objectId.test(commit) || commit !== base.advertisedCommit) throw operationFailure(new Error(`Fetched base moved or could not be validated; ${verbs.verb} was not started. Rerun to select the latest base.`));
  const name = `${base.remote}/${base.name}`;
  return { kind: "remote", ref: base.ref, commit, label: name, name };
}

async function saveBase<Done extends string>(
  { strategy, repository, selected, report }: Update<Done>, ref: string, gitDirectory: string, paused: boolean,
): Promise<void> {
  const verbs = strategy.wording;
  const { verb } = verbs;
  try {
    if (!samePath(await output(selected.path, ["rev-parse", "--absolute-git-dir"], verbs), gitDirectory)) throw new Error("Git identity changed");
    const branch = paused
      ? await strategy.pausedBranch(selected.path, gitDirectory)
      : await output(selected.path, ["symbolic-ref", "--quiet", "HEAD"], verbs);
    if (branch !== `refs/heads/${selected.branch}`) throw new Error("Branch changed");
    await writeBaseAssociation(repository, selected, ref);
    report.baseSaved = true;
  } catch (error) {
    const folder = error instanceof PrivateFolderError ? `\n${error.message}` : "";
    throw operationFailure(new FormattedError(`Git ${verb} ${paused ? "paused with conflicts" : "completed (or was already up to date)"}, but the base association could not be saved. Workspace retained; inspect private Git metadata and after resolving any operation, retry with:\ntimber ${verb} --base ${shellQuoteForDisplay(ref)} -- ${shellQuoteForDisplay(selected.path)}\n${paused ? strategy.recovery(selected.path) : "No automatic reset or abort was attempted."}${folder}`));
  }
}

async function updateSelected<Done extends string>(update: Update<Done>): Promise<number> {
  const { strategy, repository, selected, io, report } = update;
  const verbs = strategy.wording;
  const { verb } = verbs;
  const phase = new WorktreeReadPhase(repository);
  await preflight(repository, selected, verbs, undefined, phase);
  report.originalTip = selected.head;
  const gitDirectory = await phase.gitDirectory(selected);
  const base = await pinBase(update, gitDirectory, phase);
  const { commit } = base;
  report.baseCommit = commit;
  async function revalidateLocal() {
    if (base.kind === "local" && await localBase(selected.path, base.ref, baseWording(verbs), verbs) !== commit) {
      throw new Error(`Local base changed; ${verb} was not started. Retry to select its latest tip.`);
    }
  }
  const baseLines = base.kind === "commit" ? `Commit base: ${commit}\n`
    : `${base.kind === "remote" ? "Remote" : "Local"} base: ${safeDisplay(base.label)}\n${base.kind === "remote" ? "Fetched" : "Local"} base commit: ${commit}\n`;
  io.stdout(`Worktree: ${safeDisplay(selected.path)}\nBranch: ${safeDisplay(selected.branch!)}\n${baseLines}Original branch tip: ${selected.head}\n`);
  const tree = await preflight(repository, selected, verbs, gitDirectory);
  await revalidateLocal();
  const contained = await git(selected.path, ["merge-base", "--is-ancestor", commit, selected.head!], undefined, verbs);
  if (contained.exitCode === 0) {
    await revalidateLocal();
    await saveBase(update, base.ref, gitDirectory, false);
    report.result = "up-to-date";
    io.stdout("Already up to date.\n");
    return 0;
  }
  if (contained.exitCode !== 1) throw new Error(`Cannot verify base ancestry; ${verb} was not started. Fetch metadata may have changed.`);
  await strategy.assertApplicable?.(tree, commit);
  await preserveIgnored(tree, () => strategy.writtenRevisions(tree, commit), verbs);
  await preflight(repository, selected, verbs, gitDirectory);
  await revalidateLocal();
  let result: OwnedGitResult;
  try {
    result = await strategy.run(tree, commit, base.name);
  } catch {
    throw operationFailure(new FormattedError(`Git ${verb} could not start or finish. Original branch tip: ${selected.head}. Workspace retained; no automatic abort/reset.\n${strategy.recovery(selected.path)}`));
  }
  if (result.exitCode !== 0) return reportStop(update, base, gitDirectory, result);
  await saveBase(update, base.ref, gitDirectory, false);
  report.result = strategy.done;
  io.stdout(strategy.completed);
  return 0;
}

async function unmergedPaths(cwd: string, verbs: BaseUpdateWording): Promise<string[]> {
  try {
    const unmerged = await git(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"], undefined, verbs);
    return unmerged.exitCode === 0 ? unmerged.stdout.split("\0").filter(Boolean) : [];
  } catch {
    return []; // Recovery guidance still applies when inspection fails.
  }
}

function stopSummary({ verb, title }: BaseUpdateWording, conflicts: readonly string[], signal: NodeJS.Signals | undefined): string {
  if (conflicts.length) return `${title} paused with conflicts`;
  return signal ? `${title} interrupted by ${signal}` : `Git ${verb} failed (hook rejection or another non-conflict error)`;
}

function stopGuidance<Done extends string>(
  strategy: BaseUpdateStrategy<Done>, path: string, operation: string | null, conflicts: readonly string[],
): string {
  if (operation === null) return "No in-progress Git operation was found. Inspect the worktree with git status before retrying; no automatic abort/reset was attempted.";
  return conflicts.length ? strategy.recovery(path) : strategy.failedRecovery(path);
}

/** Git ran and stopped: tell a verified conflict pause from a failure, and how to recover. */
async function reportStop<Done extends string>(
  update: Update<Done>, base: PinnedBase, gitDirectory: string, result: OwnedGitResult,
): Promise<number> {
  const { strategy, selected, io, report } = update;
  const { verb, title } = strategy.wording;
  const conflicts = await unmergedPaths(selected.path, strategy.wording);
  const status = childExitCode(result.exitCode, result.signal ?? (process.platform === "win32" ? result.requestedSignal : null)) || 1;
  let operation: string | null;
  try { operation = await gitOperation(selected.path); } catch { operation = "unknown"; }
  const paused = conflicts.length > 0 && operation === verb && !result.signal;
  // Only a verified pause is "conflicts"; anything else nonzero is a failure.
  report.result = paused ? "conflicts" : "failed";
  if (paused) report.conflicts = conflicts;
  const listed = conflicts.map(path => `  ${jsonDisplay(path)}\n`);
  if (strategy.assisted && paused) {
    // The caller hands a verified pause to the assistant and owns recovery guidance.
    await saveBase(update, base.ref, gitDirectory, true);
    io.stdout(`${title} paused with conflicts:\n${listed.join("")}`);
    return status;
  }
  io.stderr(`error: ${stopSummary(strategy.wording, conflicts, result.signal)}. Workspace retained at ${safeDisplay(selected.path)}; branch ${safeDisplay(selected.branch!)}, base ${safeDisplay(base.label)}, original tip ${selected.head}.\n`);
  for (const line of listed) io.stderr(line);
  if (paused) await saveBase(update, base.ref, gitDirectory, true);
  io.stderr(stopGuidance(strategy, selected.path, operation, conflicts) + "\n");
  return status;
}
