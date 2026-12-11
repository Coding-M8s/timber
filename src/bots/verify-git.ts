import { execa } from "execa";
import type { PullRequestFile } from "../github/pulls";
import { gitCommand } from "../platform/git-command";

/** A failure whose message is the diagnostic as it stands. */
export class VerifyFailure extends Error {}

/** Git with no prompts, no optional locks, and its own time limit. */
export function git(cwd: string, args: readonly string[], timeout = 30_000) {
  return execa(gitCommand(), [...args], {
    cwd, reject: false, stdin: "ignore", timeout, maxBuffer: 64 * 1024 * 1024, stripFinalNewline: true,
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "false", SSH_ASKPASS: "false", GCM_INTERACTIVE: "Never" },
  });
}

/** Fetch into the object store only: no ref, tracking ref or FETCH_HEAD changes, and no maintenance starts. */
export function fetchObjects(cwd: string, remote: string, sources: readonly string[]) {
  return git(cwd, ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "fetch", "--no-tags", "--no-prune",
    "--no-prune-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=", "--", remote, ...sources], 120_000);
}

/** The two commits a merge check compares, by full object ID, and how many commits the pull request had. */
export interface MergedCommits { merge: string; head: string; commits: number }

export type PullRequestNamed = { number: number; url: string; mergeCommit: string | null };

/** What a host says about the worktree's pull request. */
export type PullRequestLookup =
  | { kind: "none" }
  | { kind: "open"; number: number; url: string }
  | {
    kind: "merged";
    pullRequest: PullRequestNamed;
    files: PullRequestFile[];
    /** Brings both commits into the object store and names them in full. */
    bring(cwd: string): Promise<MergedCommits>;
  };
