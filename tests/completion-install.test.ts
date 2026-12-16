import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completionFiles, completionStartupLine, installCompletions } from "../src/completion/install";
import { completionScript } from "../src/completion/shells";

async function withHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "timber completion install "));
  try { await run(home); } finally { await rm(home, { recursive: true, force: true }); }
}

async function install(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = "linux") {
  let stdout = ""; let stderr = "";
  await installCompletions({ stdout: text => { stdout += text; }, stderr: text => { stderr += text; } }, env, platform);
  return { stdout, stderr };
}

test("the Bash script stays byte-for-byte the same", () => {
  expect(createHash("sha256").update(completionScript("bash")!).digest("hex"))
    .toBe("a8f4ef6f9b86265da918885e5963d24c22f8ba22c02d3429a4c1b846dd0f1157");
});

test("the Zsh script starts with its compdef tag", () => {
  expect(completionScript("zsh")!.split("\n")[0]).toBe("#compdef timber");
});

test("installing writes every shell's script, prints its line and leaves startup files alone", async () => {
  await withHome(async home => {
    const startup = [".bashrc", ".zshrc", ".config/fish/config.fish"].map(name => join(home, name));
    await mkdir(join(home, ".config/fish"), { recursive: true });
    for (const path of startup) await writeFile(path, "# mine\n");
    const result = await install({ HOME: home });
    expect(result.stderr).toBe("");
    const directory = join(home, ".local/share/timber");
    expect(completionFiles({ HOME: home }).map(file => file.path))
      .toEqual(["completion.bash", "_timber", "completion.fish"].map(name => join(directory, name)));
    for (const { shell, path } of completionFiles({ HOME: home })) {
      expect(await readFile(path, "utf8")).toBe(completionScript(shell)!);
      expect(result.stdout).toContain(completionStartupLine(shell, path));
    }
    for (const path of startup) expect(await readFile(path, "utf8")).toBe("# mine\n");
    expect((await readdir(directory)).sort()).toEqual(["_timber", "completion.bash", "completion.fish"]);
    expect((await readdir(home)).sort()).toEqual([".bashrc", ".config", ".local", ".zshrc"]);
  });
});

test("installing again updates an old file and honors XDG_DATA_HOME", async () => {
  await withHome(async home => {
    const env = { HOME: home, XDG_DATA_HOME: join(home, "data") };
    await mkdir(join(home, "data/timber"), { recursive: true });
    await writeFile(join(home, "data/timber/_timber"), "old script\n");
    await install(env);
    const path = join(home, "data/timber/_timber");
    expect(await readFile(path, "utf8")).toBe(completionScript("zsh")!);
    const before = (await stat(path)).ino;
    await install(env);
    expect((await stat(path)).ino).toBe(before);
  });
});

test("a symlinked destination is kept with a warning while the other files are written", async () => {
  await withHome(async home => {
    const directory = join(home, ".local/share/timber");
    const target = join(home, "target");
    await mkdir(directory, { recursive: true });
    await writeFile(target, "mine\n");
    await symlink(target, join(directory, "_timber"));
    const result = await install({ HOME: home });
    expect(result.stderr).toContain("could not write zsh completion");
    expect(result.stdout).not.toContain("_timber");
    expect(result.stdout).toContain("completion.bash");
    expect(await readFile(target, "utf8")).toBe("mine\n");
  });
});

test("an unwritable data directory only warns", async () => {
  await withHome(async home => {
    await writeFile(join(home, "data"), "a file, not a directory\n");
    const result = await install({ HOME: home, XDG_DATA_HOME: join(home, "data") });
    expect(result.stdout).toBe("");
    expect(result.stderr.match(/^warning: could not write/gmu)).toHaveLength(3);
  });
});

test("Windows writes nothing", async () => {
  await withHome(async home => {
    expect(await install({ HOME: home }, "win32")).toEqual({ stdout: "", stderr: "" });
    expect(await readdir(home)).toEqual([]);
  });
});
