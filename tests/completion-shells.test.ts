import { expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { completionFiles, completionStartupLine, installCompletions } from "../src/completion/install";
import { git, withRepository } from "./helpers/git";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const ptyRunner = fileURLToPath(new URL("./helpers/pty-runner.py", import.meta.url));
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
type Shell = "bash" | "zsh" | "fish";
/** Skipped only on a developer machine: CI installs every shell, so a missing one must fail there. */
const missing = (shell: Shell) => Bun.which(shell) === null && !process.env.CI;

interface Fixture { primary: string; home: string; file: (shell: Shell) => string; line: (shell: Shell) => string }

/** A new home with the files timber setup writes, and a timber on PATH that records its arguments. */
async function withShells(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  await withRepository(async (primary, directory) => {
    await git(primary, "branch", "feature-xyz");
    const home = join(directory, "home's tree");
    await mkdir(join(home, "bin"), { recursive: true });
    await mkdir(join(home, ".config/fish"), { recursive: true });
    await writeFile(join(home, "bin/timber"), [
      "#!/bin/sh",
      'case "$1" in',
      `  __complete*) exec ${quote(process.execPath)} --no-env-file ${quote(entry)} "$@" ;;`,
      "esac",
      `printf '%s\\n' "$*" >> ${quote(join(home, "calls"))}`,
      "",
    ].join("\n"), { mode: 0o755 });
    const env = { HOME: home };
    await installCompletions({ stdout() {}, stderr: text => { throw new Error(text); } }, env, "linux");
    const file = (shell: Shell) => completionFiles(env).find(entry => entry.shell === shell)!.path;
    await run({ primary, home, file, line: shell => completionStartupLine(shell, file(shell)) });
  });
}

/** Start a new interactive shell whose startup file holds only these lines, then type the input. */
async function type(shell: Shell, startup: string[], input: string, { primary, home }: Fixture) {
  const prompt = shell === "fish" ? "function fish_prompt; printf 'AGENT_READY> '; end" : "PS1='AGENT_READY> '";
  const rc = { bash: ".bashrc", zsh: ".zshrc", fish: ".config/fish/config.fish" }[shell];
  await writeFile(join(home, rc), [...startup, prompt, ""].join("\n"));
  await rm(join(home, "calls"), { force: true });
  const payload = join(home, "pty.json");
  const command = { bash: ["bash", "--rcfile", join(home, rc), "-i"], zsh: ["zsh", "-d", "-i"], fish: ["fish", "-i"] }[shell];
  await writeFile(payload, JSON.stringify({
    command, cwd: primary, input: input + "exit\n", timeout: 20,
    env: { HOME: home, ZDOTDIR: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
      TERM: "xterm-256color", PATH: join(home, "bin") + ":" + process.env.PATH },
  }));
  const result = await execa("python3", [ptyRunner, payload], { timeout: 25_000 });
  const parsed: { exitCode: number; output: string } = JSON.parse(result.stdout);
  const calls = await readFile(join(home, "calls"), "utf8").catch(() => "");
  return { output: parsed.output, calls: calls.split("\n").filter(Boolean) };
}

// Several Tabs in one shell: the second one takes a different path through an autoloaded Zsh file.
const tabs = "timber un\t\ntimber open feat\t\ntimber un\t\n";
const completed = ["uninstall", "open feature-xyz", "uninstall"];
// -u: CI images have group-writable Zsh directories, which compinit otherwise stops to ask about.
const compinit = "autoload -Uz compinit; compinit -u -D";

for (const shell of ["bash", "zsh", "fish"] as const) {
  test.skipIf(missing(shell))(`a new ${shell} with the printed line completes commands and branches`, async () => {
    await withShells(async fixture => {
      const startup = shell === "zsh" ? [compinit, fixture.line(shell)] : [fixture.line(shell)];
      const result = await type(shell, startup, tabs, fixture);
      expect(result.calls, result.output).toEqual(completed);
    });
  }, 30_000);

  test.skipIf(missing(shell))(`Tab in a new ${shell} lists the commands and the branches`, async () => {
    await withShells(async fixture => {
      const startup = shell === "zsh" ? [compinit, fixture.line(shell)] : [fixture.line(shell)];
      // Bash lists matches on the second Tab; Zsh and Fish list them on the first.
      const tab = shell === "bash" ? "\t\t" : "\t";
      const commands = await type(shell, startup, `timber ${tab}\n`, fixture);
      for (const name of ["arena", "publish", "rebase"]) expect(commands.output).toContain(name);
      const branches = await type(shell, startup, `timber open ${tab}\n`, fixture);
      for (const name of ["feature-xyz", "trunk"]) expect(branches.output).toContain(name);
    });
  }, 60_000);

  test.skipIf(missing(shell))(`the printed ${shell} line is quiet once its file is removed`, async () => {
    await withShells(async fixture => {
      await rm(fixture.file(shell));
      const result = await type(shell, [fixture.line(shell)], "timber ran\n", fixture);
      expect(result.calls, result.output).toEqual(["ran"]);
      expect(result.output).not.toMatch(/no such file|not found/iu);
    });
  }, 30_000);
}

const zshCases: Record<string, (fixture: Fixture) => string[]> = {
  "sourced before compinit": fixture => [fixture.line("zsh"), compinit],
  "sourced twice before compinit with nounset": fixture => ["setopt nounset", fixture.line("zsh"), fixture.line("zsh"), compinit],
  "sourced before compinit with ksh_arrays and another hook": fixture =>
    [fixture.line("zsh"), compinit, "other_hook() { print HOOK_RAN; }", "precmd_functions+=(other_hook)", "setopt ksh_arrays"],
  "autoloaded from fpath": fixture => [`fpath=(${quote(join(fixture.file("zsh"), ".."))} $fpath)`, compinit],
  "sourced by relative path after compinit": fixture =>
    [compinit, `cd ${quote(join(fixture.file("zsh"), ".."))}; source _timber; cd ${quote(fixture.primary)}`],
};
for (const [name, startup] of Object.entries(zshCases)) {
  test.skipIf(missing("zsh"))(`Zsh completes when the script is ${name}`, async () => {
    await withShells(async fixture => {
      const result = await type("zsh", startup(fixture), tabs, fixture);
      expect(result.calls, result.output).toEqual(completed);
      if (name.includes("another hook")) expect(result.output.split("HOOK_RAN").length).toBeGreaterThan(3);
      expect(result.output).not.toMatch(/compdef|_timber|bad math|parameter not set/u);
    });
  }, 30_000);
}

test.skipIf(missing("zsh"))("the Zsh script is silent and succeeds without compinit", async () => {
  await withShells(async ({ file }) => {
    const result = await execa("zsh", ["-f", "-c", 'source "$1"', "zsh", file("zsh")], { reject: false });
    expect(result).toMatchObject({ exitCode: 0, stdout: "", stderr: "" });
  });
});
