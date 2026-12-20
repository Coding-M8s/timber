import { execa } from "execa";
import { gitCommand } from "../platform/git-command";

const fullHash = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;
const shortHash = /^[0-9a-f]{7,63}$/iu;

/** A full SHA-1 or SHA-256 object name; the only commit form a base accepts. */
export function isFullCommitHash(input: string): boolean {
  return fullHash.test(input);
}

/**
 * Hex-only input of 7 or more characters that is not a full hash. Unless a branch has exactly
 * that name, it is refused rather than resolved as a commit.
 */
export function isAbbreviatedCommitHash(input: string): boolean {
  return shortHash.test(input) && !fullHash.test(input);
}

function abbreviatedHashError(flag: string): Error {
  return new Error(`Abbreviated commit hashes are not accepted as a base; give the full commit hash with ${flag}.`);
}

/**
 * Verify offline that `input` is a full hash naming an existing commit object in this repository,
 * and return it in lowercase. Tags and other objects are refused, never peeled.
 */
export async function verifyCommitBase(cwd: string, input: string, flag: string): Promise<string> {
  if (!isFullCommitHash(input)) throw abbreviatedHashError(flag);
  const hash = input.toLowerCase();
  let commit: string | null = null;
  try {
    const result = await execa(gitCommand(), ["rev-parse", "--verify", "--quiet", `${hash}^{commit}`], {
      cwd, reject: false, stdin: "ignore", env: { GIT_OPTIONAL_LOCKS: "0" },
    });
    if (result.exitCode === 0) commit = result.stdout.trim();
  } catch {
    throw new Error("Could not run Git to verify the commit base.");
  }
  if (commit !== hash) {
    throw new Error(`Commit ${hash} is not a commit in this repository; give the full hash of an existing commit with ${flag}.`);
  }
  return hash;
}

/** True when an existing local or remote-tracking branch is named exactly `input`. */
async function namesBranch(cwd: string, input: string): Promise<boolean> {
  try {
    const result = await execa(gitCommand(), ["for-each-ref", "--count=1", "--format=%(refname)", `refs/heads/${input}`, `refs/remotes/*/${input}`], {
      cwd, reject: false, stdin: "ignore", env: { GIT_OPTIONAL_LOCKS: "0" },
    });
    return result.exitCode === 0 && result.stdout.trim() !== "";
  } catch {
    return false;
  }
}

/** Refuse a short hex input as an abbreviated hash unless a branch already has exactly that name. */
export async function refuseAbbreviatedHash(cwd: string, input: string, flag: string): Promise<void> {
  if (isAbbreviatedCommitHash(input) && !await namesBranch(cwd, input)) throw abbreviatedHashError(flag);
}

async function revParse(cwd: string, arg: string): Promise<string | null> {
  try {
    const result = await execa(gitCommand(), ["rev-parse", "--verify", "--quiet", arg], {
      cwd, reject: false, stdin: "ignore", env: { GIT_OPTIONAL_LOCKS: "0" },
    });
    return result.exitCode === 0 ? result.stdout.trim() : null;
  } catch {
    throw new Error("Could not run Git to read the tag base.");
  }
}

/** Local and remote-tracking branch refs, read offline. */
async function branchRefs(cwd: string): Promise<ReadonlySet<string>> {
  try {
    const result = await execa(gitCommand(), ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"], {
      cwd, reject: false, stdin: "ignore", env: { GIT_OPTIONAL_LOCKS: "0" },
    });
    if (result.exitCode !== 0) throw new Error("for-each-ref failed");
    return new Set(result.stdout.split("\n").filter(Boolean));
  } catch {
    throw new Error("Could not read branches to check the tag base.");
  }
}

/** The tag name `input` may give, or null when it can never be a tag: another full ref or a remote-qualified name. */
function tagCandidate(input: string, remotes: readonly { name: string }[]): { name: string; explicit: boolean } | null {
  if (input.startsWith("refs/tags/")) return { name: input.slice("refs/tags/".length), explicit: true };
  if (input.startsWith("refs/") || remotes.some(remote => input.startsWith(`${remote.name}/`))) return null;
  return { name: input, explicit: false };
}

/** True when `ref` is a valid ref name that exists exactly, without Git's ref search rules. */
async function tagExists(cwd: string, ref: string): Promise<boolean> {
  try {
    const options = { cwd, reject: false, stdin: "ignore", env: { GIT_OPTIONAL_LOCKS: "0" } } as const;
    if ((await execa(gitCommand(), ["check-ref-format", ref], options)).exitCode !== 0) return false;
    return (await execa(gitCommand(), ["show-ref", "--verify", "--quiet", ref], options)).exitCode === 0;
  } catch {
    throw new Error("Could not run Git to check the tag base.");
  }
}

async function namesBranchOnRemotes(cwd: string, name: string, remotes: readonly { name: string }[]): Promise<boolean> {
  const branches = await branchRefs(cwd);
  return branches.has(`refs/heads/${name}`) || remotes.some(remote => branches.has(`refs/remotes/${remote.name}/${name}`));
}

/**
 * The commit an explicit tag base names, or null when `input` is not a tag base. `refs/tags/<name>`
 * is always a tag and must exist. A plain name is a tag only when a local tag has that name and no
 * local or remote-tracking branch does; a remote-qualified name or another full ref is never a tag.
 * Tags are read offline and never fetched. A tag that names no commit is refused.
 */
export async function resolveTagBase(
  cwd: string, input: string, remotes: readonly { name: string }[], flag: string,
): Promise<string | null> {
  const candidate = tagCandidate(input, remotes);
  if (candidate === null) return null;
  const { name, explicit } = candidate;
  const ref = `refs/tags/${name}`;
  if (!name) throw new Error(`Give a tag name after refs/tags/ with ${flag}.`);
  if (!await tagExists(cwd, ref)) {
    if (explicit) throw new Error(`Tag ${name} does not exist in this repository; Timber does not fetch tags. Give an existing tag with ${flag}.`);
    return null;
  }
  if (!explicit && await namesBranchOnRemotes(cwd, name, remotes)) return null;
  // The exact ref exists, and Git tries a full ref name before its search rules, so this peels that tag.
  const commit = await revParse(cwd, `${ref}^{commit}`);
  if (commit === null || !fullHash.test(commit)) {
    throw new Error(`Tag ${name} does not point to a commit; give a tag of a commit with ${flag}.`);
  }
  return commit;
}
