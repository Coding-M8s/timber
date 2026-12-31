import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execa } from "execa";
import { gitCommand, unwrappedGit } from "../src/platform/git-command";

const windows = test.skipIf(process.platform !== "win32");

test.skipIf(process.platform === "win32")("Git keeps its plain program name outside Windows", () => {
  expect(gitCommand({ PATH: "/nowhere" })).toBe("git");
});

windows("Windows spawns the first git.exe on PATH by its full path", async () => {
  const resolved = gitCommand();
  expect(resolved).toMatch(/^[a-z]:\\.*\\git\.exe$/iu);
  expect((await execa(resolved, ["--version"])).stdout).toStartWith("git version");
});

windows("Windows skips git scripts and extensionless files, and falls back to plain git", async () => {
  const directory = await mkdtemp(join(tmpdir(), "timber git command "));
  try {
    const scripts = join(directory, "scripts"); const first = join(directory, "first"); const second = join(directory, "second");
    for (const folder of [scripts, first, second]) await mkdir(folder);
    await writeFile(join(scripts, "git"), ""); await writeFile(join(scripts, "git.cmd"), "@echo off\n");
    await writeFile(join(first, "git.exe"), ""); await writeFile(join(second, "git.exe"), "");
    expect(gitCommand({ PATH: `${scripts};${first};${second}` })).toBe(join(first, "git.exe"));
    expect(gitCommand({ PATH: `${second};${first}` })).toBe(join(second, "git.exe"));
    expect(gitCommand({ PATH: scripts })).toBe("git");
    expect(gitCommand({ PATH: "" })).toBe("git");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/** Empty executable files at the given paths under a new folder, in a standard or other Git layout. */
async function layout(files: readonly string[], run: (root: string) => Promise<void> | void): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "timber git layout "));
  try {
    for (const file of files) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), "", { mode: 0o755 });
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test.each(["ucrt64", "mingw64", "clangarm64", "mingw32"])("the %s git.exe behind Git's cmd wrapper replaces it", async system => {
  await layout(["cmd/git.exe", `${system}/bin/git.exe`], root => {
    const wrapper = join(root, "cmd", "git.exe");
    expect(unwrappedGit(wrapper, {})).toBe(join(root, system, "bin", "git.exe"));
    expect(unwrappedGit(wrapper, { MSYSTEM: "" })).toBe(join(root, system, "bin", "git.exe"));
    // The real git.exe leaves PATH alone once MSYSTEM is set, so the wrapper stays.
    expect(unwrappedGit(wrapper, { MSYSTEM: "MINGW64" })).toBe(wrapper);
  });
});

test("an install with both ucrt64 and the deprecated mingw64 path uses ucrt64", async () => {
  await layout(["cmd/git.exe", "mingw64/bin/git.exe", "ucrt64/bin/git.exe"], root => {
    expect(unwrappedGit(join(root, "cmd", "git.exe"), {})).toBe(join(root, "ucrt64", "bin", "git.exe"));
  });
});

test.each([
  ["a shim", ["shims/git.exe", "mingw64/bin/git.exe"]],
  ["a bin folder", ["bin/git.exe", "mingw64/bin/git.exe"]],
  ["no real git.exe beside it", ["cmd/git.exe"]],
])("another layout keeps the git.exe PATH gives: %s", async (_name, files) => {
  await layout(files, root => {
    const found = join(root, files[0]!);
    expect(unwrappedGit(found, {})).toBe(found);
  });
});

windows("Windows spawns the real git.exe for a standard install, and plain git with no Git", async () => {
  await layout(["cmd/git.exe", "mingw64/bin/git.exe"], root => {
    expect(gitCommand({ PATH: join(root, "cmd") })).toBe(join(root, "mingw64", "bin", "git.exe"));
    expect(gitCommand({ PATH: join(root, "cmd"), MSYSTEM: "MINGW64" })).toBe(join(root, "cmd", "git.exe"));
    expect(gitCommand({ PATH: join(root, "empty") })).toBe("git");
  });
});

windows("the installed real git.exe finds SSH, the credential manager and HOME without the wrapper", async () => {
  // <root>\<system>\libexec\git-core, where <system> is ucrt64 or mingw64 by Git's version.
  const system = resolve((await execa("git", ["--exec-path"])).stdout, "..", "..");
  const root = dirname(system);
  const git = gitCommand({ PATH: join(root, "cmd") });
  expect(git).toBe(join(system, "bin", "git.exe"));
  const env: Record<string, string> = { PATH: `${join(root, "cmd")};${process.env.SystemRoot}\\System32` };
  for (const name of ["SystemRoot", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "TEMP", "TMP"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  const probe = await execa(git, ["-c", 'alias.probe=!command -v ssh && command -v git-credential-manager && test -n "$HOME"', "probe"],
    { env, extendEnv: false });
  expect(probe.stdout.split("\n")[0]).toEndWith("/ssh");
});
