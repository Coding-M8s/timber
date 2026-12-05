import { realpath } from "node:fs/promises";
import { knownSecrets, safeAppDiagnostic } from "../app-config/input";
import { safeDiagnostic } from "../display";
import { selectWorktree } from "../app-issue/read";
import { loadRepositoryConfig } from "../config";
import { discoverRepository } from "../git/repository";
import { listWorktreeInventory } from "../git/worktrees";
import { DecisionRefused } from "../review/decisions";
import { defaultReviewLogin } from "../review/login";
import type { ReviewLogin, ReviewLoginReader } from "../review/login";
import { decisionsView, reviewView } from "../review/records";
import type { DecisionsView } from "../review/records";
import { ReviewInvalid } from "../review/schema";
import type { Review } from "../review/schema";
import { ReviewNetworkFailure, ReviewRefused, ReviewSession, reviewRemote } from "../review/service";
import type { ReviewState } from "../review/service";
import type { CommandContext } from "../services";
import type { RepositoryConfig, RepositoryContext, WorktreeInventory } from "../types";
import { decisionOf } from "./review";
import type { ReviewDecideOptions } from "./review";

const appReviewActions = ["read", "decide", "sync"] as const;
type AppReviewAction = typeof appReviewActions[number];

interface AppReviewRecord {
  schemaVersion: 1;
  action: AppReviewAction;
  repository: { commonGitDir: string; primaryWorktreeRoot: string; currentWorktreeRoot: string } | null;
  worktree: { path: string; branch: string | null; isPrimary: boolean } | null;
  /** The remote reviews are shared through, and the review's ref; null until known. */
  remote: string | null;
  ref: string | null;
  /** The commit shown: local decisions merged over the remote copy. Read shots from it with git cat-file. */
  commit: string | null;
  outcome: "found" | "none" | "saved" | "synced" | "failed";
  /** True when the remote, as last fetched, holds every local decision. */
  shared: boolean;
  round: number | null;
  rounds: number[];
  review: Review | null;
  shots: string[];
  problem: string | null;
  decisions: DecisionsView[];
  /** The signed-in account; set only by decide. */
  me: ReviewLogin | null;
  warnings: string[];
  reason: "refused" | "offline" | "sign-in-needed" | "failed" | null;
  diagnostic: string | null;
}

export interface AppReviewServices {
  discoverRepository(cwd: string): Promise<RepositoryContext>;
  loadConfig(repository: RepositoryContext): Promise<RepositoryConfig>;
  listWorktreeInventory(repository: RepositoryContext): Promise<readonly WorktreeInventory[]>;
  readLogin: ReviewLoginReader;
  env: NodeJS.ProcessEnv;
}

class SignInNeeded extends Error {}

function blankRecord(action: AppReviewAction): AppReviewRecord {
  return { schemaVersion: 1, action, repository: null, worktree: null, remote: null, ref: null, commit: null,
    outcome: "failed", shared: true, round: null, rounds: [], review: null, shots: [], problem: null, decisions: [], me: null,
    warnings: [], reason: null, diagnostic: null };
}

function reasonOf(error: unknown): NonNullable<AppReviewRecord["reason"]> {
  if (error instanceof ReviewRefused || error instanceof DecisionRefused || error instanceof ReviewInvalid) return "refused";
  if (error instanceof ReviewNetworkFailure) return error.signIn ? "sign-in-needed" : "offline";
  return error instanceof SignInNeeded ? "sign-in-needed" : "failed";
}

/** The session of the selected worktree's branch; fills the record's identity fields on the way. */
async function openSession(cwd: string, input: string, record: AppReviewRecord, services: AppReviewServices): Promise<{ repository: RepositoryContext; session: ReviewSession }> {
  const repository = await services.discoverRepository(cwd);
  record.repository = { commonGitDir: await realpath(repository.commonGitDir),
    primaryWorktreeRoot: repository.primaryWorktreeRoot, currentWorktreeRoot: repository.currentWorktreeRoot };
  const config = await services.loadConfig(repository);
  const tree = await selectWorktree(await services.listWorktreeInventory(repository), input);
  if (!tree) throw new ReviewRefused("No registered worktree matches that path or branch. Pass an absolute worktree path or an exact branch name from timber ls --json.");
  record.worktree = { path: tree.path, branch: tree.branch, isPrimary: tree.isPrimary };
  if (tree.branch === null) throw new ReviewRefused("The worktree has a detached HEAD, so it has no review.");
  const session = new ReviewSession(tree.path, tree.branch, reviewRemote(repository, config));
  Object.assign(record, { remote: session.remote, ref: session.ref });
  return { repository, session };
}

async function runAction(action: AppReviewAction, repository: RepositoryContext, session: ReviewSession,
  decide: Omit<ReviewDecideOptions, "branch">, record: AppReviewRecord, services: AppReviewServices): Promise<ReviewState> {
  if (action === "read") return session.readOffline();
  if (action === "sync") return (await session.sync()).state;
  const decision = decisionOf(decide);
  const me = await services.readLogin(repository, session.remote)
    .catch((error: unknown) => {
      if (error instanceof ReviewRefused) throw error;
      throw new SignInNeeded(error instanceof Error ? error.message : "No usable login.");
    });
  record.me = me;
  return (await session.decide(me, decision)).state;
}

const outcomes = { read: "found", decide: "saved", sync: "synced" } as const;

/**
 * Read, decide on, or sync the review of one worktree's branch, named by absolute
 * path or exact branch. `read` uses no network. Never prompts.
 */
export async function readAppReview(cwd: string, action: AppReviewAction, input: string,
  decide: Omit<ReviewDecideOptions, "branch">, services: AppReviewServices): Promise<AppReviewRecord> {
  const record = blankRecord(action);
  let session: ReviewSession | null = null;
  try {
    const opened = await openSession(cwd, input, record, services);
    session = opened.session;
    const state = await runAction(action, opened.repository, session, decide, record, services);
    const latest = state.rounds.at(-1) ?? null;
    const view = reviewView(state, latest);
    Object.assign(record, view, { commit: state.commit, problem: view.problem === null ? null : safeDiagnostic(view.problem),
      decisions: decisionsView(state), warnings: state.warnings.map(safeDiagnostic), shared: await session.inSync(),
      outcome: action === "read" && latest === null ? "none" : outcomes[action],
    });
  } catch (error) {
    if (session !== null) record.shared = await session.inSync().catch(() => false);
    record.reason = reasonOf(error);
    record.diagnostic = safeAppDiagnostic(error, knownSecrets(services.env), "The review could not be read; try again.");
  }
  return record;
}

export async function runAppReview(action: string, worktree: string, options: Omit<ReviewDecideOptions, "branch">,
  context: CommandContext, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (!(appReviewActions as readonly string[]).includes(action)) throw new Error("__app-review takes read, decide or sync.");
  const record = await readAppReview(context.cwd, action as AppReviewAction, worktree, options, {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository, env),
    listWorktreeInventory: repository => listWorktreeInventory(repository),
    readLogin: defaultReviewLogin(env), env,
  });
  context.io.stdout(JSON.stringify(record) + "\n");
  return record.outcome === "failed" ? 1 : 0;
}
