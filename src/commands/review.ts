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
import type { RepositoryConfig, RepositoryContext } from "../types";

export interface ReviewCommandServices {
  discoverRepository(cwd: string): Promise<RepositoryContext>;
  loadConfig(repository: RepositoryContext): Promise<RepositoryConfig>;
  readLogin: ReviewLoginReader;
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

/** Real Git and Timber's own host login. */
export async function defaultReviewServices(env: NodeJS.ProcessEnv = process.env): Promise<ReviewCommandServices> {
  const [{ discoverRepository }, { loadRepositoryConfig }, { defaultReviewLogin }] = await Promise.all([
    import("../git/repository"), import("../config"), import("../review/login")]);
  return { discoverRepository: cwd => discoverRepository(cwd), loadConfig: repository => loadRepositoryConfig(repository, env), readLogin: defaultReviewLogin(env) };
}
