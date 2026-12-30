import { expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, toNamespacedPath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execa } from "execa";
import { archiveArenaAttempt } from "../src/arena/archive";
import { discardFingerprint } from "../src/git/cleanup-discard";
import { listWorktrees } from "../src/git/worktrees";
import { createWorktree } from "../src/git/create-worktree";
import { resolveBase } from "../src/git/branches";
import { discoverRepository } from "../src/git/repository";
import { readBaseAssociation, writeBaseAssociation } from "../src/git/base-metadata";
import { privateDirectory, assertPrivateStorage } from "../src/platform/private-storage";
import { samePath } from "../src/platform/paths";
import { lstat } from "node:fs/promises";
import { launchAgent } from "../src/agent";
import { launchEditor } from "../src/editor";
import { readCredentialStore, withCredentialSave } from "../src/jira/credentials";
import type { RepositoryConfig } from "../src/types";
import { git, withRepository } from "./helpers/git";

const windows = test.skipIf(process.platform !== "win32");
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const config: RepositoryConfig = { baseBranch: null, remote: null, worktreeDir: null, editor: null, agent: null };

windows("native paths with spaces and Unicode preserve saved identity across separators", async () => {
  await withRepository(async (primary, directory) => {
    const repository = await discoverRepository(primary);
    const base = await resolveBase(repository, config, "trunk");
    const tree = await createWorktree(repository, { kind: "new", branch: "native/topic", base },
      { ...config, worktreeDir: join(directory, "Équipe worktrees") });
    await writeBaseAssociation(repository, tree, base.ref);
    const alias = { ...tree, path: tree.path.replaceAll("\\", "/") };
    expect(await readBaseAssociation(repository, alias)).toEqual({ kind: "assigned", ref: base.ref });
    expect(await git(tree.path, "rev-parse", "HEAD")).toBe(base.commit);
  });
});

windows("case-only branch collisions and reserved paths preserve refs and files", async () => {
  await withRepository(async (primary, directory) => {
    await git(primary, "branch", "Topic");
    const repository = await discoverRepository(primary);
    const base = await resolveBase(repository, config, "trunk");
    const refs = await git(primary, "show-ref");
    const inventory = await git(primary, "worktree", "list", "--porcelain");
    await expect(createWorktree(repository, { kind: "new", branch: "topic", base }, config)).rejects.toThrow();
    await expect(createWorktree(repository, { kind: "new", branch: "CON", base }, config)).rejects.toThrow();
    const root = join(directory, "destinations"); await mkdir(root);
    await mkdir(join(root, "Already-Here")); await writeFile(join(root, "Already-Here", "keep.txt"), "preserve");
    await expect(createWorktree(repository, { kind: "new", branch: "already-here", base }, { ...config, worktreeDir: root })).rejects.toThrow();
    expect(await readFile(join(root, "Already-Here", "keep.txt"), "utf8")).toBe("preserve");
    expect(await git(primary, "show-ref")).toBe(refs);
    expect(await git(primary, "worktree", "list", "--porcelain")).toBe(inventory);
  });
});

windows("native hook failure and cleanup refusal retain files, refs and registration", async () => {
  await withRepository(async (primary, directory) => {
    const env = { CI: "true", XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state") };
    const cli = (...args: string[]) => execa(process.execPath, ["--no-env-file", entry, ...args], { cwd: primary, env, reject: false, timeout: 30_000 });
    await writeFile(join(primary, ".timber.toml"), 'base_branch = "trunk"\n[hooks]\npost_create = ["printf preserved > retained.txt; exit 23"]\n');
    const failed = await cli("new", "hook-failure", "--no-agent", "--no-editor");
    expect(failed.exitCode).toBe(1); expect(failed.stderr).toContain("exit code 23");
    const tree = join(directory, "primary repo-worktrees", "hook-failure");
    const refs = await git(primary, "show-ref");
    const inventory = await git(primary, "worktree", "list", "--porcelain");
    expect((await cli("done", "hook-failure")).exitCode).toBe(1);
    expect(await readFile(join(tree, "retained.txt"), "utf8")).toBe("preserved");
    expect(await git(primary, "show-ref")).toBe(refs);
    expect(await git(primary, "worktree", "list", "--porcelain")).toBe(inventory);
  });
}, 60_000);

windows("new Windows private directories have an account-owned private ACL", async () => {
  await withRepository(async (_primary, directory) => {
    const path = join(directory, "private Équipe");
    await privateDirectory(path);
    await assertPrivateStorage(path, await lstat(path), true);
  });
}, 30_000);

windows("private storage ignores incompatible inherited PowerShell modules", async () => {
  await withRepository(async (_primary, directory) => {
    const modules = join(directory, "foreign modules");
    const security = join(modules, "Microsoft.PowerShell.Security");
    await mkdir(security, { recursive: true });
    // Model the PowerShell 7 module found by Windows PowerShell in hosted CI.
    await writeFile(join(security, "Microsoft.PowerShell.Security.psd1"),
      "@{ ModuleVersion = '7.0'; RootModule = 'foreign.dll'; CmdletsToExport = @('Get-Acl', 'Set-Acl') }");
    await writeFile(join(security, "foreign.dll"), "Incompatible inherited module");
    const fixture = join(directory, "private-storage.ts");
    const source = pathToFileURL(fileURLToPath(new URL("../src/platform/private-storage.ts", import.meta.url))).href;
    const path = join(directory, "private metadata");
    await writeFile(fixture, `import { privateDirectory } from ${JSON.stringify(source)};\nawait privateDirectory(${JSON.stringify(path)});\n`);
    const result = await execa(process.execPath, ["--no-env-file", fixture], {
      env: { PSModulePath: `${modules};${join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "Modules")}` }, reject: false,
    });
    expect(result.exitCode).toBe(0);
    await writeFile(join(path, "retained.txt"), "preserve");
    await assertPrivateStorage(path, await lstat(path), true);
    expect(await readFile(join(path, "retained.txt"), "utf8")).toBe("preserve");
  });
}, 30_000);

windows("broadened Windows ACLs are refused without deleting stored files", async () => {
  await withRepository(async (_primary, directory) => {
    const path = join(directory, "private metadata");
    await privateDirectory(path);
    const sentinel = join(path, "retained.txt");
    await writeFile(sentinel, "preserve");
    await execa("icacls.exe", [path, "/grant", "*S-1-1-0:(OI)(CI)R"], { stdin: "ignore" });
    await expect(assertPrivateStorage(path, await lstat(path), true)).rejects.toThrow();
    expect(await readFile(sentinel, "utf8")).toBe("preserve");
  });
}, 30_000);

windows("Windows saved credentials use a private ACL and retain the synthetic pair on reread", async () => {
  await withRepository(async (_primary, directory) => {
    const env = { XDG_CONFIG_HOME: join(directory, "user-config") };
    const store = await readCredentialStore(env);
    const jira = { siteUrl: "https://example.atlassian.net" };
    const pair = { email: "fixture@example.invalid", token: "SYNTHETIC_WINDOWS_FIXTURE" };
    store.set(jira, pair);
    await withCredentialSave(store, async () => {});
    expect(await (await readCredentialStore(env)).get(jira)).toEqual(pair);
    await assertPrivateStorage(store.path, await lstat(store.path), false);
  });
}, 120_000);

windows("native PowerShell agent argv stays literal and startup failures preserve its worktree", async () => {
  await withRepository(async (primary, directory) => {
    const repository = await discoverRepository(primary);
    const base = await resolveBase(repository, config, "trunk");
    const tree = await createWorktree(repository, { kind: "new", branch: "native-launch", base }, config);
    const script = join(directory, "wrapper with spaces.ps1");
    const capture = join(directory, "capture.json");
    await writeFile(script, '$ErrorActionPreference = "Stop"\n@{ cwd = [Environment]::CurrentDirectory; args = @($args) } | ConvertTo-Json -Compress | Set-Content -LiteralPath $env:TIMBER_TEST_CAPTURE -Encoding UTF8\nexit 7\n');
    const command = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const args = ["space and Unicode é", "$HOME; literal", "apostrophe's", "back`tick"];
    const refs = await git(primary, "show-ref");
    const inventory = await git(primary, "worktree", "list", "--porcelain");
    const result = await launchAgent(tree, { command, args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...args] }, { TIMBER_TEST_CAPTURE: capture });
    expect(result).toMatchObject({ kind: "exited", exitCode: 7 });
    const recorded = JSON.parse((await readFile(capture, "utf8")).replace(/^\uFEFF/u, ""));
    expect(recorded.args).toEqual(args);
    expect(samePath(recorded.cwd, tree.path)).toBe(true);
    expect((await launchAgent(tree, { command: "missing-native-fixture.exe", args: [] })).kind).toBe("failed");
    expect((await launchAgent(tree, { command: "fixture.cmd", args: [] })).kind).toBe("failed");
    expect((await launchEditor(tree, { ...config, editor: { command: "missing-native-fixture.exe", args: [], enabled: true } }, false)).kind).toBe("failed");
    expect(await git(primary, "show-ref")).toBe(refs);
    expect(await git(primary, "worktree", "list", "--porcelain")).toBe(inventory);
    expect(await readFile(join(tree.path, "tracked.txt"), "utf8")).toBe("original\n");
  });
}, 60_000);

const longSegments = ["long", "a".repeat(80), "b".repeat(80), "c".repeat(80), "file.txt"];
const longRelative = longSegments.join("/");

/** A repository whose Git refuses long paths, whatever the runner's system configuration says. */
async function withShortPathGit(run: (primary: string, directory: string) => Promise<void>): Promise<void> {
  await withRepository(async (primary, directory) => {
    await git(primary, "config", "core.longpaths", "false");
    try { await run(primary, directory); }
    finally { await rm(toNamespacedPath(directory), { recursive: true, force: true }); }
  });
}

async function writeLongFile(tree: string, content: string): Promise<string> {
  const path = join(tree, ...longSegments);
  expect(path.length).toBeGreaterThan(260);
  await mkdir(toNamespacedPath(dirname(path)), { recursive: true });
  await writeFile(toNamespacedPath(path), content);
  return path;
}

async function longPathSettings(primary: string): Promise<string[]> {
  const read = async (scope: string) => (await execa("git", ["config", scope, "--get-all", "core.longpaths"],
    { cwd: primary, reject: false })).stdout;
  return [await read("--local"), await read("--global")];
}

/** Add a linked worktree holding one long untracked file, inspected as cleanup would see it. */
async function longUntrackedTree(primary: string, path: string, content: string) {
  await git(primary, "worktree", "add", "-b", "long-topic", path);
  const file = await writeLongFile(path, content);
  const repository = await discoverRepository(primary);
  const tree = (await listWorktrees(repository)).find(candidate => samePath(candidate.path, path))!;
  return { repository, tree, file };
}

windows("done removes a worktree holding ignored paths over 260 characters, and --keep-ignored still sees them", async () => {
  await withShortPathGit(async (primary, directory) => {
    const env = { CI: "true", XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state") };
    const cli = (...args: string[]) => execa(process.execPath, ["--no-env-file", entry, ...args], { cwd: primary, env, reject: false, timeout: 60_000 });
    await writeFile(join(primary, ".timber.toml"), 'base_branch = "trunk"\n');
    await writeFile(join(primary, ".git", "info", "exclude"), "long/\n");
    const tree = join(directory, "long-topic");
    await git(primary, "worktree", "add", "-b", "long-topic", tree);
    const file = await writeLongFile(tree, "ignored");
    const settings = await longPathSettings(primary);
    const refs = await git(primary, "show-ref");
    const inventory = await git(primary, "worktree", "list", "--porcelain");

    const kept = await cli("done", "long-topic", "--keep-ignored");
    expect(kept.exitCode).toBe(1);
    expect(kept.stderr).toContain("--keep-ignored preserves ignored files");
    expect(await readFile(toNamespacedPath(file), "utf8")).toBe("ignored");
    expect(await git(primary, "show-ref")).toBe(refs);
    expect(await git(primary, "worktree", "list", "--porcelain")).toBe(inventory);

    const done = await cli("done", "long-topic");
    expect(done.stderr).toBe("");
    expect(done.exitCode).toBe(0);
    await expect(lstat(tree)).rejects.toThrow();
    expect(await git(primary, "branch", "--list", "long-topic")).toBe("");
    expect(await git(primary, "worktree", "list", "--porcelain")).not.toContain("long-topic");
    expect(await longPathSettings(primary)).toEqual(settings);
  });
}, 120_000);

windows("cleanup reports long untracked files and binds discard permission to their contents", async () => {
  await withShortPathGit(async (primary, directory) => {
    const { tree, file } = await longUntrackedTree(primary, join(directory, "long-topic"), "before");
    expect(tree.status).toMatchObject({ kind: "known", untracked: [longRelative] });
    const fingerprint = await discardFingerprint(tree, true);
    await writeFile(toNamespacedPath(file), "edited");
    expect(await discardFingerprint(tree, true)).not.toBe(fingerprint);
  });
}, 60_000);

windows("arena archives keep untracked files over 260 characters", async () => {
  await withShortPathGit(async (primary, directory) => {
    const { repository, tree } = await longUntrackedTree(primary, join(directory, "long-topic"), "unsaved work");
    const archive = await archiveArenaAttempt(repository, tree, "long-arena", "a");
    expect(archive.snapshot).toBe(true);
    // cat-file, not show: show first stats the whole argument as a file name, which is too long here.
    expect(await git(primary, "cat-file", "blob", `${archive.commit}:${longRelative}`)).toBe("unsaved work");
  });
}, 60_000);
