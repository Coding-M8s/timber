import { z } from "zod";
import { isBitbucketAccountId } from "../github/review-requests";
import { keyPattern, reservedPicks, slugPattern } from "./schema";
import type { Review } from "./schema";

const githubLogin = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/u;

/** A GitHub login or a Bitbucket account ID, the only names a decisions file may have. */
export function validLogin(login: string): boolean {
  return githubLogin.test(login) || isBitbucketAccountId(login);
}

/** Where one login's decisions live. GitHub logins ignore case, so the path is lowercase. */
export function decisionsPath(login: string): string {
  return `decisions/${login.toLowerCase()}.json`;
}

const slug = z.string().regex(slugPattern);
const note = z.string().trim().min(1).max(20_000);
const time = z.iso.datetime({ offset: false });

const decisionsSchema = z.object({
  version: z.literal(1),
  login: z.string().refine(validLogin),
  name: z.string().trim().min(1).max(200).optional(),
  picks: z.record(slug, z.string().regex(keyPattern)),
  notes: z.record(slug, note),
  answers: z.record(slug, note),
  /** When each slug's pick, note or answer last changed, so two machines merge per slug. */
  updated: z.record(slug, time),
  updatedAt: time,
}).strict();

export type Decisions = z.infer<typeof decisionsSchema>;

/** Parse one decisions file; null when it is not a valid version 1 file. */
export function parseDecisions(source: string): Decisions | null {
  try {
    const parsed = decisionsSchema.safeParse(JSON.parse(source));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export function emptyDecisions(login: string, name?: string): Decisions {
  return { version: 1, login, ...(name ? { name } : {}), picks: {}, notes: {}, answers: {}, updated: {}, updatedAt: new Date(0).toISOString() };
}

/** Times compare as instants, not text, since another tool may write a different precision. */
const later = (left: string | undefined, right: string | undefined): boolean =>
  (left === undefined ? -Infinity : Date.parse(left)) > (right === undefined ? -Infinity : Date.parse(right));

/** Every slug either copy has decided on. */
function decidedSlugs(...sides: Decisions[]): string[] {
  return [...new Set(sides.flatMap(side => [...Object.keys(side.updated), ...Object.keys(side.picks),
    ...Object.keys(side.notes), ...Object.keys(side.answers)]))].sort();
}

/** The copy whose decision on `slug` wins: newer `updated` time, then, on a tie, the JSON that sorts last. */
function winnerFor(slug: string, left: Decisions, right: Decisions): Decisions {
  if (later(right.updated[slug], left.updated[slug])) return right;
  if (later(left.updated[slug], right.updated[slug])) return left;
  const value = (side: Decisions) => JSON.stringify([side.picks[slug], side.notes[slug], side.answers[slug]]);
  return value(right) > value(left) ? right : left;
}

function copySlug(target: Decisions, source: Decisions, slug: string): void {
  for (const field of ["picks", "notes", "answers", "updated"] as const) {
    const value = source[field][slug];
    if (value !== undefined) target[field][slug] = value;
  }
}

/**
 * One login's decisions from two machines, merged per slug: for each slug the copy
 * with the newer `updated` time wins whole (pick, note and answer together). Ties
 * resolve the same way on both machines.
 */
export function mergeDecisions(left: Decisions, right: Decisions): Decisions {
  const [older, newer] = later(right.updatedAt, left.updatedAt) ? [left, right] : [right, left];
  const name = newer.name ?? older.name;
  const merged: Decisions = { ...emptyDecisions(newer.login, name), updatedAt: newer.updatedAt };
  for (const slug of decidedSlugs(left, right)) copySlug(merged, winnerFor(slug, left, right), slug);
  return merged;
}

export type Decision =
  | { kind: "finding"; slug: string; pick: string; note?: string }
  | { kind: "question"; slug: string; answer: string };

export class DecisionRefused extends Error {}

/** Check one decision against the latest round's review. */
export function checkDecision(review: Review, decision: Decision): void {
  if (decision.kind === "finding") {
    const finding = review.findings.find(item => item.slug === decision.slug);
    if (!finding) throw new DecisionRefused(`The latest round has no finding ${JSON.stringify(decision.slug)}; see timber review show.`);
    const allowed = [...reservedPicks, ...(finding.alternatives ?? []).map(item => item.key)];
    if (!allowed.includes(decision.pick)) {
      throw new DecisionRefused(`Pick one of ${allowed.join(", ")} for finding ${JSON.stringify(decision.slug)}.`);
    }
    if (decision.pick === "other" && !decision.note?.trim()) throw new DecisionRefused("Picking other needs --note to say what to do instead.");
    if (decision.note !== undefined && !note.safeParse(decision.note).success) throw new DecisionRefused("The note must be 1 to 20,000 characters of text.");
    return;
  }
  if (!(review.questions ?? []).some(item => item.slug === decision.slug)) {
    throw new DecisionRefused(`The latest round has no question ${JSON.stringify(decision.slug)}; see timber review show.`);
  }
  if (!note.safeParse(decision.answer).success) throw new DecisionRefused("The answer must be 1 to 20,000 characters of text.");
}

/** A new copy of `current` with one decision recorded at `at`. A finding's note is replaced, or cleared when none is given. */
export function applyDecision(current: Decisions, decision: Decision, at: string): Decisions {
  const next: Decisions = structuredClone(current);
  if (decision.kind === "finding") {
    next.picks[decision.slug] = decision.pick;
    if (decision.note === undefined) delete next.notes[decision.slug];
    else next.notes[decision.slug] = decision.note.trim();
  } else next.answers[decision.slug] = decision.answer.trim();
  next.updated[decision.slug] = at;
  if (later(at, next.updatedAt)) next.updatedAt = at;
  return next;
}
