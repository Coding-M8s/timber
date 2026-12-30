import { expect, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { SHELL_DIRECTORY_VARIABLE as variable } from "../src/shell-init/directory";
import { git, withRepository } from "./helpers/git";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const terminal = fileURLToPath(new URL("./helpers/pty-runner.py", import.meta.url));
const posix = process.platform !== "win32";
let serial = 0;

async function pty(cwd: string, directory: string, args: string[], env: Record<string, string>, extra: Record<string, unknown> = {}) {
  const payload = join(directory, `pty-${serial++}.json`);
  await writeFile(payload, JSON.stringify({ cwd, command: [process.execPath, entry, ...args], timeout: 15, ...extra,
    env: { SHELL: "/bin/bash", ...env } }));
  const result = await execa("python3", ["-B", terminal, payload], { timeout: 30_000 });
  return JSON.parse(result.stdout) as { exitCode: number; output: string };
}

const plain = (cwd: string, args: string[], env: Record<string, string>) =>
  execa(process.execPath, [entry, ...args], { cwd, env, reject: false, stdin: "ignore" });

async function emptyFile(directory: string): Promise<string> {
  const path = join(directory, `directory-${serial++}`);
  await writeFile(path, "", { mode: 0o600 });
  return path;
}

test("open and new write the worktree's path, also without a terminal, and failures write nothing", async () => {
  await withRepository(async (primary, directory) => {
    await git(primary, "branch", "feature");
    for (const [args, name] of [[["open", "feature"], "feature"], [["open", "feature"], "feature"], [["new", "fresh", "--base", "trunk"], "fresh"]] as const) {
      const file = await emptyFile(directory);
      const result = await plain(primary, [...args], { [variable]: file });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).not.toContain("shell-init");
      expect((await readFile(file, "utf8")).replaceAll("\\", "/")).toBe(join(directory, "primary repo-worktrees", name).replaceAll("\\", "/"));
    }
    for (const args of [["open", "missing"], ["new", "fresh", "--base", "trunk"], ["ls"], ["open", "feature", "--no-editor", "--no-agent", "--result-file", join(directory, "result.json")]]) {
      const file = await emptyFile(directory);
      await plain(primary, args, { [variable]: file });
      expect(await readFile(file, "utf8")).toBe("");
    }
  });
});

test.skipIf(!posix)("only an empty regular file is written, and a refusal keeps the command's success", async () => {
  await withRepository(async (primary, directory) => {
    await git(primary, "branch", "feature");
    const mine = join(directory, "mine");
    await writeFile(mine, "keep me\n");
    const link = join(directory, "link");
    await symlink(await emptyFile(directory), link);
    for (const file of [mine, link, join(directory, "gone")]) {
      const result = await plain(primary, ["open", "feature"], { [variable]: file });
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain("warning: Could not move the terminal into the worktree");
    }
    expect(await readFile(mine, "utf8")).toBe("keep me\n");
    expect(await readFile(link, "utf8")).toBe("");
    expect(await Bun.file(join(directory, "gone")).exists()).toBe(false);
  });
});

test.skipIf(!posix)("hooks, the editor and the agent do not inherit the setting", async () => {
  await withRepository(async (primary, directory) => {
    const dump = join(directory, "dump");
    await writeFile(dump, `#!/bin/sh\nenv > "${directory}/$1.part"\nmv "${directory}/$1.part" "${directory}/$1.env"\n`, { mode: 0o755 });
    await writeFile(join(primary, ".timber.toml"), [
      'base_branch = "trunk"', "[hooks]", `post_create = ['"${dump}" hook']`,
      "[editor]", "enabled = true", `command = ${JSON.stringify(dump)}`, 'args = ["editor"]',
      "[agent]", "enabled = true", `command = ${JSON.stringify(dump)}`, 'args = ["agent"]',
    ].join("\n"));
    const file = await emptyFile(directory);
    const result = await pty(primary, directory, ["new", "feature"], { [variable]: file });
    expect(result.exitCode, result.output).toBe(0);
    for (const name of ["hook", "editor", "agent"]) {
      // The editor is detached, so it may still be writing.
      for (let tries = 0; tries < 100 && !await Bun.file(join(directory, `${name}.env`)).exists(); tries++) await Bun.sleep(50);
      const env = await readFile(join(directory, `${name}.env`), "utf8");
      expect(env).toContain("PATH=");
      expect(env).not.toContain(variable);
    }
    expect(await readFile(file, "utf8")).toBe(join(directory, "primary repo-worktrees", "feature"));
  });
});

test.skipIf(!posix)("a worktree handed to the Timber app keeps the terminal in place, and one that stays here moves it", async () => {
  await withRepository(async (primary, directory) => {
    await git(primary, "branch", "feature");
    const folder = join(directory, "handoff");
    await mkdir(folder);
    await chmod(folder, 0o700);
    for (const args of [["new", "fresh", "--base", "trunk"], ["open", "feature"]]) {
      const file = await emptyFile(directory);
      const handed = await pty(primary, directory, args, { TIMBER_APP_HANDOFF: folder, [variable]: file });
      expect(handed.output).toContain("in the Timber app");
      expect(await readFile(file, "utf8")).toBe("");
      expect((await pty(primary, directory, ["open", "missing"], { TIMBER_APP_HANDOFF: folder })).output).not.toContain("shell-init");
    }
    expect(await readdir(folder)).toHaveLength(2);
    const file = await emptyFile(directory);
    expect((await pty(primary, directory, ["open", "feature"], { TIMBER_APP_HANDOFF: folder, [variable]: file })).exitCode).toBe(0);
    expect(await readFile(file, "utf8")).toBe(join(directory, "primary repo-worktrees", "feature"));
  });
}, 60_000);

test.skipIf(!posix)("cancelling a choice succeeds and keeps the terminal in place", async () => {
  await withRepository(async (primary, directory) => {
    for (const branch of ["ENG-1-first", "ENG-1-second"]) await git(primary, "branch", branch);
    const file = await emptyFile(directory);
    const result = await pty(primary, directory, ["open", "ENG-1"], { [variable]: file }, { sendAt: "to cancel:", input: "q\n" });
    expect(result.output).toContain("Cancelled.");
    expect(result.exitCode).toBe(0);
    expect(await readFile(file, "utf8")).toBe("");
  });
});

test.skipIf(!posix)("without the function, a terminal is told how to turn it on", async () => {
  await withRepository(async (primary, directory) => {
    await git(primary, "branch", "feature");
    const tree = join(directory, "primary repo-worktrees", "feature");
    const hint = 'eval "$(timber shell-init bash)"';
    expect((await pty(primary, directory, ["open", "feature"], {})).output).toContain(hint);
    expect((await pty(primary, directory, ["new", "fresh", "--base", "trunk"], {})).output).toContain(hint);
    // Already there, or the function is loaded but wants no path.
    expect((await pty(tree, directory, ["open", "feature"], {})).output).not.toContain("shell-init");
    expect((await pty(primary, directory, ["open", "feature"], { [variable]: "none" })).output).not.toContain("shell-init");
    expect((await plain(primary, ["open", "feature"], {})).stderr).not.toContain("shell-init");
  });
}, 60_000);

test("shell-init writes no first-use marker and prints no advice", async () => {
  await withRepository(async (primary, directory) => {
    const state = join(directory, "state");
    const result = await plain(primary, ["shell-init", "bash"], { XDG_STATE_HOME: state });
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(await Bun.file(join(state, "timber/setup-hint-shown")).exists()).toBe(false);
  });
});
