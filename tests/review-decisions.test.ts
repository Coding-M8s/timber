import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { applyDecision, checkDecision, decisionsPath, DecisionRefused, emptyDecisions, mergeDecisions, parseDecisions } from "../src/review/decisions";
import { parseReview } from "../src/review/schema";

const review = parseReview(await readFile(new URL("../docs/review/example-review.json", import.meta.url), "utf8"));
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

test("one login on two machines merges per finding: the newer decision on each slug wins", () => {
  let laptop = emptyDecisions("Octocat");
  let desktop = emptyDecisions("octocat");
  laptop = applyDecision(laptop, { kind: "finding", slug: "push-moves-ref", pick: "fix" }, at(1));
  desktop = applyDecision(desktop, { kind: "finding", slug: "push-moves-ref", pick: "retry", note: "cheaper" }, at(2));
  // The laptop's file is newer overall, but its push-moves-ref decision is older.
  laptop = applyDecision(laptop, { kind: "finding", slug: "long-name", pick: "leave" }, at(3));
  desktop = applyDecision(desktop, { kind: "question", slug: "offline-mode", answer: "Keep it." }, at(0));
  const merged = mergeDecisions(laptop, desktop);
  expect(merged.picks).toEqual({ "push-moves-ref": "retry", "long-name": "leave" });
  expect(merged.notes).toEqual({ "push-moves-ref": "cheaper" });
  expect(merged.answers).toEqual({ "offline-mode": "Keep it." });
  expect(merged.updatedAt).toBe(at(3));
  expect(merged.login).toBe("Octocat");
  expect(mergeDecisions(desktop, laptop)).toEqual(merged);
});

test("a tie on one slug resolves the same way on both machines", () => {
  const left = applyDecision(emptyDecisions("a"), { kind: "finding", slug: "long-name", pick: "fix" }, at(1));
  const right = applyDecision(emptyDecisions("a"), { kind: "finding", slug: "long-name", pick: "leave" }, at(1));
  expect(mergeDecisions(left, right)).toEqual(mergeDecisions(right, left));
});

test("a pick without a note clears an earlier note", () => {
  const noted = applyDecision(emptyDecisions("a"), { kind: "finding", slug: "long-name", pick: "other", note: "rename" }, at(1));
  expect(applyDecision(noted, { kind: "finding", slug: "long-name", pick: "fix" }, at(2)).notes).toEqual({});
});

test("decisions are checked against the latest round", () => {
  const refused = (decision: Parameters<typeof checkDecision>[1]) => {
    try { checkDecision(review, decision); } catch (error) { if (error instanceof DecisionRefused) return error.message; throw error; }
    return null;
  };
  expect(refused({ kind: "finding", slug: "push-moves-ref", pick: "retry" })).toBeNull();
  expect(refused({ kind: "finding", slug: "long-name", pick: "retry" })).toBe('Pick one of fix, leave, other for finding "long-name".');
  expect(refused({ kind: "finding", slug: "long-name", pick: "other" })).toBe("Picking other needs --note to say what to do instead.");
  expect(refused({ kind: "finding", slug: "gone", pick: "fix" })).toContain('no finding "gone"');
  expect(refused({ kind: "question", slug: "push-moves-ref", answer: "x" })).toContain('no question "push-moves-ref"');
  expect(refused({ kind: "question", slug: "offline-mode", answer: "  " })).toBe("The answer must be 1 to 20,000 characters of text.");
});

test("a decisions file is read strictly, and its path ignores login case", () => {
  const file = applyDecision(emptyDecisions("OctoCat"), { kind: "finding", slug: "long-name", pick: "fix" }, at(1));
  expect(parseDecisions(JSON.stringify(file))).toEqual(file);
  expect(parseDecisions(JSON.stringify({ ...file, extra: 1 }))).toBeNull();
  expect(parseDecisions(JSON.stringify({ ...file, login: "../x" }))).toBeNull();
  expect(parseDecisions(JSON.stringify({ ...file, picks: { "long-name": "Bad Pick" } }))).toBeNull();
  expect(parseDecisions("not json")).toBeNull();
  expect(decisionsPath("OctoCat")).toBe("decisions/octocat.json");
});
