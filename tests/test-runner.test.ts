import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import { filesForOs, importGraph, isTestFile, namedFiles, relatedFiles, repositoryRoot as root, sharedLimit, skipReason, withinBudget } from "../scripts/test-selection";
import { coverage, platformFiles, smokeFiles } from "./platforms";

const listed = await execa("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root });
const files = new Set(listed.stdout.split("\0").filter(Boolean));
const tests = [...files].filter(isTestFile);
const matching = (pattern: string) => [...files].filter(file => new Bun.Glob(pattern).match(file));
const related = (...changed: string[]) => relatedFiles(root, changed, files, "linux");

test("every entry in tests/platforms.ts names files that exist", () => {
  for (const file of [...Object.keys(platformFiles), ...smokeFiles]) expect(tests).toContain(file);
  for (const [pattern, sources] of Object.entries(coverage)) {
    expect([pattern, matching(pattern).filter(isTestFile).length > 0]).toEqual([pattern, true]);
    for (const source of sources) expect([source, matching(source).length > 0]).toEqual([source, true]);
  }
});

test("a test file that imports no code says what it covers, so a change there can select it", () => {
  const graph = importGraph(root, files);
  const covered = new Set(Object.keys(coverage).flatMap(matching));
  const silent = tests.filter(file => !(graph.get(file) ?? []).some(path => !path.startsWith("tests/")) && !covered.has(file));
  expect(silent).toEqual([]);
});

test("a change selects its own tests, the nearest tests and the tests that reach it through the CLI", () => {
  expect(related("tests/columns.test.ts").files).toEqual(["tests/columns.test.ts"]);
  expect(related("src/git/cleanup.ts").files).toEqual(expect.arrayContaining(
    ["tests/cleanup-worktree.test.ts", "tests/done-preservation.integration.test.ts"]));
  expect(related("src/index.ts").files).toContain("tests/cli.test.ts");
  expect(related("install.sh").files).toContain("tests/install.test.ts");
  expect(related("tests/fixtures/orca-stub.py").files.length).toBeGreaterThan(0);
  expect(related("docs/guide.md", "tests/gone.test.ts").files).toEqual([]);
});

test("a file that very many tests use selects the smoke tests and is reported", () => {
  const { files: selected, shared } = related("tests/helpers/git.ts");
  expect(selected).toEqual([...smokeFiles].sort());
  expect(shared).toHaveLength(1);
  expect(shared[0]!.tests).toBeGreaterThan(sharedLimit);
});

test("a name that finds nothing is an error and never widens the run", () => {
  for (const name of ["", " ", ".", "tests", "tests/nope.test.ts", "tests/helpers/git.ts"]) {
    expect(() => namedFiles([name], files, "linux")).toThrow("No test file matches");
  }
  expect(namedFiles(["tests\\columns.test.ts", "./tests/columns.test.ts"], files, "win32").files).toEqual(["tests/columns.test.ts"]);
  expect(namedFiles(["tests/done-*.integration.test.ts"], files, "linux").files.length).toBeGreaterThan(3);
});

test("a default run keeps changed tests, adds quick ones first, and names what it leaves to CI", () => {
  const times = { "tests/a.test.ts": 9_000, "tests/b.test.ts": 1_000, "tests/c.test.ts": 2_000 };
  const all = [...Object.keys(times), "tests/new.test.ts"];
  expect(withinBudget(all, ["tests/a.test.ts"], times, 12_000))
    .toEqual({ files: ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts"], left: ["tests/new.test.ts"] });
  expect(withinBudget(["tests/a.test.ts"], [], times, 1)).toEqual({ files: ["tests/a.test.ts"], left: [] });
});

test("a file meant for another OS is left out, and naming it says why", () => {
  for (const [file, { os, reason }] of Object.entries(platformFiles)) {
    expect(reason.trim()).not.toBe("");
    for (const system of ["linux", "darwin", "win32"] as const) {
      expect(filesForOs(files, system).includes(file)).toBe(os.includes(system));
      if (os.includes(system)) continue;
      expect(skipReason(file, system)).toBe(reason);
      expect(namedFiles([file], files, system)).toEqual({ files: [], skipped: [file] });
    }
  }
});

test("plain bun test stops at once and names the right command, also inside tests/", async () => {
  // Without a worker number the nested run is a plain one; with ours it would stop this worker.
  for (const cwd of [root, join(root, "tests")]) {
    const result = await execa(process.execPath, ["test", "columns.test.ts"], { cwd, reject: false, env: { TIMBER_TEST_RUN: "", BUN_TEST_WORKER_ID: undefined, JEST_WORKER_ID: undefined }, timeout: 20_000 });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("bun run test ");
    expect(result.stderr).not.toContain(" pass");
  }
});

test("workflows start tests only through the runner", () => {
  for (const file of matching(".github/workflows/*.yml")) {
    expect(readFileSync(join(root, file), "utf8")).not.toMatch(/\bbun test\b/u);
  }
});
