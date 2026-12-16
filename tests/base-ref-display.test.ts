import { expect, test } from "bun:test";
import { baseRefDisplay, safeDisplay } from "../src/display";

const remotes = [{ name: "origin" }, { name: "upstream" }];

test("local and remote bases show their short names", () => {
  expect(baseRefDisplay("refs/heads/main", remotes)).toBe("main");
  expect(baseRefDisplay("refs/heads/feature/epic", remotes)).toBe("feature/epic");
  expect(baseRefDisplay("refs/remotes/origin/main", remotes)).toBe("origin/main");
  expect(baseRefDisplay("refs/remotes/upstream/release/1.0", remotes)).toBe("upstream/release/1.0");
  expect(baseRefDisplay("refs/heads/main", [])).toBe("main");
});

test("a local name that could be misread keeps its full ref", () => {
  expect(baseRefDisplay("refs/heads/origin/main", remotes)).toBe("refs/heads/origin/main");
  expect(baseRefDisplay("refs/heads/upstream/main", remotes)).toBe("refs/heads/upstream/main");
  expect(baseRefDisplay("refs/heads/refs/heads/main", remotes)).toBe("refs/heads/refs/heads/main");
  expect(baseRefDisplay("refs/heads/refs/remotes/origin/main", remotes)).toBe("refs/heads/refs/remotes/origin/main");
  expect(baseRefDisplay("refs/heads/abc1234", remotes)).toBe("refs/heads/abc1234");
  expect(baseRefDisplay(`refs/heads/${"a".repeat(40)}`, remotes)).toBe(`refs/heads/${"a".repeat(40)}`);
  // Only a remote name and a slash makes a name ambiguous; neither alone does.
  expect(baseRefDisplay("refs/heads/origin", remotes)).toBe("origin");
  expect(baseRefDisplay("refs/heads/originals/main", remotes)).toBe("originals/main");
  expect(baseRefDisplay("refs/heads/abc123", remotes)).toBe("abc123");
  expect(baseRefDisplay("refs/heads/cafe-babe1", remotes)).toBe("cafe-babe1");
});

test("a remote ref whose remote is no longer configured keeps its full ref", () => {
  expect(baseRefDisplay("refs/remotes/gone/main", remotes)).toBe("refs/remotes/gone/main");
  expect(baseRefDisplay("refs/remotes/origin/main", [])).toBe("refs/remotes/origin/main");
});

test("other values, such as commit hashes, are unchanged", () => {
  const hash = "0123456789abcdef0123456789abcdef01234567";
  expect(baseRefDisplay(hash, remotes)).toBe(hash);
  expect(baseRefDisplay("refs/tags/v1", remotes)).toBe("refs/tags/v1");
});

test("shortening comes before terminal escaping", () => {
  expect(safeDisplay(baseRefDisplay("refs/heads/a\u001b[2Jb", remotes))).toBe("\"a\\u001b[2Jb\"");
});
