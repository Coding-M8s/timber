import { execa } from "execa";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeDiagnostic } from "../display";
import { noPromptEnvironment, signInNeeded } from "../git/no-prompt";
import { isValidRefName } from "../git/ref-format";
import { gitCommand } from "../platform/git-command";

/** Fixed tool identity, so writing a review never depends on, or impersonates, the user's Git identity. */
const identity = {
  GIT_AUTHOR_NAME: "Timber", GIT_AUTHOR_EMAIL: "timber@localhost.invalid",
  GIT_COMMITTER_NAME: "Timber", GIT_COMMITTER_EMAIL: "timber@localhost.invalid",
};
const localTimeoutMs = 15_000;
const networkTimeoutMs = 30_000;
/** Fetch and push carry every round's shots, so they get longer than a plain remote read. */
const transferTimeoutMs = 120_000;

export class ReviewNetworkFailure extends Error {
  /** True when the remote wanted a sign-in Timber will not give, rather than being unreachable. */
  constructor(message: string, readonly signIn = false) { super(message); }
}

/** The remote answered and refused the change, such as a declining hook; trying again later will not help. */
export class ReviewPushRefused extends ReviewNetworkFailure {}

/** The ref a branch's review lives on, shared through the remote. */
export function reviewRef(branch: string): string {
  const ref = `refs/timber/reviews/${branch}`;
  if (!isValidRefName(ref) || !isValidRefName(`refs/heads/${branch}`)) throw new Error("The branch name cannot name a review ref.");
  return ref;
}

/** Where the remote's copy is kept after a fetch; it shows what was last pushed or fetched. */
export function fetchedRef(remote: string, branch: string): string {
  const ref = `refs/timber/review-remotes/${remote}/${branch}`;
  if (!isValidRefName(ref)) throw new Error("The remote name cannot name a review ref.");
  return ref;
}

interface Run { exitCode: number; stdout: string; stderr: string }

/** Porcelain push flags: created, fast-forwarded, up to date. */
const accepted = /^[* =]\t/u;
/** The ref moved on the remote since it was fetched; anything else the remote refuses is a failure. */
const moved = /fetch first|non-fast-forward|stale info/u;

function timedOut(command: string, limit: number | null): Error {
  return limit !== null ? new ReviewNetworkFailure(`Git did not finish talking to the remote in ${limit / 1000} seconds; check the network and try again.`)
    : new Error(`Git ${command} did not finish in time.`);
}

/** One Git command that never prompts and never reads the user's terminal. */
export class ReviewGit {
  constructor(readonly cwd: string) {}

  async run(args: readonly string[], options: { input?: string | Uint8Array; env?: Record<string, string>; network?: number } = {}): Promise<Run> {
    const result = await execa(gitCommand(), [...args], {
      cwd: this.cwd, reject: false, stripFinalNewline: false, timeout: options.network ?? localTimeoutMs,
      ...(options.input === undefined ? { stdin: "ignore" as const } : { input: options.input }),
      env: { GIT_OPTIONAL_LOCKS: "0", ...noPromptEnvironment, ...options.env },
    }).catch(() => { throw new Error("Could not start Git; check the Git installation."); });
    if (result.timedOut) throw timedOut(args[0]!, options.network ?? null);
    return { exitCode: result.exitCode ?? 1, stdout: String(result.stdout), stderr: String(result.stderr) };
  }

  private async ok(args: readonly string[], options: Parameters<ReviewGit["run"]>[1] = {}): Promise<string> {
    const result = await this.run(args, options);
    if (result.exitCode !== 0) throw new Error(`Git ${args[0]} failed: ${safeDiagnostic(result.stderr.split("\n")[0] || "no detail")}`);
    return result.stdout;
  }

  async resolve(ref: string): Promise<string | null> {
    const result = await this.run(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
    return result.exitCode === 0 ? result.stdout.trim() : null;
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    const result = await this.run(["merge-base", "--is-ancestor", ancestor, descendant]);
    if (result.exitCode > 1) throw new Error("Git could not compare review commits.");
    return result.exitCode === 0;
  }

  /** Every blob of a commit's tree by path. Other entry kinds are ignored. */
  async tree(commit: string): Promise<Map<string, { id: string; size: number }>> {
    const out = await this.ok(["ls-tree", "-r", "-l", "-z", "--full-tree", commit]);
    const entries = new Map<string, { id: string; size: number }>();
    for (const line of out.split("\0")) {
      const match = /^100644 blob ([0-9a-f]+) +(\d+)\t(.+)$/su.exec(line);
      if (match) entries.set(match[3]!, { id: match[1]!, size: Number(match[2]) });
    }
    return entries;
  }

  async blob(id: string): Promise<Uint8Array> {
    const result = await execa(gitCommand(), ["cat-file", "blob", id], {
      cwd: this.cwd, reject: false, stdin: "ignore", encoding: "buffer", timeout: localTimeoutMs, env: { GIT_OPTIONAL_LOCKS: "0" },
    }).catch(() => { throw new Error("Could not start Git; check the Git installation."); });
    if (result.timedOut) throw timedOut("cat-file", null);
    if (result.exitCode !== 0) throw new Error("Git could not read a review file.");
    return result.stdout;
  }

  /** Store bytes exactly; --no-filters keeps line endings and attributes from changing them. */
  async hash(bytes: string | Uint8Array): Promise<string> {
    return (await this.ok(["hash-object", "-w", "--no-filters", "--stdin"], { input: bytes })).trim();
  }

  /** A commit whose tree holds exactly `files`, built in a private index so no worktree or index changes. */
  async commit(files: ReadonlyMap<string, string>, parents: readonly string[], message: string, date?: string): Promise<string> {
    const scratch = await mkdtemp(join(tmpdir(), "timber-review-"));
    try {
      const env = { GIT_INDEX_FILE: join(scratch, "index") };
      const info = [...files].map(([path, id]) => `100644 blob ${id}\t${path}\0`).join("");
      await this.ok(["update-index", "-z", "--add", "--index-info"], { input: info, env });
      const tree = (await this.ok(["write-tree"], { env })).trim();
      return (await this.ok(["commit-tree", tree, ...parents.flatMap(parent => ["-p", parent]), "-m", message],
        { env: date === undefined ? identity : { ...identity, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })).trim();
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }

  /** A commit's committer time, as Git takes it in GIT_COMMITTER_DATE. */
  async time(commit: string): Promise<string> {
    return `@${(await this.ok(["show", "-s", "--format=%ct", commit])).trim()} +0000`;
  }

  /** Move a ref only if it still holds `expected` (null: only if it does not exist). */
  async swap(ref: string, next: string, expected: string | null): Promise<boolean> {
    const result = await this.run(["update-ref", "-m", "timber review", ref, next, expected ?? ""]);
    return result.exitCode === 0;
  }

  async drop(ref: string): Promise<void> {
    await this.run(["update-ref", "-d", ref]);
  }

  /** Delete a ref only if it still holds `expected`; false when Git refused. */
  async dropIf(ref: string, expected: string): Promise<boolean> {
    return (await this.run(["update-ref", "--no-deref", "-d", ref, expected])).exitCode === 0;
  }

  /**
   * The remote's review commit, copied to `into`; null when the remote has no review for the
   * branch. `into` is left as it was then: a fetched copy with no remote ref means the review
   * was deleted on the remote, which only the caller can settle.
   */
  async fetch(remote: string, ref: string, into: string): Promise<string | null> {
    const id = (await this.listRemote(remote, ref)).get(ref) ?? null;
    if (id === null) return null;
    const fetched = await this.run(["fetch", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--quiet",
      "--", remote, `+${ref}:${into}`], { network: transferTimeoutMs });
    if (fetched.exitCode !== 0) throw this.networkFailure(remote, fetched.stderr, "fetch from");
    return this.resolve(into);
  }

  /**
   * Fast-forward the remote's review ref to `commit`. Never forced, so a ref that
   * moved meanwhile is rejected and reported as `moved`. Hooks do not run.
   */
  async push(remote: string, commit: string, ref: string): Promise<"pushed" | "moved"> {
    const pushed = await this.run(["push", "--porcelain", "--no-verify", "--no-follow-tags", "--recurse-submodules=no",
      "--no-signed", "--", remote, `${commit}:${ref}`], { network: transferTimeoutMs });
    const line = pushed.stdout.split("\n").find(entry => entry.includes(`:${ref}\t`)) ?? "";
    if (line.startsWith("!") && moved.test(line)) return "moved";
    if (line.startsWith("!")) {
      throw new ReviewPushRefused(`The remote ${JSON.stringify(remote)} refused the review push: ${safeDiagnostic(line.split("\t").at(-1) || "no detail")}`);
    }
    if (pushed.exitCode !== 0 || !accepted.test(line)) throw this.networkFailure(remote, pushed.stderr, "push to");
    return "pushed";
  }

  /**
   * Delete the remote's review ref; "absent" when the remote has none. Git reports a
   * deleted missing ref as deleted, so the ref is listed first. Hooks do not run.
   */
  async deleteRemote(remote: string, ref: string): Promise<"deleted" | "absent"> {
    if (!(await this.listRemote(remote, ref)).has(ref)) return "absent";
    const pushed = await this.run(["push", "--porcelain", "--no-verify", "--recurse-submodules=no", "--no-signed", "--", remote, `:${ref}`],
      { network: transferTimeoutMs });
    const line = pushed.stdout.split("\n").find(entry => entry.includes(`:${ref}\t`)) ?? "";
    if (line.startsWith("!")) {
      throw new ReviewPushRefused(`The remote ${JSON.stringify(remote)} refused to delete the review: ${safeDiagnostic(line.split("\t").at(-1) || "no detail")}`);
    }
    if (pushed.exitCode !== 0 || !line.startsWith("-\t")) throw this.networkFailure(remote, pushed.stderr, "push to");
    return "deleted";
  }

  /**
   * The remote's refs matching `pattern` (an exact ref, or a prefix ending in `/*`), by name.
   * Git also lists refs below an exact pattern, so callers look a name up rather than take every entry.
   */
  async listRemote(remote: string, pattern: string): Promise<Map<string, string>> {
    const listed = await this.run(["ls-remote", "--refs", "--", remote, pattern], { network: networkTimeoutMs });
    if (listed.exitCode !== 0) throw this.networkFailure(remote, listed.stderr, "read");
    return new Map(listed.stdout.split("\n").flatMap(line => {
      const [id, name] = line.split("\t");
      return id && name ? [[name, id] as const] : [];
    }));
  }

  /** Copy every remote review ref into `namespace` (ending in `/`), replacing what is there. No tags, no FETCH_HEAD. */
  async fetchAll(remote: string, namespace: string): Promise<void> {
    const fetched = await this.run(["fetch", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--quiet",
      "--", remote, `+refs/timber/reviews/*:${namespace}*`], { network: transferTimeoutMs });
    if (fetched.exitCode !== 0) throw this.networkFailure(remote, fetched.stderr, "fetch from");
  }

  private networkFailure(remote: string, stderr: string, verb: string): ReviewNetworkFailure {
    if (signInNeeded.test(stderr)) {
      return new ReviewNetworkFailure(`The remote ${JSON.stringify(remote)} needs a sign-in, and Timber never prompts. Sign in with a Git credential helper, an SSH agent or gh auth login, then try again.`, true);
    }
    return new ReviewNetworkFailure(`Could not ${verb} the remote ${JSON.stringify(remote)}: ${safeDiagnostic(stderr.trim().split("\n").at(-1) || "no detail")}`);
  }
}
