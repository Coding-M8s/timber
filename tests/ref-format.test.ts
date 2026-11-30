import { expect, test } from "bun:test";
import { execa } from "execa";
import { isValidRefName } from "../src/git/ref-format";

const cases = [
  "refs/heads/main", "refs/remotes/origin/main", "refs/heads/feature/x-1", "refs/heads/界é🇺🇸",
  "refs/heads/a.b", "refs/heads/a@b", "refs/heads/a{b}", "refs/heads/@", "refs/heads/a-.lock-b", "refs/heads/lock",
  "refs/heads/a..b", "refs/heads/a.lock", "refs/heads/a.lock/b", "refs/heads/.hidden", "refs/heads/x/.hidden/y",
  "refs/heads/a@{b", "refs/heads/a.", "refs/heads/a/", "/refs/heads/a", "refs//heads/a", "refs/heads/a\\b",
  "refs/heads/a b", "refs/heads/a\tb", "refs/heads/a\u0001b", "refs/heads/a\u007fb", "refs/heads/a~b",
  "refs/heads/a^b", "refs/heads/a:b", "refs/heads/a?b", "refs/heads/a*b", "refs/heads/a[b", "refs/heads/a]b",
  "refs/heads/.", "refs/heads/..", "refs/heads/a/.", "refs", "@", "refs/heads/a.lock.lock", "refs/heads/.lock",
  "refs/heads/a/b.", "refs/heads/-a", "refs/heads/a b", "refs/heads/a\u0080b",
];

test("in-process ref checks agree with git check-ref-format", async () => {
  const disagreements: string[] = [];
  for (const ref of cases) {
    const checked = await execa("git", ["check-ref-format", ref], { reject: false, stdin: "ignore" });
    if ((checked.exitCode === 0) !== isValidRefName(ref)) disagreements.push(JSON.stringify(ref));
  }
  expect(disagreements).toEqual([]);
});
