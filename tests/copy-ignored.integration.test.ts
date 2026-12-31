import { expect, spyOn, test } from "bun:test";
import { chmod, lstat, mkdir, open, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";
import { draftConfig } from "../src/app-config/settings";
import { botWorkflowDigest } from "../src/bots/check";
import { createNewHandler } from "../src/commands/new";
import { effectiveConfigValues, loadRepositoryConfig, parseConfigSource, resolveConfig } from "../src/config";
import type { ConfigFile } from "../src/config";
import { copyIgnoredFiles } from "../src/copy-ignored";
import { resolveBase } from "../src/git/branches";
import { createWorktree } from "../src/git/create-worktree";
import { discoverRepository } from "../src/git/repository";
import { listWorktrees } from "../src/git/worktrees";
import type { CommandContext } from "../src/services";
import { sectionStatus } from "../src/setup/hub";
import { editSetupSection } from "../src/setup/questions";
import type { SetupPrompt, SetupTarget } from "../src/setup/types";
import { createServiceDouble, repositoryFixture } from "./helpers/services";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const cli = (cwd: string, ...args: string[]) => execa(process.execPath, [entry, ...args], {
  cwd, reject: false, timeout: 30_000, env: { CI: "true" },
});
const exists = (path: string) => lstat(path).then(() => true, () => false);
const windows = process.platform === "win32";
const SECRET = "SECRET-VALUE-9c1f";

const worktreeOf = (directory: string, branch: string) => join(directory, "primary repo-worktrees", branch);

async function write(root: string, name: string, content = `${SECRET}\n`) {
  await mkdir(join(root, name, ".."), { recursive: true });
  await writeFile(join(root, name), content);
}

const commit = (cwd: string, message: string) =>
  git(cwd, "-c", "user.name=Timber Test", "-c", "user.email=test@example.invalid", "commit", "-qm", message);

async function configure(primary: string, files: readonly string[], extra = "", enabled = true) {
  await writeFile(join(primary, ".timber.toml"),
    `base_branch = "trunk"\n[copy_ignored]\nenabled = ${enabled}\nfiles = ${JSON.stringify(files)}\n${extra}`);
}

const hooks = (...steps: string[]) => `[hooks]\npost_create = ${JSON.stringify(steps)}\n`;

/** A primary checkout that ignores the usual secret files, on every branch. */
async function withCopyRepository(run: (primary: string, directory: string) => Promise<void>) {
  await withRepository(async (primary, directory) => {
    await write(primary, ".gitignore", ".env\n.env.local\nsecrets/\nlinked\nnested/\n");
    await git(primary, "add", ".gitignore");
    await commit(primary, "ignore");
    await write(primary, ".env");
    await run(primary, directory);
  });
}

test("copies nothing unless enabled", async () => {
  await withCopyRepository(async (primary, directory) => {
    await configure(primary, [".env"], "", false);
    const result = await cli(primary, "new", "off");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain(".env");
    expect(await exists(join(worktreeOf(directory, "off"), ".env"))).toBe(false);
  });
});

test("new copies matching ignored files, keeps permissions, and prints names but no contents", async () => {
  await withCopyRepository(async (primary, directory) => {
    await write(primary, "apps/web/.env.local");
    await write(primary, "apps/api/.env.local");
    await write(primary, "secrets/deep/key");
    await write(primary, "other/.env.local");
    await write(primary, "untracked.txt");
    await write(primary, "nested/inner/.env.local");
    await git(join(primary, "nested"), "init", "-q");
    if (!windows) {
      await chmod(join(primary, ".env"), 0o600);
      await chmod(join(primary, "secrets"), 0o700);
    }
    await configure(primary, [".env", "apps/*/.env.local", "secrets", "untracked.txt", "tracked.txt", "nested/**", "absent"]);
    const result = await cli(primary, "new", "copy");
    expect(result.exitCode).toBe(0);
    const target = worktreeOf(directory, "copy");
    for (const name of [".env", "apps/web/.env.local", "apps/api/.env.local", "secrets/deep/key"]) {
      expect(await readFile(join(target, name), "utf8")).toBe(`${SECRET}\n`);
      expect(result.stdout).toContain(`Copied ignored file ${name}`);
    }
    for (const name of ["other/.env.local", "untracked.txt", "nested/inner/.env.local"]) {
      expect(await exists(join(target, name))).toBe(false);
    }
    for (const pattern of ["untracked.txt", "tracked.txt", "nested/**", "absent"]) {
      expect(result.stdout).toContain(`No ignored file matches ${pattern}`);
    }
    expect(result.stdout + result.stderr).not.toContain(SECRET);
    expect(await git(target, "status", "--porcelain")).toBe("");
    if (!windows) {
      expect((await lstat(join(target, ".env"))).mode & 0o777).toBe(0o600);
      expect((await lstat(join(target, "secrets"))).mode & 0o777).toBe(0o700);
    }
  });
});

test("open copies when it creates a worktree, never overwrites, and --setup copies what is missing", async () => {
  await withCopyRepository(async (primary, directory) => {
    await write(primary, ".env.local");
    await git(primary, "branch", "existing");
    await configure(primary, [".env", ".env.local"]);
    const target = worktreeOf(directory, "existing");
    expect((await cli(primary, "open", "existing", "--no-setup")).exitCode).toBe(0);
    expect(await exists(join(target, ".env.local"))).toBe(true);
    await writeFile(join(target, ".env"), "mine\n");
    await unlink(join(target, ".env.local"));
    expect((await cli(primary, "open", "existing")).exitCode).toBe(0);
    expect(await exists(join(target, ".env.local"))).toBe(false);
    const setup = await cli(primary, "open", "existing", "--setup");
    expect(setup.exitCode).toBe(0);
    expect(await exists(join(target, ".env.local"))).toBe(true);
    expect(await readFile(join(target, ".env"), "utf8")).toBe("mine\n");
    expect(setup.stdout).not.toContain("Copied ignored file .env\n");
  });
});

test("skips a file the new branch does not ignore", async () => {
  await withRepository(async (primary, directory) => {
    // Only the primary checkout ignores it, through an uncommitted .gitignore change.
    await write(primary, ".gitignore", ".env\n.npmrc\n");
    await write(primary, ".npmrc");
    await configure(primary, [".npmrc"]);
    const result = await cli(primary, "new", "unignored");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("Not copied: .npmrc (Git does not ignore it in this worktree)");
    expect(await exists(join(worktreeOf(directory, "unignored"), ".npmrc"))).toBe(false);
  });
});

test.skipIf(windows)("does not read through links or write through a link the branch tracks", async () => {
  await withCopyRepository(async (primary, directory) => {
    const outside = join(directory, "outside");
    await write(outside, "private");
    await symlink(join(outside, "private"), join(primary, "linked"));
    // The branch tracks `apps` as a link out of the repository; the primary has a real folder there.
    await git(primary, "switch", "-q", "-c", "trap");
    await symlink(outside, join(primary, "apps"));
    await git(primary, "add", "apps");
    await commit(primary, "link");
    await git(primary, "switch", "-q", "trunk");
    await write(primary, "apps/.env.local");
    await configure(primary, ["linked", "apps/.env.local"]);
    const result = await cli(primary, "open", "trap");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(`Not copied: linked (it is a link or inside one)`);
    expect(result.stderr).toContain(`Not copied: apps/.env.local (a folder on its path is a link or a file in this worktree)`);
    expect(await exists(join(worktreeOf(directory, "trap"), "linked"))).toBe(false);
    expect(await exists(join(outside, ".env.local"))).toBe(false);
  });
});

test.skipIf(windows || process.getuid?.() === 0)("a failed copy keeps the worktree, stops setup, and says how to retry", async () => {
  await withCopyRepository(async (primary, directory) => {
    await write(primary, ".env.local");
    await chmod(join(primary, ".env"), 0o000);
    await configure(primary, [".env", ".env.local"], `${hooks("touch hook-ran")}[workflows.review]\n`);
    const target = worktreeOf(directory, "broken");
    const result = await cli(primary, "new", "broken", "--workflow", "review");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`Could not copy ignored files: .env (EACCES).`);
    expect(result.stderr).toContain("The worktree was kept");
    expect(result.stderr).toContain(`timber open --setup --workflow review -- '${target}'`);
    expect(await exists(join(target, ".env"))).toBe(false);
    expect(await exists(join(target, ".env.local"))).toBe(true);
    expect(await exists(join(target, "hook-ran"))).toBe(false);
    await chmod(join(primary, ".env"), 0o600);
    expect((await cli(primary, "open", target, "--setup")).exitCode).toBe(0);
    expect(await readFile(join(target, ".env"), "utf8")).toBe(`${SECRET}\n`);
  });
});

test("a copy cut short leaves no partial file for the retry to keep", async () => {
  await withCopyRepository(async (primary, directory) => {
    await git(primary, "worktree", "add", "-q", "-b", "full", worktreeOf(directory, "full"));
    await configure(primary, [".env"]);
    const repository = await discoverRepository(primary);
    const target = worktreeOf(directory, "full");
    const worktree = (await listWorktrees(repository)).find(tree => tree.branch === "full")!;
    const config = await loadRepositoryConfig(repository, {});
    const io = { stdout: () => {}, stderr: () => {} };
    // A write that fails part way, as on a full disk.
    const probe = await open(join(primary, ".env"), "r");
    const handles = Object.getPrototypeOf(probe) as typeof probe;
    await probe.close();
    const full = spyOn(handles, "write").mockRejectedValue(Object.assign(new Error("full"), { code: "ENOSPC" }));
    try {
      await expect(copyIgnoredFiles(repository, worktree, config, io)).rejects.toThrow("Could not copy ignored files: .env (ENOSPC).");
    } finally {
      full.mockRestore();
    }
    expect(await exists(join(target, ".env"))).toBe(false);
    await copyIgnoredFiles(repository, worktree, config, io);
    expect(await readFile(join(target, ".env"), "utf8")).toBe(`${SECRET}\n`);
  });
});

for (const [name, hook, expected] of [
  ["copies it", 'cp "$TIMBER_REPO/.env" .env && echo FROM_HOOK >> .env', `${SECRET}\nFROM_HOOK\n`],
  ["copies it only if missing", "test -e .env || echo FROM_HOOK > .env", `${SECRET}\n`],
  ["appends to it", "echo EXTRA=1 >> .env", `${SECRET}\nEXTRA=1\n`],
] as const) {
  test(`with a hook that ${name}, one file remains with the hook's version`, async () => {
    await withCopyRepository(async (primary, directory) => {
      await configure(primary, [".env"], hooks(hook));
      const result = await cli(primary, "new", "hooked");
      expect(result.exitCode).toBe(0);
      expect(await readFile(join(worktreeOf(directory, "hooked"), ".env"), "utf8")).toBe(expected);
    });
  });
}

test("with a hook that links it, the failure names the file and the copy stays", async () => {
  await withCopyRepository(async (primary, directory) => {
    await configure(primary, [".env"], hooks('ln -s "$TIMBER_REPO/.env" .env'));
    const result = await cli(primary, "new", "linking");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(".env");
    expect(result.stderr).toContain("post_create step 1 failed");
    const copied = join(worktreeOf(directory, "linking"), ".env");
    expect((await lstat(copied)).isFile()).toBe(true);
    expect(await readFile(join(primary, ".env"), "utf8")).toBe(`${SECRET}\n`);
  });
});

test("repository patterns that leave the repository or name Git's folder are refused", async () => {
  for (const pattern of ["/etc/passwd", "../up", "apps/../../up", ".", "./.env", ".git/config", "C:/x", "a\\b", " "]) {
    const source = `[copy_ignored]\nenabled = true\nfiles = [${JSON.stringify(pattern)}]\n`;
    expect(() => parseConfigSource(source, "test")).toThrow("copy_ignored.files.0 is invalid");
  }
  await withCopyRepository(async primary => {
    await configure(primary, ["../up"]);
    const result = await cli(primary, "new", "refused");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("copy_ignored.files.0 is invalid");
    expect(await git(primary, "branch", "--list", "refused")).toBe("");
  });
});

for (const launch of ["editor terminals", "the Timber app"] as const) {
  test(`new copies before handing the worktree to ${launch}`, async () => {
    await withCopyRepository(async (primary, directory) => {
      await configure(primary, [".env"]);
      let seen: string | undefined;
      const look = async (path: string) => { seen = await readFile(join(path, ".env"), "utf8"); };
      const handler = createNewHandler(createServiceDouble({
        discoverRepository, resolveBase, createWorktree,
        loadConfig: async repository => ({ ...await loadRepositoryConfig(repository, {}),
          ...(launch === "editor terminals"
            ? { editor: { command: "code", args: [], enabled: true, integration: "vscode" as const } } : {}) }),
        launchEditorTerminals: async ({ worktree }) => { await look(worktree.path); },
        launchEditor: async () => ({ kind: "skipped" }),
      }));
      const context: CommandContext = { cwd: primary, io: { stdout: () => {}, stderr: () => {} },
        ...(launch === "the Timber app" ? { appHandoff: { setupInApp: true,
          handOff: async record => { await look(record.worktree.path); } } } : {}) };
      await handler("handed", {}, context);
      expect(seen).toBe(`${SECRET}\n`);
      expect(await exists(worktreeOf(directory, "handed"))).toBe(true);
    });
  });
}

const scopes = (global: ConfigFile, local: ConfigFile) => ({
  global: { path: "/global/config.toml", source: null, values: global },
  local: { path: "/repo/.timber.toml", source: null, values: local },
});

test("a repository inherits, replaces or turns off the machine list, and off keeps it", () => {
  const machine = parseConfigSource('[copy_ignored]\nenabled = true\nfiles = [".env"]', "global");
  const resolved = (local: ConfigFile) => resolveConfig(scopes(machine, local), "/repo").copyIgnored;
  expect(resolved({})).toEqual([".env"]);
  expect(resolved(parseConfigSource('[copy_ignored]\nenabled = true\nfiles = ["apps/*/.env.local", "certs/"]', "local")))
    .toEqual(["apps/*/.env.local", "certs/"]);
  expect(resolved({ copy_ignored: false })).toBeUndefined();
  const off = parseConfigSource('[copy_ignored]\nfiles = [".env"]', "local");
  expect(resolved(off)).toBeUndefined();
  expect(effectiveConfigValues(scopes(machine, off)).copy_ignored).toEqual({ enabled: false, files: [".env"] });
});

test("a bot approval covers the copied files, and is unchanged when copying is off", () => {
  const base = resolveConfig(scopes({}, {}), "/repo");
  const digest = (copyIgnored?: string[]) =>
    botWorkflowDigest({ ...base, ...(copyIgnored ? { copyIgnored } : {}) }, { workflow: null, watch: undefined } as never);
  const off = resolveConfig(scopes({}, { copy_ignored: { enabled: false, files: [".env"] } }), "/repo");
  expect(botWorkflowDigest(off, { workflow: null, watch: undefined } as never)).toBe(digest());
  expect(digest([".env"])).not.toBe(digest());
  expect(digest([".env", "key.pem"])).not.toBe(digest([".env"]));
});

test("an app draft keeps the table it leaves out and removes it with null", () => {
  const saved: ConfigFile = { copy_ignored: { enabled: true, files: [".env"] } };
  expect(draftConfig({}, saved).copy_ignored).toEqual({ enabled: true, files: [".env"] });
  expect("copy_ignored" in draftConfig({ copy_ignored: null }, saved)).toBe(false);
  expect(draftConfig({ copy_ignored: false }, saved).copy_ignored).toBe(false);
  expect(draftConfig({ copy_ignored: { enabled: false, files: ["a"] } }, saved).copy_ignored)
    .toEqual({ enabled: false, files: ["a"] });
});

function setupTarget(global: ConfigFile = {}): SetupTarget {
  const { local, global: machine } = scopes(global, {});
  return { scope: "repository", path: local.path, file: local, scopes: { local, global: machine },
    repository: repositoryFixture(), branches: [], tracked: false, exclude: null };
}

async function answer(file: ConfigFile, target: SetupTarget, ...answers: string[]) {
  const next = async () => {
    if (!answers.length) throw new Error("Unexpected question");
    return answers.shift()!;
  };
  const prompt = { select: next, text: next, confirm: async () => false, close() {} } as unknown as SetupPrompt;
  await editSetupSection("copy_ignored", file, target, prompt, { stdout: () => {}, stderr: () => {} }, async () => true);
  expect(answers).toEqual([]);
  return file;
}

test("setup asks for the switch and the list, and turning copying off keeps the list", async () => {
  const target = setupTarget();
  const file = await answer({}, target, "on", "../out", ".env", "add", "certs/key", "finish");
  expect(file.copy_ignored).toEqual({ enabled: true, files: [".env", "certs/key"] });
  expect(sectionStatus("copy_ignored", file, target)).toBe("on · 2 files");
  await answer(file, target, "off");
  expect(file.copy_ignored).toEqual({ enabled: false, files: [".env", "certs/key"] });
  expect(sectionStatus("copy_ignored", file, target)).toBe("off · 2 files");
  expect(await answer({}, target, "off")).toEqual({});

  const inherited = setupTarget({ copy_ignored: { enabled: true, files: [".env"] } });
  expect(sectionStatus("copy_ignored", {}, inherited)).toBe("on · 1 file · from machine defaults");
  expect(await answer({}, inherited, "keep")).toEqual({});
  expect(await answer({}, inherited, "on", ".env", "finish")).toEqual({});
  expect((await answer({}, inherited, "off")).copy_ignored).toEqual({ enabled: false, files: [".env"] });
  expect(await answer({ copy_ignored: false }, inherited, "inherit")).toEqual({});
});
