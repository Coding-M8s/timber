import { readFile, stat } from "node:fs/promises";
import { safeDiagnostic } from "../display";
import { resolve } from "node:path";
import { decisionsView, reviewView } from "../review/records";
import { renderDecisions, renderReview, selectRound } from "../review/render";
import { parseReview } from "../review/schema";
import { maxReviewBytes, maxShotBytes, ReviewRefused, ReviewSession, reviewRemote, shotName } from "../review/service";
import type { ReviewState, Shot } from "../review/service";
import type { Decision } from "../review/decisions";
import type { ReviewLoginReader } from "../review/login";
import type { CommandContext } from "../services";
import type { Branch, RepositoryConfig, RepositoryContext } from "../types";
import type { ReviewAuthorshipReader } from "../review/authorship";
import { deleteReview, listReviews } from "../review/remote";
import type { ReviewDeleteRecord, ReviewListEntry } from "../review/remote";

export interface ReviewCommandServices {
  discoverRepository(cwd: string): Promise<RepositoryContext>;
  loadConfig(repository: RepositoryContext): Promise<RepositoryConfig>;
  readLogin: ReviewLoginReader;
  /** Who opened each branch's pull request, for review list and review delete. */
  readAuthorship: ReviewAuthorshipReader;
  listBranches(repository: RepositoryContext): Promise<readonly Branch[]>;
}

interface ReviewPublishOptions { branch?: string; file: string; shot?: string[]; round?: string }
interface ReviewShowOptions { branch?: string; round?: string; json?: boolean }
export interface ReviewDecideOptions { branch?: string; finding?: string; pick?: string; note?: string; question?: string; answer?: string }
interface ReviewListOptions { branch?: string; json?: boolean }

async function open(context: CommandContext, services: ReviewCommandServices, branch: string | undefined): Promise<{ repository: RepositoryContext; session: ReviewSession }> {
  const repository = await services.discoverRepository(context.cwd);
  const config = await services.loadConfig(repository);
  const name = branch ?? repository.currentBranch;
  if (name === null) throw new ReviewRefused("This worktree has a detached HEAD; name the branch with --branch <branch>.");
  return { repository, session: new ReviewSession(repository.currentWorktreeRoot, name, reviewRemote(repository, config)) };
}

function warn(context: CommandContext, state: ReviewState): void {
  for (const line of state.warnings) context.io.stderr(`warning: ${safeDiagnostic(line)}\n`);
}

export function parseRound(value: string | undefined, allowNew: boolean): number | "new" | undefined {
  if (value === undefined) return allowNew ? "new" : undefined;
  if (allowNew && value === "new") return "new";
  if (!/^[1-9][0-9]{0,5}$/u.test(value)) throw new ReviewRefused(`--round takes ${allowNew ? "new or " : ""}a round number.`);
  return Number(value);
}

async function readLimited(path: string, limit: number, what: string): Promise<Uint8Array> {
  let size: number;
  try { size = (await stat(path)).size; } catch { throw new ReviewRefused(`Cannot read ${what} ${JSON.stringify(path)}.`); }
  if (size > limit) throw new ReviewRefused(`${what[0]!.toUpperCase()}${what.slice(1)} ${JSON.stringify(path)} is larger than ${limit / 1_000_000} MB.`);
  try { return await readFile(path); } catch { throw new ReviewRefused(`Cannot read ${what} ${JSON.stringify(path)}.`); }
}

export async function runReviewPublish(options: ReviewPublishOptions, context: CommandContext, services: ReviewCommandServices): Promise<number> {
  const round = parseRound(options.round, true)!;
  const source = await readLimited(resolve(context.cwd, options.file), maxReviewBytes, "the review file");
  const review = parseReview(new TextDecoder().decode(source));
  const shots: Shot[] = [];
  for (const path of options.shot ?? []) shots.push({ name: shotName(path), bytes: await readLimited(resolve(context.cwd, path), maxShotBytes, "the shot") });
  const session: ReviewSession = (await open(context, services, options.branch)).session;
  const result = await session.publish(review, shots, round);
  warn(context, result.state);
  context.io.stdout(`Published round ${result.round} of ${session.branch} to ${session.remote} (${session.ref}).\n`);
  return 0;
}

export async function runReviewShow(options: ReviewShowOptions, context: CommandContext, services: ReviewCommandServices): Promise<number> {
  const wanted = parseRound(options.round, false) as number | undefined;
  const session: ReviewSession = (await open(context, services, options.branch)).session;
  const state = await session.read();
  warn(context, state);
  const round = selectRound(state, wanted);
  if (wanted !== undefined && round === null) throw new ReviewRefused(`There is no round ${wanted}.`);
  if (options.json) {
    context.io.stdout(JSON.stringify({ schemaVersion: 1, branch: session.branch, remote: session.remote, ref: session.ref, ...reviewView(state, round) }) + "\n");
    return 0;
  }
  if (round === null) { context.io.stdout(`No review has been published for ${session.branch}.\n`); return 0; }
  if (round.review === null) throw new ReviewRefused(`Round ${round.number} cannot be shown: ${round.problem}`);
  context.io.stdout(renderReview(session.branch, session.remote, round, state.rounds.length, round.review));
  return 0;
}

/** The decision the flags describe: a finding's pick, or a question's answer. */
export function decisionOf(options: Omit<ReviewDecideOptions, "branch">): Decision {
  if (options.finding !== undefined && options.question === undefined && options.answer === undefined) {
    if (options.pick === undefined) throw new ReviewRefused("--finding needs --pick fix, leave, other or an alternative's key.");
    return { kind: "finding", slug: options.finding, pick: options.pick, ...(options.note === undefined ? {} : { note: options.note }) };
  }
  if (options.question !== undefined && options.finding === undefined && options.pick === undefined && options.note === undefined) {
    if (options.answer === undefined) throw new ReviewRefused("--question needs --answer <text>.");
    return { kind: "question", slug: options.question, answer: options.answer };
  }
  throw new ReviewRefused("Pass either --finding <slug> --pick <choice> [--note <text>], or --question <slug> --answer <text>.");
}

export async function runReviewDecide(options: ReviewDecideOptions, context: CommandContext, services: ReviewCommandServices): Promise<number> {
  const decision = decisionOf(options);
  const { repository, session } = await open(context, services, options.branch);
  const login = await services.readLogin(repository, session.remote);
  const result = await session.decide(login, decision);
  warn(context, result.state);
  const what = decision.kind === "finding" ? `${decision.pick} on finding ${decision.slug}` : `an answer to question ${decision.slug}`;
  if (!(await session.inSync())) {
    context.io.stderr(`Saved ${what} for ${login.login} locally, but it is not pushed; run timber review sync.\n`);
    return 1;
  }
  context.io.stdout(`Recorded ${what} for ${login.login} on ${session.remote}.\n`);
  return 0;
}

export async function runReviewDecisions(options: ReviewListOptions, context: CommandContext, services: ReviewCommandServices): Promise<number> {
  const session: ReviewSession = (await open(context, services, options.branch)).session;
  const state = await session.read();
  warn(context, state);
  const latest = state.rounds.at(-1) ?? null;
  if (options.json) {
    context.io.stdout(JSON.stringify({ schemaVersion: 1, branch: session.branch, remote: session.remote, ref: session.ref,
      round: latest?.number ?? null, decisions: decisionsView(state) }) + "\n");
    return 0;
  }
  context.io.stdout(renderDecisions(session.branch, state.decisions, latest?.review ?? null));
  return 0;
}

export async function runReviewSync(options: { branch?: string }, context: CommandContext, services: ReviewCommandServices): Promise<number> {
  const session: ReviewSession = (await open(context, services, options.branch)).session;
  const result = await session.sync();
  warn(context, result.state);
  const rounds = result.state.rounds.length;
  context.io.stdout(rounds === 0 && result.state.decisions.length === 0
    ? `No review exists for ${session.branch} on ${session.remote}.\n`
    : `Review of ${session.branch} is in sync with ${session.remote}: ${rounds} round${rounds === 1 ? "" : "s"}, decisions by ${result.state.decisions.length} ${result.state.decisions.length === 1 ? "person" : "people"}.\n`);
  return 0;
}

/** Branches as Git lists them; an unreadable list only narrows the pull request lookup to plain branch names. */
async function branchesOf(services: ReviewCommandServices, repository: RepositoryContext): Promise<readonly Branch[]> {
  return services.listBranches(repository).catch(() => []);
}

function pullRequestText(entry: ReviewListEntry, lookupFailed: boolean): string {
  if (lookupFailed) return "pull request unknown";
  if (entry.pullRequest === null) return "no pull request";
  return `PR #${entry.pullRequest.number} ${entry.pullRequest.state}${entry.viewerIsAuthor ? " (yours)" : ""}`;
}

export async function runReviewList(options: { json?: boolean }, context: CommandContext, services: ReviewCommandServices): Promise<number> {
  const repository = await services.discoverRepository(context.cwd);
  const remote = reviewRemote(repository, await services.loadConfig(repository));
  const record = await listReviews(repository, remote, services.readAuthorship, await branchesOf(services, repository));
  if (options.json) {
    context.io.stdout(JSON.stringify(record) + "\n");
    return 0;
  }
  const failed = record.pullRequests.outcome === "failed";
  if (failed) context.io.stderr(`warning: pull requests could not be read: ${safeDiagnostic(record.pullRequests.diagnostic ?? "no detail")}\n`);
  if (record.reviews.length === 0) { context.io.stdout(`No reviews on ${remote}.\n`); return 0; }
  context.io.stdout(record.reviews.map(entry =>
    `${JSON.stringify(entry.branch).slice(1, -1)}  ${entry.rounds} round${entry.rounds === 1 ? "" : "s"}  ${pullRequestText(entry, failed)}`).join("\n") + "\n");
  return 0;
}

function deleteMessage(record: ReviewDeleteRecord): string {
  const restore = record.deletedRefs.map(({ ref, commit }) => `Deleted local review ref ${ref} (was ${commit})`);
  const kept = record.retainedRefs.map(({ ref, diagnostic }) => `Could not delete local review ref ${ref}: ${diagnostic} Delete it with git update-ref -d ${ref}`);
  const head = record.outcome === "deleted" ? `Deleted the review ${record.ref} and every reviewer's decisions on ${record.remote}`
    : `${record.remote} has no review ${record.ref}; nothing to delete there`;
  return [head, ...restore, ...kept].join("\n") + "\n";
}

/** Exit 0 when the review is gone or the user cancelled; 1 when refused or failed, with the remote ref untouched unless it was deleted. */
export async function runReviewDelete(options: { branch?: string; yes?: boolean; json?: boolean }, context: CommandContext,
  services: ReviewCommandServices): Promise<number> {
  const repository = await services.discoverRepository(context.cwd);
  const remote = reviewRemote(repository, await services.loadConfig(repository));
  const branch = options.branch ?? repository.currentBranch;
  if (branch === null) throw new ReviewRefused("This worktree has a detached HEAD; name the branch with --branch <branch>.");
  const local = (await branchesOf(services, repository)).find(value => value.kind === "local" && value.name === branch) ?? null;
  const record = await deleteReview(repository, remote, branch, services.readAuthorship, local, deleteConfirmation(options.yes, context));
  if (options.json) context.io.stdout(JSON.stringify(record) + "\n");
  else printDeletion(record, context);
  return record.outcome === "refused" || record.outcome === "failed" || record.retainedRefs.length > 0 ? 1 : 0;
}

/** --yes answers yes; a terminal asks, defaulting to No; otherwise nobody can confirm. */
function deleteConfirmation(yes: boolean | undefined, context: CommandContext): ((question: string) => Promise<boolean>) | null {
  if (yes) return async () => true;
  const choose = context.choose;
  if (!choose) return null;
  return async question => await choose(question, [
    { value: "cancel", label: "No, keep the review (default)", default: true },
    { value: "delete", label: "Yes, delete it for everyone" },
  ]) === "delete";
}

function printDeletion(record: ReviewDeleteRecord, context: CommandContext): void {
  if (record.outcome === "refused") context.io.stderr(`error: ${record.diagnostic} The review ${record.ref} on ${record.remote} was not deleted.\n`);
  else if (record.outcome === "failed") context.io.stderr(`error: The review ${record.ref} was not deleted on ${record.remote}: ${record.diagnostic}\n`);
  else context.io.stdout(record.outcome === "cancelled" ? "Cancelled. The review was kept.\n" : deleteMessage(record));
}

/** Real Git, Timber's own host login, and GitHub or Bitbucket for pull request authors. */
export async function defaultReviewServices(env: NodeJS.ProcessEnv = process.env): Promise<ReviewCommandServices> {
  const [{ discoverRepository }, { loadRepositoryConfig }, { defaultReviewLogin }, { reviewAuthorship }, { defaultGithubRuntime, defaultAppBitbucketRuntime }, { listBranches }] =
    await Promise.all([import("../git/repository"), import("../config"), import("../review/login"), import("../review/authorship"),
      import("../app-pr/read"), import("../git/branches")]);
  return { discoverRepository: cwd => discoverRepository(cwd), loadConfig: repository => loadRepositoryConfig(repository, env),
    readLogin: defaultReviewLogin(env), readAuthorship: reviewAuthorship({ github: defaultGithubRuntime(env), bitbucket: defaultAppBitbucketRuntime(env) }), listBranches: repository => listBranches(repository) };
}
