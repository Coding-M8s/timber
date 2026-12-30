import { expect, test } from "bun:test";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { runCli } from "../src/cli";
import { completionScript } from "../src/completion/shells";
import { shellInitLines } from "../src/shell-init/lines";
import { shellInitHint, shellInitScript, showShellInit } from "../src/shell-init/scripts";
import { skipsUpdateCheck } from "../src/update/notice";
import { candidates } from "./helpers/completion";
import { git, withRepository } from "./helpers/git";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const ptyRunner = fileURLToPath(new URL("./helpers/pty-runner.py", import.meta.url));
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
type Shell = "bash" | "zsh" | "fish";
/** Skipped only on a developer machine: CI installs every shell, so a missing one must fail there. */
const missing = (shell: Shell) => process.platform === "win32" || (Bun.which(shell) === null && !process.env.CI);

test("shell-init prints a script per shell and names the shells it supports", async () => {
  let stdout = ""; let stderr = "";
  const context = { cwd: "/", io: { stdout: (text: string) => { stdout += text; }, stderr: (text: string) => { stderr += text; } } };
  for (const shell of ["bash", "zsh", "fish", "powershell"] as const) {
    stdout = "";
    expect(await runCli(["shell-init", shell], { context })).toBe(0);
    expect(stdout).toBe(shellInitScript(shell)!);
    expect(stdout).toContain(shellInitLines[shell].line);
    // Windows PowerShell 5.1 reads native output with a legacy code page.
    expect(stdout).toMatch(/^[\x20-\x7e\n]*$/u);
  }
  stdout = "";
  expect(await runCli(["shell-init", "--help"], { context })).toBe(0);
  for (const { line } of Object.values(shellInitLines)) expect(stdout).toContain(line);
  expect(await runCli(["shell-init", "tcsh"], { context })).toBe(1);
  expect(stderr).toContain("timber shell-init fish");
  expect(await candidates("timber shell-init ")).toEqual(["bash", "fish", "powershell", "zsh"]);
  expect(skipsUpdateCheck(["shell-init", "bash"])).toBe(true);
});

test("the hint names the line for the current shell, and setup lists the platform's shells", () => {
  expect(shellInitHint({ SHELL: "/usr/bin/zsh" }, "linux")).toContain(`~/.zshrc and open a new terminal:\n  ${shellInitLines.zsh.line}`);
  expect(shellInitHint({ SHELL: "/usr/bin/pwsh" }, "linux")).toContain(shellInitLines.powershell.line);
  expect(shellInitHint({ SHELL: "/bin/tcsh" }, "linux")).toContain("timber shell-init --help");
  expect(shellInitHint({}, "win32")).toContain(shellInitLines.powershell.line);
  expect(shellInitHint({ SHELL: "C:\\Program Files\\Git\\usr\\bin\\bash.exe" }, "win32")).toContain(shellInitLines.bash.line);
  const shown = (platform: NodeJS.Platform) => { let text = ""; showShellInit({ stdout: value => { text += value; } }, platform); return text; };
  for (const shell of ["bash", "zsh", "fish"] as const) expect(shown("linux")).toContain(shellInitLines[shell].line);
  expect(shown("win32")).toContain(shellInitLines.powershell.line);
  expect(shown("win32")).not.toContain("bashrc");
});

interface Fixture { primary: string; home: string; odd: string; trees: string }

/** The real CLI on PATH, a tool that logs the shell's folder, and a worktree with an awkward path. */
async function withShell(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  await withRepository(async (primary, directory) => {
    const home = join(directory, "home's tree");
    await mkdir(join(home, "bin"), { recursive: true });
    await mkdir(join(home, ".config/fish"), { recursive: true });
    await mkdir(join(home, "tmp dir"));
    const odd = join(directory, "it's a \"tree\" $HOME é 日本");
    await git(primary, "worktree", "add", "-b", "odd-path", odd);
    for (const branch of ["feature-xyz", "other"]) await git(primary, "branch", branch);
    await writeFile(join(home, "bin/timber"), `#!/bin/sh\nexec ${quote(process.execPath)} --no-env-file ${quote(entry)} "$@"\n`, { mode: 0o755 });
    // label, exit status, folder, whether the setting leaked, how many private files remain
    await writeFile(join(home, "bin/note"), [
      "#!/bin/sh",
      `printf '%s|%s|%s|%s|%s\\n' "$1" "$2" "$(pwd -P)" "\${TIMBER_SHELL_DIRECTORY_FILE-unset}" "$(ls "$TMPDIR" | grep -c '^timber\\.')" >> ${quote(join(home, "notes"))}`,
      "",
    ].join("\n"), { mode: 0o755 });
    await writeFile(join(home, "bin/agent"), `#!/bin/sh\ntest -t 0 && test -t 1 || exit 9\nexit "\${AGENT_EXIT:-0}"\n`, { mode: 0o755 });
    await writeFile(join(primary, ".timber.toml"), [
      'base_branch = "trunk"', "[agent]", "enabled = false", `command = ${JSON.stringify(join(home, "bin/agent"))}`,
      "[hooks]", `post_create = ['test "$TIMBER_BRANCH" != bad-hook']`, "",
    ].join("\n"));
    await run({ primary, home, odd: await realpath(odd), trees: join(await realpath(directory), "primary repo-worktrees") });
  });
}

/** Start a new interactive shell with these startup lines, type the input, and return the notes. */
async function session(shell: Shell, startup: string[], input: string[], { primary, home }: Fixture) {
  const prompt = shell === "fish" ? "function fish_prompt; printf 'AGENT_READY> '; end" : "PS1='AGENT_READY> '";
  const rc = { bash: ".bashrc", zsh: ".zshrc", fish: ".config/fish/config.fish" }[shell];
  await writeFile(join(home, rc), [...startup, prompt, ""].join("\n"));
  const command = { bash: ["bash", "--rcfile", join(home, rc), "-i"], zsh: ["zsh", "-d", "-i"], fish: ["fish", "-i"] }[shell];
  const payload = join(home, "pty.json");
  await writeFile(payload, JSON.stringify({
    command, cwd: primary, input: [...input, "exit", ""].join("\n"), timeout: 60,
    env: { HOME: home, ZDOTDIR: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
      TERM: "xterm-256color", TMPDIR: join(home, "tmp dir"), PATH: join(home, "bin") + ":" + process.env.PATH },
  }));
  const result = await execa("python3", [ptyRunner, payload], { timeout: 70_000 });
  const { output }: { output: string } = JSON.parse(result.stdout);
  return { output, notes: (await readFile(join(home, "notes"), "utf8").catch(() => "")).split("\n").filter(Boolean) };
}

for (const shell of ["bash", "zsh", "fish"] as const) {
  const status = shell === "fish" ? "$status" : "$?";
  const compinit = shell === "zsh" ? ["autoload -Uz compinit; compinit -u -D"] : [];
  const init = shellInitLines[shell].line;

  test.skipIf(missing(shell))(`${shell} ends in the worktree only when timber succeeds`, async () => {
    await withShell(async fixture => {
      const { primary, home, odd, trees } = fixture;
      const back = `cd ${quote(primary).replaceAll("'\\''", "\\'")}`;
      const steps: [label: string, command: string, code: number, folder: string][] = [
        ["created", "timber open feature-xyz", 0, join(trees, "feature-xyz")],
        ["existing", "timber open odd-path", 0, odd],
        ["new", "timber new brand new", 0, join(trees, "brand-new")],
        ["agent", "timber open other --agent", 0, join(trees, "other")],
        ["agent failed", "AGENT_EXIT=7 timber open odd-path --agent", 7, primary],
        ["missing", "timber open nowhere", 1, primary],
        ["hook failed", "timber new bad-hook", 1, primary],
        ["result file", `timber open odd-path --no-editor --no-agent --result-file "$HOME/result.json"`, 0, primary],
        ["help", "timber open --help", 0, primary],
        ["other command", "timber ls", 0, primary],
        ["no command", "timber", 0, primary],
        ["bad command", "timber nonsense", 1, primary],
      ];
      const result = await session(shell, [init],
        steps.map(([label, command]) => `${command}; note '${label}' ${status}; ${back}`), fixture);
      const real = await realpath(primary);
      expect(result.notes, result.output).toEqual(steps.map(([label, , code, folder]) =>
        `${label}|${code}|${folder === primary ? real : folder}|unset|0`));
      expect(result.output).not.toContain("To have Timber move");
      expect(await Bun.file(join(home, "result.json")).exists()).toBe(true);
    });
  }, 90_000);

  for (const order of ["before", "after"] as const) {
    test.skipIf(missing(shell))(`${shell} Tab completion works with the function loaded ${order} it`, async () => {
      await withShell(async fixture => {
        await writeFile(join(fixture.home, "completion"), completionScript(shell)!);
        const completion = [...compinit, 'source "$HOME/completion"'];
        const result = await session(shell, order === "before" ? [init, ...completion] : [...completion, init],
          [`timber open feat\t--no-ed\t; note tab ${status}`], fixture);
        expect(result.notes, result.output).toEqual([`tab|0|${join(fixture.trees, "feature-xyz")}|unset|0`]);
      });
    }, 90_000);
  }

  test.skipIf(missing(shell))(`${shell} scripts do not get the function`, async () => {
    await withShell(async ({ primary, home, odd }) => {
      const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), PATH: join(home, "bin") + ":" + process.env.PATH, TMPDIR: join(home, "tmp dir") };
      expect((await execa(shell, ["-c", `${init}; timber open odd-path; note script ${status}`], { cwd: primary, env })).stdout).toContain(odd.slice(-2));
      expect(await readFile(join(home, "notes"), "utf8")).toBe(`script|0|${await realpath(primary)}|unset|0\n`);
    });
  }, 30_000);
}
