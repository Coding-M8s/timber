import { execa } from "execa";
import { baseRefDisplay, FormattedError, safeDisplay, shellQuoteForDisplay } from "../display";
import { gitCommand } from "../platform/git-command";
import type { AncestryState, PublicationState, RepositoryConfig, RepositoryContext, ValidatedBase, WorktreeInventory } from "../types";
import { listBranches, resolveBase } from "./branches";
import { removeBranchRef } from "./cleanup";
import { refreshCleanupBase } from "./cleanup-base";
import { ancestry, readCleanupPublication } from "./cleanup-evidence";
import { hasIntegratedContent } from "./cleanup-integration";
import { branchHold } from "./rebase-scan";
import { discoverRepository } from "./repository";
import { listWorktreeInventory } from "./worktrees";

interface UnkeptCommit { commit: string; subject: string }

/**
 * Why deleting is safe: the commits are in the base, on the live upstream, or in other local
 * branches and tags. `none` lists commits that need the person's confirmation.
 */
export type BranchPreservation = "integrated" | "published" | "contained" | "none";

export interface BranchDeletion {
  branch: string;
  ref: string;
  commit: string;
  subject: string;
  base: ValidatedBase | null;
  preservation: BranchPreservation;
  /** Where the commits are kept, as people read it; null for `none` or when several refs hold them together. */
  keptIn: string | null;
  /** Why confirmation is needed; null unless `none`. */
  reason: string | null;
  /** Every commit kept nowhere else, newest first. Empty unless `none`. */
  unkept: UnkeptCommit[];
  /** Private comparison data; may contain a credential-bearing URL. Never display it. */
  upstreamIdentity: string | null;
}

async function git(repository: RepositoryContext, args: readonly string[], input?: string) {
  return execa(gitCommand(), [...args], {
    cwd: repository.primaryWorktreeRoot, reject: false,
    ...(input === undefined ? { stdin: "ignore" as const } : { input }),
    env: {
      GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "false", SSH_ASKPASS: "false", GCM_INTERACTIVE: "Never",
    },
  });
}

async function output(repository: RepositoryContext, args: readonly string[], failure: string, input?: string): Promise<string> {
  const result = await git(repository, args, input);
  if (result.exitCode !== 0) throw new Error(`${failure} The local branch is retained.`);
  return result.stdout;
}

/** The exact direct local branch. Refs are matched by name, so a case-folding filesystem cannot alias one. */
async function localBranch(
  repository: RepositoryContext, name: string,
): Promise<{ ref: string; commit: string; hasUpstream: boolean }> {
  const found = (await listBranches(repository)).find(branch => branch.kind === "local" && branch.name === name);
  if (found?.kind !== "local") {
    const symbolic = await git(repository, ["symbolic-ref", "--quiet", `refs/heads/${name}`]);
    throw new Error(symbolic.exitCode === 0
      ? `Local branch ${safeDisplay(name)} is not a direct ref, so it was not deleted.`
      : `No local branch is named ${safeDisplay(name)}. Give the exact branch name.`);
  }
  const commit = await output(repository, ["rev-parse", "--verify", "--quiet", `${found.ref}^{commit}`],
    `Local branch ${safeDisplay(name)} does not point to a commit.`);
  return { ref: found.ref, commit, hasUpstream: found.upstream !== null };
}

/** What holds a checked-out branch, and what to do about it. */
function heldByWorktree(tree: WorktreeInventory): string {
  const path = safeDisplay(tree.path);
  if (tree.isPrimary) return `is checked out in the primary worktree at ${path}. Switch that checkout to another branch first.`;
  if (tree.prunable !== null) return `is still registered to the missing worktree at ${path}. Run git worktree prune, then retry.`;
  return `is checked out in the worktree at ${path}. Use timber done to remove that worktree and its branch.`;
}

async function refuseInUse(repository: RepositoryContext, name: string): Promise<void> {
  const holder = (await listWorktreeInventory(repository)).find(tree => tree.branch === name);
  if (holder) throw new Error(`Branch ${safeDisplay(name)} ${heldByWorktree(holder)}`);
  const hold = await branchHold(repository.commonGitDir, name);
  if (hold !== null) throw new Error(`Branch ${safeDisplay(name)} cannot be deleted: ${hold}.`);
}

/** The remote's default branch name, from its cached HEAD or else by asking the remote. */
async function remoteDefault(repository: RepositoryContext, remote: RepositoryContext["remotes"][number]): Promise<string | null> {
  const cached = remote.defaultBranchRef;
  if (cached !== null) {
    for (const prefix of [`refs/remotes/${remote.name}/`, "refs/heads/"]) {
      if (cached.startsWith(prefix)) return cached.slice(prefix.length);
    }
  }
  try {
    const result = await execa(gitCommand(), ["ls-remote", "--symref", "--", remote.name, "HEAD"], {
      cwd: repository.primaryWorktreeRoot, reject: false, stdin: "ignore", timeout: 10_000,
      env: { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "false", SSH_ASKPASS: "false", GCM_INTERACTIVE: "Never" },
    });
    return result.exitCode === 0 ? /^ref: refs\/heads\/(.+)\tHEAD$/mu.exec(result.stdout)?.[1] ?? null : null;
  } catch {
    return null;
  }
}

/** A configured base_branch may be written with a ref or remote prefix; protect every reading of it. */
function configuredNames(repository: RepositoryContext, base: string): string[] {
  const prefixes = ["refs/heads/", ...repository.remotes.flatMap(remote => [`refs/remotes/${remote.name}/`, `${remote.name}/`])];
  return [base, ...prefixes.filter(prefix => base.startsWith(prefix)).map(prefix => base.slice(prefix.length))];
}

/** Why `name` is, or may be, a remote's default branch; null when it is not. */
async function defaultBranchReason(repository: RepositoryContext, name: string): Promise<string | null> {
  const defaults = await Promise.all(repository.remotes.map(remote => remoteDefault(repository, remote)));
  if (defaults.includes(name)) return "a remote's default branch";
  // With any default unknown, the usual names may be it.
  const unknown = defaults.length === 0 || defaults.includes(null);
  return unknown && (name === "main" || name === "master") ? "possibly the default branch" : null;
}

async function refuseDefault(
  repository: RepositoryContext, config: RepositoryConfig, name: string, ref: string, base: ValidatedBase | null,
): Promise<void> {
  const refuse = (why: string) => new Error(`Branch ${safeDisplay(name)} is ${why}, so it cannot be deleted.`);
  if (config.baseBranch !== null && configuredNames(repository, config.baseBranch).includes(name)) {
    throw refuse("the configured base branch");
  }
  if (base?.ref === ref) throw refuse("the base branch");
  const reason = await defaultBranchReason(repository, name);
  if (reason !== null) throw refuse(reason);
}

/** The explicit base, else the configured or default one, refreshed when remote. Null when none resolves. */
async function selectBase(repository: RepositoryContext, config: RepositoryConfig, explicit?: string): Promise<ValidatedBase | null> {
  let base: ValidatedBase;
  try {
    base = await resolveBase(repository, config, explicit);
  } catch (error) {
    if (explicit !== undefined) throw error;
    return null;
  }
  return refreshCleanupBase(repository, base, "the local branch is retained");
}

/** Local branches and tags other than `ref`. Symbolic branches are excluded: an alias of `ref` keeps nothing. */
async function otherRefs(repository: RepositoryContext, ref: string): Promise<string[]> {
  const listed = await output(repository, ["for-each-ref", "--format=%(refname)%00%(symref)", "refs/heads", "refs/tags"],
    "Could not read local branches and tags.");
  return listed.split("\n").filter(Boolean).flatMap(line => {
    const [name, symbolic] = line.split("\0");
    return name && !symbolic && name !== ref ? [name] : [];
  });
}

/** Commits of `commit` that neither the base, the live upstream, nor another local branch or tag holds. */
async function unkeptCommits(
  repository: RepositoryContext, ref: string, commit: string, held: readonly string[],
): Promise<UnkeptCommit[]> {
  const others = await otherRefs(repository, ref);
  const listed = await output(repository, ["log", "--no-show-signature", "--format=%H%x00%s", "--stdin", "--"],
    "Could not list the commits that only this branch holds.",
    [commit, ...[...held, ...others].map(revision => `^${revision}`)].join("\n") + "\n");
  return listed.split("\n").filter(Boolean).map(line => {
    const [oid = "", subject = ""] = line.split("\0");
    return { commit: oid, subject };
  });
}

/** One other local branch or tag that holds `commit`, for the message. */
async function holder(repository: RepositoryContext, ref: string, commit: string): Promise<string | null> {
  const others = new Set(await otherRefs(repository, ref));
  const containing = await output(repository, ["for-each-ref", "--format=%(refname)", "--contains", commit, "refs/heads", "refs/tags"],
    "Could not read local branches and tags.");
  const found = containing.split("\n").find(name => others.has(name));
  return found === undefined ? null : found.replace(/^refs\/(?:heads|tags)\//u, "");
}

/**
 * Where the commit stands against the base. A commit base (or tag) preserves only what
 * another direct local branch or a tag still holds: `done` also counts symbolic and
 * remote-tracking refs, which may alias or lag this very branch.
 */
async function baseAncestry(
  repository: RepositoryContext, commit: string, base: ValidatedBase | null, ref: string,
): Promise<AncestryState> {
  if (base !== null && base.ref === base.commit && await holder(repository, ref, base.commit) === null) {
    return { kind: "unknown", reason: "No other local branch or tag contains the commit base, so it does not preserve this work." };
  }
  return ancestry(repository.primaryWorktreeRoot, commit, base, ref);
}

/** Why none of the proofs held, for the person deciding. */
function unkeptReason(
  base: AncestryState, baseName: string | null, upstream: PublicationState, hasUpstream: boolean,
): string {
  const work = base.kind === "not-contained" ? `Its work is not in ${baseName}.`
    : base.kind === "unknown" ? base.reason : "";
  const remote = !hasUpstream ? "It has no remote upstream branch."
    : upstream.kind === "upstream-deleted" ? "Its upstream branch no longer exists."
    : upstream.kind === "unpublished" ? "It is ahead of its upstream."
      : upstream.kind === "unknown" ? upstream.reason : "";
  return [work, remote].filter(Boolean).join(" ");
}

/**
 * Decide whether a local branch with no worktree may be deleted, by `done`'s proofs. Throws
 * for a branch that may never be deleted this way. Changes nothing but a selected remote
 * base's tracking ref, which it refreshes.
 */
export async function inspectBranchDeletion(
  selected: RepositoryContext, name: string, config: RepositoryConfig, explicitBase?: string,
): Promise<BranchDeletion> {
  const repository = await discoverRepository(selected.primaryWorktreeRoot);
  const { ref, commit, hasUpstream } = await localBranch(repository, name);
  await refuseInUse(repository, name);
  const base = await selectBase(repository, config, explicitBase);
  await refuseDefault(repository, config, name, ref, base);
  const subject = await output(repository, ["log", "-1", "--no-show-signature", "--format=%s", commit, "--"],
    "Could not read the branch's last commit.");
  const found = { branch: name, ref, commit, subject, base, reason: null, unkept: [], upstreamIdentity: null };
  const baseName = base === null ? null : baseRefDisplay(base.ref, repository.remotes);

  const contained = await baseAncestry(repository, commit, base, ref);
  if (contained.kind === "contained" || contained.kind === "not-contained" &&
      await hasIntegratedContent(repository.primaryWorktreeRoot, contained.base, commit)) {
    return { ...found, preservation: "integrated", keptIn: baseName };
  }
  const { state, upstreamCommit, upstreamIdentity = null } = await readCleanupPublication(repository, ref, commit, true);
  if (state.kind === "published") {
    return { ...found, preservation: "published", keptIn: baseRefDisplay(state.upstreamRef, repository.remotes), upstreamIdentity };
  }

  // A commit base that no ref keeps preserves nothing, so it holds no commit here either.
  const held = [contained.kind === "not-contained" ? contained.base.commit : null, upstreamCommit]
    .filter(value => value !== null);
  const unkept = await unkeptCommits(repository, ref, commit, held);
  if (unkept.length === 0) {
    return { ...found, preservation: "contained", keptIn: await holder(repository, ref, commit), upstreamIdentity };
  }
  return { ...found, preservation: "none", keptIn: null, reason: unkeptReason(contained, baseName, state, hasUpstream), unkept, upstreamIdentity };
}

/** Everything a decision to delete rested on. Equal strings mean the same branch, proof and listed commits. */
export function deletionEvidence(deletion: BranchDeletion): string {
  const { ref, commit, base, preservation, unkept, upstreamIdentity } = deletion;
  return JSON.stringify([ref, commit, base?.ref ?? null, base?.commit ?? null, preservation,
    unkept.map(entry => entry.commit), upstreamIdentity]);
}

/** The command that recreates the branch. Git keeps a commit nothing else holds only until it prunes it. */
export function restoreCommand(deletion: Pick<BranchDeletion, "branch" | "commit">): string {
  // cmd takes single quotes as part of the name, so Windows gets double quotes, which PowerShell reads
  // the same way, unless the name holds a character that one of the two would expand or end the text at.
  const quoted = process.platform === "win32" && !/["$`%\u201c-\u201e]/u.test(deletion.branch)
    ? `"${deletion.branch}"` : shellQuoteForDisplay(deletion.branch);
  return `git branch -- ${quoted} ${deletion.commit}`;
}

/** The delete failed after the ref was already gone; the message says how to restore it. */
export class BranchGoneError extends FormattedError {}

/**
 * Delete an inspected branch. Inspects it again just before the delete, so a moved branch or a
 * changed proof keeps it; the delete itself only succeeds while the ref still holds that commit.
 * The caller supplies the person's confirmation for a `none` inspection.
 */
export async function deleteInspectedBranch(
  repository: RepositoryContext, approved: BranchDeletion, config: RepositoryConfig, explicitBase?: string,
): Promise<void> {
  const name = safeDisplay(approved.branch);
  try {
    await removeBranchRef(repository, approved.ref, approved.commit, async () => {
      const current = await inspectBranchDeletion(repository, approved.branch, config, explicitBase);
      if (deletionEvidence(current) !== deletionEvidence(approved)) {
        throw new Error(`Local branch ${name}, or where its commits are kept, changed after inspection. The branch is retained; retry.`);
      }
      // The inspection waits on the network, and a rebase or bisect may have started meanwhile.
      await refuseInUse(repository, approved.branch);
    });
  } catch (error) {
    if ((await git(repository, ["show-ref", "--verify", "--quiet", approved.ref])).exitCode !== 1) throw error;
    const detail = error instanceof Error ? error.message : "Deletion could not be verified.";
    throw new BranchGoneError(`${detail}\nBranch ${name} is gone (was ${approved.commit}).`
      + ` Restore it, before Git prunes the commit, with: ${restoreCommand(approved)}`);
  }
}
