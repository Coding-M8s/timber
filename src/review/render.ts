import { safeDiagnostic } from "../display";
import { slugsOf } from "./schema";
import type { Review } from "./schema";
import type { Decisions } from "./decisions";
import type { ReviewState, Round } from "./service";

/** Review text is untrusted: keep its line breaks as indented lines, escape every other control character. */
function clean(value: string, indent = ""): string {
  return value.split(/\r?\n/u).map(safeDiagnostic).join(`\n${indent}`);
}

function where(path: string | undefined, line?: number, endLine?: number): string {
  if (path === undefined) return "";
  return clean(path) + (line === undefined ? "" : `:${line}${endLine !== undefined && endLine !== line ? `-${endLine}` : ""}`);
}

/** The round `--round` names, or the latest. */
export function selectRound(state: ReviewState, wanted?: number): Round | null {
  if (wanted === undefined) return state.rounds.at(-1) ?? null;
  return state.rounds.find(round => round.number === wanted) ?? null;
}

export function renderReview(branch: string, remote: string, round: Round, total: number, review: Review): string {
  const lines: string[] = [];
  const push = (line = "") => lines.push(line);
  push(`Review of ${clean(branch)}, round ${round.number} of ${total} (shared through ${clean(remote)})`);
  push(`Verdict: ${review.verdict.state}: ${clean(review.verdict.text, "  ")}`);
  if (review.score) {
    push(`Score: ${review.score.value}/100`);
    for (const line of review.score.deductions) push(`  -${line.points} ${line.finding === undefined ? "" : `${line.finding}: `}${clean(line.reason, "    ")}`);
  }
  const target = review.target;
  push(`Target: ${clean(target.branch)} at ${target.commit.slice(0, 12)}, base ${clean(target.base)} (merge base ${target.mergeBase.slice(0, 12)}), `
    + `${target.diff.files} files, +${target.diff.additions} -${target.diff.deletions}`
    + (target.pullRequest ? `, pull request #${target.pullRequest.number} ${clean(target.pullRequest.url)}` : ""));
  push(`Reviewers: ${review.reviewers.map(item => clean(item.agent) + (item.model ? ` (${clean(item.model)})` : "")).join(", ")}; ran by ${clean(review.ranBy)}`);
  const section = (title: string, items: readonly string[]) => {
    if (!items.length) return;
    push();
    push(title);
    for (const item of items) push(item);
  };
  section("Findings", review.findings.map(item => [
    `  [${item.severity}] ${item.slug}: ${clean(item.label)}`,
    `    at ${where(item.path, item.line, item.endLine)}`,
    `    Problem: ${clean(item.problem, "      ")}`,
    ...(item.fix ? [`    Fix: ${clean(item.fix, "      ")}`] : []),
    ...(item.alternatives?.length ? [`    Alternatives: ${item.alternatives.map(entry => `${entry.key} (${clean(entry.label)})`).join(", ")}`] : []),
    ...(item.confidence !== undefined ? [`    Confidence: ${Math.round(item.confidence * 100)}%`] : []),
  ].join("\n")));
  section("Questions", (review.questions ?? []).map(item =>
    `  ${item.slug}${item.path ? ` (${where(item.path, item.line)})` : ""}: ${clean(item.text, "    ")}`));
  section("Requirements", (review.requirements ?? []).map(item => `  [${item.state}] ${clean(item.text, "    ")}`));
  section("Verification", (review.verification ?? []).map(item =>
    `  [${item.state}] ${clean(item.step, "    ")}${item.command ? `\n    $ ${clean(item.command, "      ")}` : ""}\n    ${clean(item.result, "    ")}`));
  section("Dismissed", (review.dismissed ?? []).map(item => `  ${clean(item.check, "    ")}: ${clean(item.reason, "    ")}`));
  section("Follow-ups", (review.followUps ?? []).map(item => `  ${clean(item, "    ")}`));
  section("Evidence", (review.evidence ?? []).map(item =>
    `  rounds/${round.number}/shots/${item.image}: ${clean(item.caption, "    ")}`));
  return lines.join("\n") + "\n";
}

/** Slugs a viewer decided that the latest round no longer has. */
export function orphaned(entry: Decisions, review: Review | null): string[] {
  if (review === null) return [];
  const slugs = slugsOf(review);
  const decided = new Set([...Object.keys(entry.picks), ...Object.keys(entry.notes), ...Object.keys(entry.answers)]);
  return [...decided].filter(slug => !slugs.has(slug)).sort();
}

function renderEntry(entry: Decisions, review: Review | null): string[] {
  const lines = [`${clean(entry.name ? `${entry.name} (${entry.login})` : entry.login)}, updated ${entry.updatedAt}`];
  const gone = new Set(orphaned(entry, review));
  const slugs = [...new Set([...Object.keys(entry.picks), ...Object.keys(entry.notes), ...Object.keys(entry.answers)])].sort();
  for (const slug of slugs) {
    const mark = gone.has(slug) ? " (not in the latest round)" : "";
    const pick = entry.picks[slug], answer = entry.answers[slug], note = entry.notes[slug];
    if (pick !== undefined) lines.push(`  ${slug}: ${pick}${mark}`);
    if (answer !== undefined) lines.push(`  ${slug}: answer${mark}: ${clean(answer, "    ")}`);
    if (note !== undefined) lines.push(`    note: ${clean(note, "      ")}`);
  }
  return lines;
}

export function renderDecisions(branch: string, decisions: readonly Decisions[], review: Review | null): string {
  if (!decisions.length) return `No decisions have been recorded for ${clean(branch)}.\n`;
  return decisions.flatMap(entry => renderEntry(entry, review)).join("\n") + "\n";
}
