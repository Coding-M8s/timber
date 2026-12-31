import { expect, test } from "bun:test";
import { execa } from "execa";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { version } from "../package.json";
import { runCli } from "../src/cli";
import { posixTest } from "./helpers/platform";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
/** The parser and its help in this process: no handler, repository or child process is involved. */
async function cli(...args: string[]) {
  let stdout = "", stderr = "";
  const exitCode = await runCli(args, { context: { cwd: tmpdir(), io: {
    stdout: text => { stdout += text; }, stderr: text => { stderr += text; } } } });
  return { exitCode, stdout, stderr };
}
const spawned = (...args: string[]) => execa(process.execPath, [entry, ...args], {
  reject: false, timeout: 30_000, env: { CI: "true" },
});

test("version works outside a repository and matches package metadata", async () => {
  const result = await execa(process.execPath, [entry, "--version"], {
    cwd: tmpdir(), reject: false, timeout: 30_000,
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(version);
  expect(result.stderr).toBe("");
});

test("help succeeds on stdout and describes all implemented commands", async () => {
  const result = await cli("--help");
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("Usage: timber");
  for (const name of ["new", "open", "ls", "done"]) expect(result.stdout).toContain(name);
  expect(result.stdout).not.toContain("placeholder");
  expect(result.stdout).toContain("Open an existing branch or worktree");
});

test("no arguments displays help without waiting for input", async () => {
  const result = await spawned();
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("Usage: timber");
  expect(result.stderr).toBe("");
});

test("done help describes safe cleanup and explicit preservation options", async () => {
  const result = await cli("done", "--help");
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("Remove a linked worktree");
  expect(result.stdout).toContain("Published or integrated");
  expect(result.stdout).toContain("confirmed deleted upstream");
  expect(result.stdout).toContain("default No");
  expect(result.stdout).toContain("--keep-ignored");
  expect(result.stdout).toContain("--keep-branch");
  expect(result.stdout).toContain("Retain the local branch");
  expect(result.stdout).toContain("--discard-ignored");
  expect(result.stdout).not.toContain("--force");
  expect(result.stdout).not.toContain("placeholder");
});

test("done and review help say which review refs done keeps and deletes", async () => {
  const done = await cli("done", "--help");
  expect(done.exitCode).toBe(0);
  expect(done.stdout).toContain("--delete-review");
  expect(done.stdout).toContain("--keep-review");
  expect(done.stdout).toContain("was opened by you,");
  expect(done.stdout).toContain("delete_review_after_merge = false keeps it");
  expect(done.stdout).toContain("also deletes its local review refs");
  expect(done.stdout).toContain("--keep-branch keeps them");
  const review = await cli("review", "--help");
  expect(review.exitCode).toBe(0);
  expect(review.stdout).toContain("timber done deletes the branch's local review refs");
  expect(review.stdout).toContain("timber review delete deletes one branch's review for everyone");
  const remove = await cli("review", "delete", "--help");
  expect(remove.stdout).toContain("--yes");
  expect(remove.stdout).toContain("only when the signed-in GitHub login or Bitbucket account opened the pull request");
  expect((await cli("review", "list", "--help")).stdout).toContain("--json");
});

test("done refuses --keep-review with --delete-review", async () => {
  const result = await cli("done", "feature", "--keep-review", "--delete-review");
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("Cannot combine --keep-review and --delete-review");
});

test("done refuses --keep-branch with --delete-review", async () => {
  const result = await cli("done", "feature", "--keep-branch", "--delete-review");
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("Cannot combine --keep-branch and --delete-review");
});

test("new help describes implemented command and supported options", async () => {
  const result = await cli("new", "--help");
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("Create a worktree");
  expect(result.stdout).toContain("--base <ref>");
  expect(result.stdout).toContain("--no-editor");
  expect(result.stdout).toContain("--editor");
  expect(result.stdout).toContain("default tracker issue");
  expect(result.stdout).toContain("<branch...>");
  expect(result.stdout).toContain("sentence");
  expect(result.stdout).not.toContain("placeholder");
});

test("ls help describes a real read-only worktree command", async () => {
  const result = await cli("ls", "--help");
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("List this repository's worktrees");
  expect(result.stdout).not.toContain("placeholder");
});

test("publish help names the one forced push and keeps agents from choosing it", async () => {
  const result = await cli("publish", "--help");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("--force-with-lease <commit>");
  expect(result.stdout).toContain("Never force-pushes, except with --force-with-lease=<commit>");
  expect(result.stdout).toContain("Agents: use it only when the person asks for it.");
});

test("open help describes the implemented existing-target behavior", async () => {
  const result = await cli("open", "--help");
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("Open an existing branch or worktree; a worktree it creates saves a base");
  expect(result.stdout).toContain("--base <ref>");
  expect(result.stdout).toContain("timber base --set <ref>");
  expect(result.stdout).not.toContain("interactively");
  expect(result.stdout).toContain("--no-editor");
  expect(result.stdout).toContain("--editor");
  expect(result.stdout).not.toContain("placeholder");
});

for (const args of [
  ["new"], ["open"], ["done"], ["unknown"], ["ls", "extra"],
  ["done", "feature", "--force"],
  ["new", "feature", "--base"], ["ls", "--unknown"],
]) {
  test(`invalid invocation fails on stderr: ${args.join(" ")}`, async () => {
    const result = await cli(...args);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error:");
    expect(result.stderr).not.toContain("not implemented");
  });
}

test("the installed entry point reports an invalid command on stderr", async () => {
  const result = await spawned("unknown");
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("error:");
});

posixTest("fileName")("unhandled command failures render control characters safely", async () => {
  const directory = await mkdtemp(join(tmpdir(), "timber-cli-"));
  try {
    const cwd = join(directory, "outside \u001b[2J\nrow\u009b");
    await mkdir(cwd);
    const result = await execa(process.execPath, [entry, "ls"], { cwd, reject: false, timeout: 30_000, env: { CI: "true" } });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error:");
    expect(result.stderr).toContain("outside \\u001b[2J\\nrow\\u009b");
    expect(result.stderr.slice(0, -1)).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("new help documents explicit provider selectors and the common closed option", async () => {
  const result = await cli("new", "--help");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("linear:<KEY>");
  expect(result.stdout).toContain("closed or completed GitHub, Linear, or Jira");
});

test("skills get prints the shipped guide and refuses an unknown topic", async () => {
  const guide = await spawned("skills", "get", "timber");
  expect(guide.exitCode).toBe(0);
  expect(guide.stdout).toStartWith("# Timber guide for coding agents");
  expect(guide.stderr).toBe("");
  const unknown = await spawned("skills", "get", "nope");
  expect(unknown.exitCode).toBe(1);
  expect(unknown.stdout).toBe("");
  expect(unknown.stderr).toContain("Unknown topic nope. Topics: timber, review.");
  const review = await spawned("skills", "get", "review", "--json");
  expect(review.exitCode).toBe(0);
  expect(JSON.parse(review.stdout)).toMatchObject({ schemaVersion: 1, topic: "review" });
  expect(JSON.parse(review.stdout).markdown).toStartWith("# Timber review guide for coding agents");
  const moded = await execa(process.execPath, [entry, "skills", "get", "review"], {
    reject: false, timeout: 30_000, env: { CI: "true", TIMBER_AGENT_REVIEWS: "on", TIMBER_REVIEW_PUBLISH: "auto" },
  });
  expect(moded.exitCode).toBe(0);
  expect(moded.stdout).toContain("- Write every review of a branch or pull request as a Timber review");
  expect(moded.stdout).toContain("- When you write a Timber review, publish it without asking");
});
