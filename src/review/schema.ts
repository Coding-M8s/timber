import { z } from "zod";
import { FormattedError } from "../display";

/** Finding and question slugs: stable names that decisions refer to across rounds. */
export const slugPattern = /^[a-z0-9][a-z0-9-]{0,63}$/u;
/** Alternative fix keys; `fix`, `leave` and `other` are reserved picks. */
export const keyPattern = /^[a-z0-9][a-z0-9-]{0,31}$/u;
export const reservedPicks = ["fix", "leave", "other"] as const;
/** Evidence image file names, as stored under rounds/<n>/shots/. */
export const shotNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(?:png|jpe?g|webp|gif)$/u;

const text = (max: number) => z.string().trim().min(1).max(max);
const short = text(200);
const long = text(20_000);
const count = z.number().int().min(0);
const lineNumber = z.number().int().min(1);
const objectId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u, "expected a full 40 or 64 character lowercase commit ID");

const slug = z.string().regex(slugPattern, "expected a slug of lowercase letters, digits and hyphens, at most 64 characters");

const finding = z.object({
  slug,
  label: short,
  severity: z.enum(["blocking", "issue", "nit", "thought"]),
  path: text(1000),
  line: lineNumber.optional(),
  endLine: lineNumber.optional(),
  problem: long,
  fix: long.optional(),
  alternatives: z.array(z.object({
    key: z.string().regex(keyPattern, "expected a key of lowercase letters, digits and hyphens, at most 32 characters"),
    label: short,
  }).strict()).max(10).optional(),
  confidence: z.number().min(0).max(1).optional(),
}).strict();

const question = z.object({
  slug,
  path: text(1000).optional(),
  line: lineNumber.optional(),
  text: long,
}).strict();

/** Review document version 1, as `timber review publish` accepts it. */
const reviewSchema = z.object({
  version: z.literal(1),
  verdict: z.object({ state: z.enum(["ready", "caveats", "changes", "blocked"]), text: long }).strict(),
  score: z.object({
    value: z.number().int().min(0).max(100),
    deductions: z.array(z.object({ points: z.number().int().min(1).max(100), reason: long, finding: slug.optional() }).strict()).max(100),
  }).strict().optional(),
  target: z.object({
    branch: text(255),
    commit: objectId,
    base: text(255),
    mergeBase: objectId,
    diff: z.object({ files: count, additions: count, deletions: count }).strict(),
    pullRequest: z.object({ number: z.number().int().min(1), url: z.url({ protocol: /^https$/u }) }).strict().nullable().optional(),
  }).strict(),
  reviewers: z.array(z.object({ agent: short, model: short.optional() }).strict()).min(1).max(20),
  ranBy: short,
  findings: z.array(finding).max(500),
  questions: z.array(question).max(200).optional(),
  requirements: z.array(z.object({ text: long, state: z.enum(["met", "partial", "unmet", "unknown"]) }).strict()).max(200).optional(),
  verification: z.array(z.object({
    step: long, command: long.optional(), result: long, state: z.enum(["passed", "failed", "skipped"]),
  }).strict()).max(200).optional(),
  dismissed: z.array(z.object({ check: long, reason: long }).strict()).max(200).optional(),
  followUps: z.array(long).max(200).optional(),
  evidence: z.array(z.object({
    image: z.string().regex(shotNamePattern, "expected a file name ending in .png, .jpg, .jpeg, .webp or .gif"),
    caption: long,
  }).strict()).max(50).optional(),
}).strict();

export type Review = z.infer<typeof reviewSchema>;

/** Its lines are layout, so the CLI keeps them and escapes other controls. */
export class ReviewInvalid extends FormattedError {
  constructor(readonly problems: readonly string[]) {
    super(`The review document is not valid:\n${problems.map(line => `  ${line}`).join("\n")}`);
  }
}

const maxProblems = 20;

function where(path: readonly PropertyKey[]): string {
  let out = "";
  for (const part of path) out += typeof part === "number" ? `[${part}]` : `${out ? "." : ""}${String(part)}`;
  return out || "(document)";
}

/** Rules a JSON schema cannot state: unique slugs, line ranges, reserved and unique keys, deductions naming a finding. */
function crossChecks(review: Review): string[] {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  const claim = (slug: string, at: string) => {
    const first = seen.get(slug);
    if (first === undefined) seen.set(slug, at);
    else problems.push(`${at}.slug: ${JSON.stringify(slug)} is already used by ${first}; slugs must be unique across findings and questions`);
  };
  review.findings.forEach((item, index) => {
    const at = `findings[${index}]`;
    claim(item.slug, at);
    if (item.endLine !== undefined && (item.line === undefined || item.endLine < item.line)) {
      problems.push(`${at}.endLine: needs line, and must not be before it`);
    }
    const keys = new Set<string>();
    item.alternatives?.forEach((alternative, position) => {
      if ((reservedPicks as readonly string[]).includes(alternative.key)) {
        problems.push(`${at}.alternatives[${position}].key: ${JSON.stringify(alternative.key)} is reserved; fix, leave and other are always offered`);
      } else if (keys.has(alternative.key)) problems.push(`${at}.alternatives[${position}].key: ${JSON.stringify(alternative.key)} is repeated`);
      keys.add(alternative.key);
    });
  });
  review.questions?.forEach((item, index) => claim(item.slug, `questions[${index}]`));
  const findings = new Set(review.findings.map(item => item.slug));
  review.score?.deductions.forEach((item, index) => {
    if (item.finding !== undefined && !findings.has(item.finding)) {
      problems.push(`score.deductions[${index}].finding: ${JSON.stringify(item.finding)} is not the slug of a finding in this review`);
    }
  });
  const images = new Set<string>();
  review.evidence?.forEach((item, index) => {
    if (images.has(item.image)) problems.push(`evidence[${index}].image: ${JSON.stringify(item.image)} is repeated`);
    images.add(item.image);
  });
  return problems;
}

/** Strict parse of one review document's text. Throws ReviewInvalid naming each problem by its path. */
export function parseReview(source: string): Review {
  let value: unknown;
  try { value = JSON.parse(source); } catch { throw new ReviewInvalid(["(document): not valid JSON"]); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ReviewInvalid(["(document): expected a JSON object"]);
  const version = (value as { version?: unknown }).version;
  if (typeof version === "number" && Number.isInteger(version) && version > 1) {
    throw new ReviewInvalid([`version: ${version} was written by a newer Timber; this Timber reads version 1. Update Timber.`]);
  }
  if (version !== 1) throw new ReviewInvalid(["version: expected 1"]);
  const parsed = reviewSchema.safeParse(value);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(issue => `${where(issue.path)}: ${issue.message}`);
    throw new ReviewInvalid(problems.length > maxProblems ? [...problems.slice(0, maxProblems), `and ${problems.length - maxProblems} more`] : problems);
  }
  const problems = crossChecks(parsed.data);
  if (problems.length) throw new ReviewInvalid(problems.slice(0, maxProblems));
  return parsed.data;
}

/** Every finding and question slug of a review. */
export function slugsOf(review: Review): Set<string> {
  return new Set([...review.findings.map(item => item.slug), ...(review.questions ?? []).map(item => item.slug)]);
}

/** The JSON Schema of review version 1; cross-field rules in `crossChecks` are Timber's own. */
export function reviewJsonSchema(): unknown {
  return z.toJSONSchema(reviewSchema, { target: "draft-2020-12" });
}
