import { knownSecrets, safeAppDiagnostic } from "../app-config/input";
import { selectWorktree } from "../app-issue/read";
import { baseRemote, NoRemote } from "../app-reviewers/read";
import type { BaseAssociationRead } from "../git/base-metadata";
import type { BitbucketRuntime } from "../bitbucket/client";
import type { GithubRuntime } from "../github/client";
import { listPullRequestFiles, listPullRequestsForHead, readPullRequestDetail } from "../github/pulls";
import type { PullRequestDetail, PullRequestFile } from "../github/pulls";
import { pullRequestRepositoryOfRemote, type GithubRepository, type PullRequestRepository, type RemoteReader } from "../github/repository";
import type { Branch, RepositoryConfig, RepositoryContext, Worktree, WorktreeInventory } from "../types";
import { botNameError } from "./file";
import { loadBots } from "./load";
import { lookupBitbucket } from "./verify-bitbucket";
import { fetchObjects, git, VerifyFailure, type MergedCommits, type PullRequestLookup, type PullRequestNamed } from "./verify-git";

export interface BotVerifyRecord {
  schemaVersion: 1;
  outcome: "verified" | "mismatch" | "not-merged" | "failed";
  pullRequest: { number: number; url: string; mergeCommit: string | null } | null;
  mismatched: { path: string; expected: "content" | "deleted" }[];
  diagnostic: string | null;
}

/**
 * Local reads and the fetch are real Git; GitHub, Bitbucket and the remote URL read are the seams.
 * `timeoutMs` bounds the sign-in and every request to the host together.
 */
export interface BotVerifyServices {
  discoverRepository(cwd: string): Promise<RepositoryContext>;
  loadConfig(repository: RepositoryContext): Promise<RepositoryConfig>;
  listWorktreeInventory(repository: RepositoryContext): Promise<readonly WorktreeInventory[]>;
  listBranches(repository: RepositoryContext): Promise<readonly Branch[]>;
  readBase(repository: RepositoryContext, worktree: Worktree): Promise<BaseAssociationRead>;
  readRemote?: RemoteReader;
  env: NodeJS.ProcessEnv;
  github: Omit<GithubRuntime, "timeoutMs">;
  bitbucket: Omit<BitbucketRuntime, "timeoutMs">;
  timeoutMs: number;
}

export const defaultBotVerifyTimeoutMs = 30_000;

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** Where GitHub holds the worktree's branch: its upstream on github.com, otherwise the same name in the base repository. */
async function headOf(repository: RepositoryContext, base: GithubRepository, branches: readonly Branch[], branch: string,
  read: RemoteReader | undefined): Promise<{ repository: GithubRepository; branch: string }> {
  const local = branches.find(value => value.kind === "local" && value.name === branch);
  const upstream = local?.kind === "local" ? local.upstream : null;
  if (upstream !== null) {
    const held = await pullRequestRepositoryOfRemote(repository, upstream.remote, "upstream", false, read).catch(() => null);
    if (held?.host === "github") return { repository: { owner: held.owner, name: held.name }, branch: upstream.name };
  }
  return { repository: base, branch };
}

/**
 * Bring in the merge commit, with the base history behind it, and the pull request's
 * head without changing any ref: no destination, no tracking refs, and no FETCH_HEAD,
 * so a concurrent `timber rebase` in any worktree reads what it fetched itself. The
 * merge commit is fetched by its object ID, so a base branch deleted since still works.
 */
async function fetchCommits(cwd: string, remote: string, detail: PullRequestDetail): Promise<MergedCommits> {
  const commits = { merge: detail.mergeCommit!, head: detail.headSha, commits: detail.commits };
  const present = async () => {
    for (const commit of [detail.mergeCommit!, detail.headSha]) {
      if ((await git(cwd, ["cat-file", "-e", `${commit}^{commit}`])).exitCode !== 0) return false;
    }
    return true;
  };
  // Objects never change, so commits already here need no network.
  if (await present()) return commits;
  const fetched = await fetchObjects(cwd, remote, [detail.mergeCommit!, `refs/pull/${detail.number}/head`]);
  if (fetched.exitCode !== 0) {
    throw new VerifyFailure("Fetching the pull request's merge commit and head failed; the remote may no longer hold the merge commit, or check the remote, authentication and network access, then retry.");
  }
  if (!await present()) {
    throw new VerifyFailure("The fetched history does not hold the pull request's merge commit or head.");
  }
  return commits;
}

/** Paths whose tree entry (mode and object) differs between two trees, with the Git status letter. */
async function differences(cwd: string, expected: string, actual: string): Promise<Map<string, string>> {
  const result = await git(cwd, ["diff-tree", "-r", "-z", "--no-renames", "--no-ext-diff", expected, actual]);
  if (result.exitCode !== 0) throw new VerifyFailure("Git could not compare the pull request's head with its merge commit.");
  const fields = result.stdout.split("\0");
  const found = new Map<string, string>();
  // Each entry is ":<modes> <objects> <status>" then the path.
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const status = /^:\d+ \d+ [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/u.exec(fields[index]!)?.[1];
    if (status === undefined) throw new VerifyFailure("Git could not compare the pull request's head with its merge commit.");
    found.set(fields[index + 1]!, status);
  }
  return found;
}

function mismatches(files: readonly PullRequestFile[], found: Map<string, string>): BotVerifyRecord["mismatched"] {
  const paths = new Set(files.flatMap(file => file.previousPath === null ? [file.path] : [file.path, file.previousPath]));
  return [...paths].filter(path => found.has(path)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    // Added on the merge side means the pull request's head has no such path.
    .map(path => ({ path, expected: found.get(path) === "A" ? "deleted" as const : "content" as const }));
}

/**
 * Whether merging the head cleanly into the base as it was just before gives exactly
 * the merge commit's tree. The base before is the merge commit's first parent, or, for
 * a rebase merge of several commits, the commit that many steps back. The whole tree
 * must match, not only the changed paths: a rename on the base moves the pull
 * request's edit to a path the host never lists.
 */
async function provenByMerge(cwd: string, pulled: MergedCommits): Promise<boolean> {
  // A custom merge driver could return any content; an unreadable config is not absence of drivers.
  const drivers = await git(cwd, ["config", "--get-regexp", "^merge\\.(.*\\.driver|default)$"]);
  if (drivers.exitCode !== 1) return false;
  const { merge } = pulled;
  const tree = await git(cwd, ["rev-parse", "--verify", "--quiet", `${merge}^{tree}`]);
  if (tree.exitCode !== 0 || !objectId.test(tree.stdout)) return false;
  const candidates = [...new Set([`${merge}^1`, ...(pulled.commits > 1 ? [`${merge}~${pulled.commits}`] : [])])];
  for (const candidate of candidates) {
    const parent = await git(cwd, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]);
    if (parent.exitCode !== 0 || !objectId.test(parent.stdout)) continue;
    const merged = await git(cwd, ["-c", "merge.renormalize=false", "-c", "merge.renames=true", "-c", "merge.renameLimit=0",
      "merge-tree", "--write-tree", "--no-messages", parent.stdout, pulled.head]);
    if (merged.exitCode === 0 && merged.stdout === tree.stdout) return true;
  }
  return false;
}

interface GithubVerifyInput {
  repository: RepositoryContext;
  base: GithubRepository;
  remote: string;
  branch: string;
  services: BotVerifyServices;
  secrets: string[];
  note(pullRequest: PullRequestNamed): void;
}

/** The worktree's pull request on GitHub, read within one deadline. */
async function lookupGithub(input: GithubVerifyInput): Promise<PullRequestLookup> {
  const { repository, base, services } = input;
  // The login is read once, for every request, and hidden in every diagnostic.
  let token: Promise<string> | undefined;
  const controller = new AbortController();
  const runtime: GithubRuntime = {
    token: () => token ??= services.github.token(controller.signal).then(value => { if (value) input.secrets.push(value); return value; }, () => {
      throw new VerifyFailure("No usable GitHub login. Sign in with gh auth login, or set GH_TOKEN or GITHUB_TOKEN to a valid token.");
    }),
    fetch: (url, init) => services.github.fetch(url, init),
    timeoutMs: services.timeoutMs,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The race keeps the time limit even if a request ignores its abort signal.
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new VerifyFailure("GitHub did not answer in time; check connectivity and try again.")); },
      services.timeoutMs);
  });
  deadline.catch(() => {});
  const lookup = async (): Promise<PullRequestLookup> => {
    const head = await headOf(repository, base, await services.listBranches(repository), input.branch, services.readRemote);
    const listed = await listPullRequestsForHead(base, head.repository, head.branch, runtime);
    // As the app's pull request card: an open one, otherwise the newest.
    const chosen = listed.find(value => value.open) ?? listed[0];
    if (chosen === undefined) return { kind: "none" };
    const url = `https://github.com/${base.owner}/${base.name}/pull/${chosen.number}`;
    if (chosen.open) return { kind: "open", number: chosen.number, url };
    const read = await readPullRequestDetail(base, chosen.number, runtime);
    const pullRequest = { number: read.number, url: read.url, mergeCommit: read.mergeCommit };
    input.note(pullRequest);
    if (!read.merged) return { kind: "open", number: read.number, url: read.url };
    const files = await listPullRequestFiles(base, read.number, read.changedFiles, runtime);
    return { kind: "merged", pullRequest, files, bring: cwd => fetchCommits(cwd, input.remote, read) };
  };
  try {
    return await Promise.race([lookup(), deadline]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** The worktree's pull request, from the base repository's host. */
async function lookupOn(base: PullRequestRepository, input: GithubVerifyInput): Promise<PullRequestLookup> {
  if (base.host === "github") return lookupGithub(input);
  const { services } = input;
  return lookupBitbucket({ ...input, branches: await services.listBranches(input.repository), readRemote: services.readRemote,
    bitbucket: services.bitbucket, timeoutMs: services.timeoutMs });
}

/** The pull request's host and repository, from the worktree's saved base remote. */
async function baseOf(repository: RepositoryContext, config: RepositoryConfig, saved: BaseAssociationRead,
  read: RemoteReader | undefined): Promise<{ remote: string; base: PullRequestRepository }> {
  const remote = baseRemote(repository, config, saved);
  try {
    return { remote, base: await pullRequestRepositoryOfRemote(repository, remote, "base", false, read) };
  } catch {
    throw new VerifyFailure("The worktree's remote is not a github.com or bitbucket.org repository. Check its saved base, the remote setting or the origin fetch URL.");
  }
}

/**
 * Whether the merged pull request of one worktree, named by absolute path or exact
 * branch, holds every file it changed. Fetches the merge commit and the pull
 * request's head into the object store and changes no ref and no file.
 */
export async function verifyBotPullRequest(cwd: string, name: string, input: string,
  services: BotVerifyServices): Promise<BotVerifyRecord> {
  const record: BotVerifyRecord = { schemaVersion: 1, outcome: "failed", pullRequest: null, mismatched: [], diagnostic: null };
  const secrets = knownSecrets(services.env);
  const failed = (error: unknown, fallback: string): BotVerifyRecord => ({ ...record, outcome: "failed", mismatched: [],
    diagnostic: safeAppDiagnostic(error, [...secrets].sort((a, b) => b.length - a.length), fallback) });
  const nameError = botNameError(name);
  if (nameError) return failed(new VerifyFailure(nameError), "");
  let repository: RepositoryContext;
  let config: RepositoryConfig;
  let tree: WorktreeInventory | undefined;
  try {
    repository = await services.discoverRepository(cwd);
    const bot = (await loadBots(repository)).find(value => value.name === name);
    if (bot === undefined) return failed(new VerifyFailure(`No bot file .timber/bots/${name}.md.`), "");
    if (bot.error !== null) return failed(new VerifyFailure(`The bot file is invalid: ${bot.error}`), "");
    if (bot.settings.slack?.mode === "answer") return failed(new VerifyFailure(`${name} is an answer bot; it makes no pull request.`), "");
    if (bot.settings.slack?.mode === "watch") return failed(new VerifyFailure(`${name} is a watch bot; it makes no pull request.`), "");
    config = await services.loadConfig(repository);
    tree = await selectWorktree(await services.listWorktreeInventory(repository), input);
  } catch (error) {
    return failed(error, "Cannot read this repository's bots or worktrees.");
  }
  if (!tree) return failed(new VerifyFailure("No registered worktree matches that path or branch. Pass an absolute worktree path or an exact branch name from timber ls --json."), "");
  if (tree.branch === null) return failed(new VerifyFailure("The worktree has no branch checked out, so it has no pull request."), "");
  const branch = tree.branch;
  const saved = await services.readBase(repository, { ...tree, pathExists: true, status: { kind: "unknown", reason: "not inspected" } });
  let remote: string;
  let base: PullRequestRepository;
  try {
    ({ remote, base } = await baseOf(repository, config, saved, services.readRemote));
  } catch (error) {
    return failed(error instanceof NoRemote || error instanceof VerifyFailure ? error : new Error("Cannot read the worktree's base remote."), "");
  }

  let answer: PullRequestLookup;
  // The pull request once read, so a later failure still names it.
  let known: PullRequestNamed | null = null;
  const note = (pullRequest: PullRequestNamed) => { known = pullRequest; };
  try {
    // Entries change only here, so a request still settling after the deadline cannot alter the record.
    answer = await lookupOn(base, { repository, base: { owner: base.owner, name: base.name }, remote, branch, services, secrets, note });
  } catch (error) {
    record.pullRequest = known;
    return failed(error, `The pull request could not be read from ${base.host === "github" ? "GitHub" : "Bitbucket"}; try again later.`);
  }
  if (answer.kind === "none") return { ...record, outcome: "not-merged" };
  if (answer.kind === "open") {
    return { ...record, outcome: "not-merged", pullRequest: { number: answer.number, url: answer.url, mergeCommit: null } };
  }
  record.pullRequest = answer.pullRequest;
  try {
    return await checkMerged(repository.currentWorktreeRoot, answer, record);
  } catch (error) {
    return failed(error instanceof VerifyFailure ? error : new Error("Git could not check the merged pull request."), "");
  }
}

/** Bring both commits in and compare them; `record` names the pull request. */
async function checkMerged(at: string, answer: Extract<PullRequestLookup, { kind: "merged" }>,
  record: BotVerifyRecord): Promise<BotVerifyRecord> {
  const pulled = await answer.bring(at);
  // Bitbucket names the merge commit by 12 characters; the record gives it in full once found.
  record.pullRequest = { ...answer.pullRequest, mergeCommit: pulled.merge };
  const literal = mismatches(answer.files, await differences(at, pulled.head, pulled.merge));
  if (literal.length === 0) return { ...record, outcome: "verified" };
  // The head alone misses base changes merged in beside the pull request's, such as
  // other lines of the same file. Only a clean merge whose whole tree the merge commit matches proves those.
  if (await provenByMerge(at, pulled)) return { ...record, outcome: "verified" };
  return { ...record, outcome: "mismatch", mismatched: literal };
}
