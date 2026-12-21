import { basename } from "node:path";
import { safeDiagnostic } from "../display";
import { applyDecision, checkDecision, decisionsPath, emptyDecisions, mergeDecisions, parseDecisions, validLogin } from "./decisions";
import type { Decision, Decisions } from "./decisions";
import type { ReviewLogin } from "./login";
import { parseReview, ReviewInvalid, shotNamePattern, slugsOf } from "./schema";
import type { Review } from "./schema";
import { fetchedRef, ReviewGit, ReviewNetworkFailure, reviewRef } from "./store";
import type { RepositoryConfig, RepositoryContext } from "../types";

export const maxReviewBytes = 1_000_000;
export const maxShotBytes = 5_000_000;
const maxShotsBytes = 20_000_000;
const maxShots = 50;
const maxDecisionsBytes = 1_000_000;
const attempts = 3;
const localAttempts = 5;

export interface Round { number: number; review: Review | null; shots: string[]; problem: string | null }

/** What one review commit holds, read as untrusted content. */
export interface ReviewState {
  commit: string | null;
  rounds: Round[];
  decisions: Decisions[];
  warnings: string[];
}

export interface Shot { name: string; bytes: Uint8Array }

/** A run's resulting state, and whether it pushed. */
interface ReviewResult { state: ReviewState; pushed: boolean }

export class ReviewRefused extends Error {}

/** The remote reviews are shared through: configured, then origin, then the only remote. Never machine-local state. */
export function reviewRemote(repository: RepositoryContext, config: RepositoryConfig): string {
  const remote = config.remote ?? (repository.remotes.some(value => value.name === "origin") ? "origin"
    : repository.remotes.length === 1 ? repository.remotes[0]!.name : null);
  if (remote === null || !repository.remotes.some(value => value.name === remote)) {
    throw new ReviewRefused("No remote is selected for reviews; set remote in Timber configuration, or add an origin remote.");
  }
  return remote;
}

const roundPath = /^rounds\/([1-9][0-9]{0,5})\/(review\.json|shots\/(.+))$/su;
const decisionsFile = /^decisions\/[A-Za-z0-9:_-]+\.json$/u;
const maxRound = 999_999;
/** Only paths Timber reads are carried into a new commit; anything else on the ref is dropped. */
const known = (path: string) => {
  const round = roundPath.exec(path);
  return round ? round[3] === undefined || shotNamePattern.test(round[3]) : decisionsFile.test(path);
};
const text = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: false }).decode(bytes);
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
type Entry = { id: string; size: number };

const offlineNote = (error: ReviewNetworkFailure) => `${error.message} The decision is saved locally; run timber review sync to share it.`;

/** One branch's review ref, its remote, and the operations on them. */
export class ReviewSession {
  readonly ref: string;
  readonly fetched: string;
  readonly git: ReviewGit;

  constructor(cwd: string, readonly branch: string, readonly remote: string) {
    this.ref = reviewRef(branch);
    this.fetched = fetchedRef(remote, branch);
    this.git = new ReviewGit(cwd);
  }

  /** One decisions file, or null when it is too large, malformed, or stored under another login's name. */
  private async decisionsAt(path: string, entry: Entry): Promise<Decisions | null> {
    if (entry.size > maxDecisionsBytes) return null;
    const parsed = parseDecisions(text(await this.git.blob(entry.id)));
    return parsed !== null && decisionsPath(parsed.login) === path ? parsed : null;
  }

  private async reviewAt(round: Round, entry: Entry): Promise<void> {
    if (entry.size > maxReviewBytes) { round.problem = "review.json is larger than 1 MB."; return; }
    try {
      round.review = parseReview(text(await this.git.blob(entry.id)));
      round.problem = null;
    } catch (error) {
      // Problems quote keys and values from the ref, which anyone with push access wrote.
      round.problem = error instanceof ReviewInvalid ? safeDiagnostic(error.problems.join("; ")) : "review.json cannot be read.";
    }
  }

  /** A round's review.json or one of its shots. */
  private async roundFile(rounds: Map<number, Round>, path: string, entry: Entry): Promise<void> {
    const match = roundPath.exec(path)!;
    const number = Number(match[1]);
    const round = rounds.get(number) ?? { number, review: null, shots: [], problem: "The round has no review.json." };
    rounds.set(number, round);
    if (match[3] === undefined) await this.reviewAt(round, entry);
    else if (shotNamePattern.test(match[3])) round.shots.push(match[3]);
  }

  /** Read a commit's rounds and decisions; anything malformed is skipped with a warning. */
  async load(commit: string | null): Promise<ReviewState> {
    const state: ReviewState = { commit, rounds: [], decisions: [], warnings: [] };
    if (commit === null) return state;
    const rounds = new Map<number, Round>();
    for (const [path, entry] of await this.git.tree(commit)) {
      if (roundPath.test(path)) await this.roundFile(rounds, path, entry);
      else if (decisionsFile.test(path)) {
        const parsed = await this.decisionsAt(path, entry);
        if (parsed) state.decisions.push(parsed);
        else state.warnings.push(`Skipped ${path}: it is not a valid decisions file.`);
      }
    }
    state.rounds = [...rounds.values()].sort((left, right) => left.number - right.number);
    for (const round of state.rounds) round.shots.sort();
    state.warnings.push(...state.rounds.filter(round => round.problem !== null)
      .map(round => `Round ${round.number} cannot be shown: ${round.problem}`));
    state.decisions.sort((left, right) => left.login.toLowerCase() < right.login.toLowerCase() ? -1 : 1);
    return state;
  }

  /** Which of two commits already holds the other, or null when they diverged. */
  private async contained(local: string | null, remote: string | null): Promise<{ commit: string | null } | null> {
    if (local === null || local === remote) return { commit: remote };
    if (remote === null || await this.git.isAncestor(remote, local)) return { commit: local };
    if (await this.git.isAncestor(local, remote)) return { commit: remote };
    return null;
  }

  /**
   * Local and remote review commits combined. Rounds always come from the remote,
   * since a round exists only once pushed; each decisions file is merged per slug.
   */
  async merge(local: string | null, remote: string | null, warnings: string[]): Promise<string | null> {
    const settled = await this.contained(local, remote);
    if (settled) return settled.commit;
    const [mine, theirs] = await Promise.all([this.git.tree(local!), this.git.tree(remote!)]);
    const files = new Map([...theirs].filter(([path]) => known(path)).map(([path, entry]) => [path, entry.id]));
    for (const [path, entry] of mine) {
      if (!decisionsFile.test(path) || theirs.get(path)?.id === entry.id) continue;
      const merged = await this.mergeFile(path, entry, theirs.get(path), warnings);
      if (merged !== null) files.set(path, await this.git.hash(json(merged)));
    }
    // The newer parent's time makes the merge reproducible, so reading it again writes no new object.
    const [mineAt, theirsAt] = await Promise.all([this.git.time(local!), this.git.time(remote!)]);
    const date = Number(mineAt.slice(1, -6)) > Number(theirsAt.slice(1, -6)) ? mineAt : theirsAt;
    return this.git.commit(files, [remote!, local!], `timber review: merge decisions for ${this.branch}`, date);
  }

  /** One login's file from both sides; an unreadable side gives way to the other. */
  private async mergeFile(path: string, mine: Entry, theirs: Entry | undefined, warnings: string[]): Promise<Decisions | null> {
    const left = await this.decisionsAt(path, mine);
    if (left === null) {
      warnings.push(`Skipped local ${path}: it is not a valid decisions file.`);
      return null;
    }
    const right = theirs ? await this.decisionsAt(path, theirs) : null;
    return right === null ? left : mergeDecisions(left, right);
  }

  /** The review as last seen, with no network: local decisions merged over the last fetched remote copy. */
  async readOffline(): Promise<ReviewState> {
    const warnings: string[] = [];
    const commit = await this.merge(await this.git.resolve(this.ref), await this.git.resolve(this.fetched), warnings);
    const state = await this.load(commit);
    state.warnings.unshift(...warnings);
    return state;
  }

  /** How many times this session found its review deleted on the remote and dropped it locally. */
  private deletions = 0;

  /**
   * Fetch the remote's review commit. Review pushes never rewrite history, so when this
   * machine had fetched a copy and the remote now has none, or a commit that does not
   * descend from it, the review was deleted there (and maybe published again); its local
   * refs are then dropped. Remotes such as origin and origin/x can share a fetched copy's
   * name; Git refs cannot tell them apart.
   */
  private async fetchRemote(warnings: string[]): Promise<string | null> {
    const before = await this.git.resolve(this.fetched);
    const remote = await this.git.fetch(this.remote, this.ref, this.fetched);
    if (before !== null && remote !== before && (remote === null || !await this.git.isAncestor(before, remote))) {
      await this.dropDeleted(before, remote, warnings);
    }
    return remote;
  }

  /**
   * Drop a review deleted on the remote: the local review ref first, then the fetched copy
   * when the review is gone, since that copy marks it as pushed. When the local ref cannot
   * be dropped, the old fetched copy is put back, so the next run sees the deletion again
   * and never merges the old review into a new one or pushes it back.
   */
  private async dropDeleted(before: string, remote: string | null, warnings: string[]): Promise<void> {
    const local = await this.git.resolve(this.ref);
    if (local !== null && !await this.git.dropIf(this.ref, local)) {
      if (remote !== null) await this.git.swap(this.fetched, before, remote);
      throw new Error(`The review was deleted on ${this.remote}, but the local review ref ${this.ref} could not be deleted; run timber review sync again.`);
    }
    if (remote === null && !await this.git.dropIf(this.fetched, before)) {
      throw new Error(`The review was deleted on ${this.remote}, but its fetched copy ${this.fetched} could not be deleted; run timber review sync again.`);
    }
    this.deletions++;
    warnings.push(deletedWarning(this, local, before, remote !== null));
  }

  /** Fetch, unless offline; the network failure, if any. A review deleted on the remote is dropped locally. */
  private async tryFetch(warnings: string[]): Promise<ReviewNetworkFailure | null> {
    try {
      await this.fetchRemote(warnings);
      return null;
    } catch (error) {
      if (error instanceof ReviewNetworkFailure) return error;
      throw error;
    }
  }

  /**
   * Fetch, then read. Only a review deleted on the remote writes a ref: its local refs are
   * dropped. Offline, the last fetched copy is read, with a warning.
   */
  async read(): Promise<ReviewState> {
    const dropped: string[] = [];
    const offline = await this.tryFetch(dropped);
    const state = await this.readOffline();
    state.warnings.unshift(...dropped);
    if (offline) state.warnings.unshift(`${offline.message} Showing the review as last fetched.`);
    return state;
  }

  /** Point the local ref at a pushed commit, keeping any local decisions made meanwhile. */
  private async adopt(pushed: string, warnings: string[]): Promise<string> {
    await this.git.swap(this.fetched, pushed, await this.git.resolve(this.fetched));
    for (let attempt = 0; attempt < localAttempts; attempt++) {
      const local = await this.git.resolve(this.ref);
      const next = (await this.merge(local, pushed, warnings))!;
      if (next === local || await this.git.swap(this.ref, next, local)) return next;
    }
    throw new Error(`The local review ref ${this.ref} kept changing; run timber review sync.`);
  }

  /**
   * Fetch, merge and push until the remote holds everything local. `change` builds a
   * new commit on the merged one. Nothing moves locally until the push lands, except that a
   * review deleted on the remote is dropped locally first, so it is never pushed back: sync
   * then pushes nothing, and publish starts a fresh review.
   */
  private async pushed(change: (base: string | null, warnings: string[]) => Promise<string | null>): Promise<ReviewResult> {
    // Kept across attempts: a dropped ref's commit is named only once.
    const dropped: string[] = [];
    for (let attempt = 0; attempt < attempts; attempt++) {
      const warnings: string[] = [];
      const remote = await this.fetchRemote(dropped);
      const next = await change(await this.merge(await this.git.resolve(this.ref), remote, warnings), warnings);
      const unchanged = next === null || next === remote;
      if (!unchanged && await this.git.push(this.remote, next, this.ref) === "moved") continue;
      const state = await this.load(next === null ? null : await this.adopt(next, warnings));
      state.warnings.unshift(...dropped, ...warnings);
      return { state, pushed: !unchanged };
    }
    throw new ReviewNetworkFailure("The remote review kept changing while Timber pushed; try again.");
  }

  /** Bring the local and remote review together. */
  async sync(): Promise<ReviewResult> {
    return this.pushed(async base => base);
  }

  /** Add a round, or replace round `round`, and push it. Fails whole: no local-only round is ever left. */
  async publish(review: Review, shots: readonly Shot[], round: "new" | number): Promise<ReviewResult & { round: number }> {
    if (review.target.branch !== this.branch) {
      throw new ReviewRefused(`The review's target.branch is ${JSON.stringify(review.target.branch)}, but it is being published for ${JSON.stringify(this.branch)}.`);
    }
    checkShots(review, shots);
    let number = 0;
    const result = await this.pushed(async (base, warnings) => {
      const state = await this.load(base);
      number = roundNumber(state, round);
      // A new round is compared with the last one; a replaced round with its old content.
      const compare = round === "new" ? state.rounds.at(-1) : state.rounds.find(value => value.number === number);
      warnings.push(...vanished(compare ?? null, review, state.decisions));
      return this.writeRound(base, number, review, shots, round === "new" ? "publish" : "replace");
    });
    return { ...result, round: number };
  }

  private async writeRound(base: string | null, number: number, review: Review, shots: readonly Shot[], verb: string): Promise<string> {
    const files = new Map<string, string>();
    for (const [path, entry] of base === null ? [] : await this.git.tree(base)) {
      if (known(path) && !path.startsWith(`rounds/${number}/`)) files.set(path, entry.id);
    }
    files.set(`rounds/${number}/review.json`, await this.git.hash(json(review)));
    for (const shot of shots) files.set(`rounds/${number}/shots/${shot.name}`, await this.git.hash(shot.bytes));
    return this.git.commit(files, base === null ? [] : [base], `timber review: ${verb} round ${number} of ${this.branch}`);
  }

  /** A commit on `base` with one decision recorded in the login's own file. */
  private async recordDecision(base: string | null, login: ReviewLogin, decision: Decision): Promise<string> {
    const state = await this.load(base);
    checkDecision(latestReview(state, this.branch), decision);
    const path = decisionsPath(login.login);
    const current = state.decisions.find(entry => decisionsPath(entry.login) === path) ?? emptyDecisions(login.login);
    // Strictly after the file's own time, so this decision wins over its earlier self on any clock.
    const after = Date.parse(current.updatedAt) + 1;
    const at = new Date(after > Date.now() && after < Date.parse("9999-12-31T23:59:59.999Z") ? after : Date.now()).toISOString();
    const next = applyDecision({ ...current, login: login.login, ...(login.name ? { name: login.name } : {}) }, decision, at);
    const files = new Map([...(await this.git.tree(base!))].filter(([file]) => known(file)).map(([file, entry]) => [file, entry.id]));
    files.set(path, await this.git.hash(json(next)));
    return this.git.commit(files, [base!], `timber review: decisions of ${login.login} for ${this.branch}`);
  }

  /**
   * Record one decision in the login's own file. It is saved locally first, so it
   * is never lost; then pushed. Offline, it stays local with `pushed: false`.
   */
  async decide(login: ReviewLogin, decision: Decision): Promise<ReviewResult> {
    if (!validLogin(login.login)) throw new ReviewRefused("The signed-in account name cannot name a decisions file.");
    const warnings: string[] = [];
    const dropped: string[] = [];
    let offline = await this.tryFetch(dropped);
    if (dropped.length > 0) throw new ReviewRefused(`${dropped.join(" ")} No decision was recorded; decide again on the review as it is now.`);
    for (let attempt = 0; ; attempt++) {
      warnings.length = 0;
      const local = await this.git.resolve(this.ref);
      const commit = await this.recordDecision(await this.merge(local, await this.git.resolve(this.fetched), warnings), login, decision);
      if (await this.git.swap(this.ref, commit, local)) break;
      if (attempt === localAttempts - 1) throw new Error(`The local review ref ${this.ref} kept changing; try again.`);
    }
    if (offline === null) {
      const shared = await this.share(warnings);
      if (!(shared instanceof ReviewNetworkFailure)) return shared;
      offline = shared;
    }
    const state = await this.load(await this.git.resolve(this.ref));
    state.warnings.unshift(...warnings, offlineNote(offline));
    return { state, pushed: false };
  }

  /** Push a decision just saved locally; the network failure when offline. */
  private async share(warnings: readonly string[]): Promise<ReviewResult | ReviewNetworkFailure> {
    const deletions = this.deletions;
    let synced: ReviewResult;
    try { synced = await this.sync(); }
    catch (error) {
      if (error instanceof ReviewNetworkFailure) return error;
      throw error;
    }
    // Deleted on the remote between the fetch and the push: the local ref holding the decision went with it.
    if (this.deletions !== deletions) {
      throw new ReviewRefused(`${synced.state.warnings.join(" ")} The decision was not kept; decide again on the review as it is now.`);
    }
    synced.state.warnings.unshift(...warnings);
    return synced;
  }

  /** Whether the remote, as last fetched, holds everything local. */
  async inSync(): Promise<boolean> {
    const local = await this.git.resolve(this.ref);
    const remote = await this.git.resolve(this.fetched);
    return local === null || (remote !== null && (local === remote || await this.git.isAncestor(local, remote)));
  }
}

/** The warning for a review deleted on the remote, naming each dropped ref with its commit so git update-ref restores it. */
function deletedWarning(session: ReviewSession, local: string | null, before: string, republished: boolean): string {
  const dropped = [...(local === null ? [] : [session.ref]), ...(republished ? [] : [session.fetched])];
  const commits = [...(local === null ? [] : [`${session.ref} (was ${local})`]), `${session.fetched} (was ${before})`];
  const what = dropped.length === 0 ? "nothing local was kept from it"
    : `its local ${dropped.length === 1 ? "ref was" : "refs were"} deleted too`;
  return `The review of ${session.branch} was deleted on ${session.remote}${republished ? " and published again" : ""}, so ${what}: ${
    commits.join(", ")}. Restore one with git update-ref <ref> <commit>.`;
}

/** The latest round's review, which decisions are checked against. */
function latestReview(state: ReviewState, branch: string): Review {
  const latest = state.rounds.at(-1);
  if (!latest) throw new ReviewRefused(`No review has been published for ${JSON.stringify(branch)}.`);
  if (!latest.review) throw new ReviewRefused(`Round ${latest.number} cannot be read, so nothing can be decided on it: ${latest.problem}`);
  return latest.review;
}

function roundNumber(state: ReviewState, round: "new" | number): number {
  const last = state.rounds.at(-1)?.number ?? 0;
  if (round === "new") {
    if (last >= maxRound) throw new ReviewRefused(`The review already has ${maxRound} rounds; replace one with --round <n>.`);
    return last + 1;
  }
  if (!state.rounds.some(value => value.number === round)) {
    throw new ReviewRefused(`There is no round ${round} to replace; the review has ${last === 0 ? "no rounds" : `rounds 1 to ${last}`}.`);
  }
  return round;
}

/** Slugs of the previous round that the new one drops, so decisions on them would be orphaned. */
function vanished(previous: Round | null, next: Review, decisions: readonly Decisions[]): string[] {
  if (previous?.review == null) return [];
  const kept = slugsOf(next);
  const gone = [...slugsOf(previous.review)].filter(slug => !kept.has(slug)).map(slug => {
    const deciders = decisions.filter(entry => slug in entry.picks || slug in entry.answers || slug in entry.notes).map(entry => entry.login);
    return `Slug ${JSON.stringify(slug)} from round ${previous.number} is not in this round${deciders.length ? `; decisions on it by ${deciders.join(", ")} are now orphaned` : ""}.`;
  });
  // Said once, so a long list of fixed findings does not read as a list of mistakes to undo.
  return gone.length === 0 ? [] : [...gone, "A missing slug is expected when its finding was fixed or left as is. Reuse the old slug only when this round has the same problem under another one."];
}

function checkShot(shot: Shot, names: ReadonlySet<string>): void {
  if (!shotNamePattern.test(shot.name)) throw new ReviewRefused(`The shot ${JSON.stringify(shot.name)} needs a plain file name ending in .png, .jpg, .jpeg, .webp or .gif.`);
  if (names.has(shot.name)) throw new ReviewRefused(`Two shots are named ${JSON.stringify(shot.name)}.`);
  if (shot.bytes.byteLength > maxShotBytes) throw new ReviewRefused(`The shot ${JSON.stringify(shot.name)} is larger than 5 MB.`);
}

function checkShots(review: Review, shots: readonly Shot[]): void {
  if (shots.length > maxShots) throw new ReviewRefused(`At most ${maxShots} shots can be published with one round.`);
  const names = new Set<string>();
  for (const shot of shots) {
    checkShot(shot, names);
    names.add(shot.name);
  }
  if (shots.reduce((total, shot) => total + shot.bytes.byteLength, 0) > maxShotsBytes) {
    throw new ReviewRefused("The shots of one round must total at most 20 MB.");
  }
  const missing = (review.evidence ?? []).find(item => !names.has(item.image));
  if (missing) throw new ReviewRefused(`evidence names ${JSON.stringify(missing.image)}; pass it with --shot.`);
}

/** A shot's stored name is its file name. */
export function shotName(path: string): string {
  return basename(path);
}

export { ReviewNetworkFailure };
