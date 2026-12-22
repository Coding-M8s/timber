import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { parseReview, ReviewInvalid, reviewJsonSchema } from "../src/review/schema";

const docs = new URL("../docs/review/", import.meta.url);
const example = async () => JSON.parse(await readFile(new URL("example-review.json", docs), "utf8"));

function problems(value: unknown): readonly string[] {
  try {
    parseReview(typeof value === "string" ? value : JSON.stringify(value));
  } catch (error) {
    if (error instanceof ReviewInvalid) return error.problems;
    throw error;
  }
  throw new Error("expected the document to be refused");
}

test("the documented example is a valid review", async () => {
  const review = parseReview(await readFile(new URL("example-review.json", docs), "utf8"));
  expect(review.findings.map(item => item.slug)).toEqual(["push-moves-ref", "missing-push-test", "long-name"]);
});

test("the checked-in JSON schema matches the validator", async () => {
  expect(JSON.parse(await readFile(new URL("review-v1.schema.json", docs), "utf8"))).toEqual(reviewJsonSchema());
});

test("each problem is named by its path in the document", async () => {
  const review = await example();
  review.findings[1].severity = "major";
  review.findings[2].extra = true;
  delete review.verdict.text;
  const found = problems(review);
  expect(found.some(line => line.startsWith("findings[1].severity: "))).toBe(true);
  expect(found.some(line => line.startsWith("findings[2]: ") && line.includes("extra"))).toBe(true);
  expect(found.some(line => line.startsWith("verdict.text: "))).toBe(true);
});

test("version, JSON and shape are checked first", async () => {
  expect(problems("{nope")).toEqual(["(document): not valid JSON"]);
  expect(problems([])).toEqual(["(document): expected a JSON object"]);
  expect(problems({ ...(await example()), version: 2 })[0]).toContain("written by a newer Timber");
  expect(problems({ ...(await example()), version: "1" })).toEqual(["version: expected 1"]);
});

test("rules beyond the JSON schema: unique slugs, reserved keys, line ranges, evidence names", async () => {
  const review = await example();
  review.questions[0].slug = "long-name";
  review.findings[0].alternatives = [{ key: "leave", label: "x" }, { key: "a", label: "y" }, { key: "a", label: "z" }];
  review.findings[1].endLine = 3;
  review.evidence.push({ ...review.evidence[0] });
  const found = problems(review);
  expect(found).toContain('questions[0].slug: "long-name" is already used by findings[2]; slugs must be unique across findings and questions');
  expect(found).toContain('findings[0].alternatives[0].key: "leave" is reserved; fix, leave and other are always offered');
  expect(found).toContain('findings[0].alternatives[2].key: "a" is repeated');
  expect(found).toContain("findings[1].endLine: needs line, and must not be before it");
  expect(found).toContain('evidence[1].image: "sync-output.png" is repeated');
});

test("a bad slug or commit ID gets a readable message", async () => {
  const review = await example();
  review.findings[0].slug = "Bad Slug";
  review.target.commit = "abc";
  const found = problems(review);
  expect(found).toContain("findings[0].slug: expected a slug of lowercase letters, digits and hyphens, at most 64 characters");
  expect(found).toContain("target.commit: expected a full 40 or 64 character lowercase commit ID");
});

test("the error message lists every problem on its own line", async () => {
  const review = await example();
  review.verdict.state = "maybe";
  expect(() => parseReview(JSON.stringify(review))).toThrow(/^The review document is not valid:\n {2}verdict\.state: /u);
});

test("a deduction may name its finding; several may name the same one, and none has to", async () => {
  const review = await example();
  review.score.deductions = [
    { points: 10, reason: "a", finding: "push-moves-ref" },
    { points: 5, reason: "b", finding: "push-moves-ref" },
    { points: 7, reason: "An unmet requirement." },
  ];
  expect(parseReview(JSON.stringify(review)).score?.deductions).toEqual(review.score.deductions);
  for (const line of review.score.deductions) delete line.finding;
  expect(parseReview(JSON.stringify(review)).score?.deductions).toEqual(review.score.deductions);
});

test("a deduction naming anything but a finding of the same document is refused", async () => {
  const review = await example();
  review.score.deductions = [
    { points: 15, reason: "a", finding: "push-moves-ref" },
    { points: 5, reason: "b", finding: "gone" },
    { points: 2, reason: "c", finding: "offline-mode" },
  ];
  expect(problems(review)).toEqual([
    'score.deductions[1].finding: "gone" is not the slug of a finding in this review',
    'score.deductions[2].finding: "offline-mode" is not the slug of a finding in this review',
  ]);
  review.score.deductions = [{ points: 22, reason: "a", finding: "Bad Slug" }];
  expect(problems(review)).toEqual(["score.deductions[0].finding: expected a slug of lowercase letters, digits and hyphens, at most 64 characters"]);
});
