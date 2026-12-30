import { expect, test } from "bun:test";
import { chmod, copyFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const win32 = process.platform === "win32";
/** TIMBER_COMPLETION_EXECUTABLE selects a built artifact instead of the source entry. */
const executable = process.env.TIMBER_COMPLETION_EXECUTABLE ? resolve(process.env.TIMBER_COMPLETION_EXECUTABLE) : undefined;
const windowsPowerShell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0");
// Windows must have both, so a missing one fails there instead of passing unseen.
const shells = [
  { name: "Windows PowerShell 5.1", command: join(windowsPowerShell, "powershell.exe"), major: "5", run: win32,
    // A 5.1 child of PowerShell 7 would otherwise load the wrong modules.
    env: { PSModulePath: join(windowsPowerShell, "Modules") } },
  { name: "PowerShell 7", command: "pwsh", major: "7", run: win32 || Bun.which("pwsh") !== null, env: {} },
];

/** Run as prompt input, not as a script, because a script's calls keep the location. */
const driver = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
timber shell-init powershell | Out-String | Invoke-Expression
timber completion powershell | Out-String | Invoke-Expression
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Continue'
$notes = @()
foreach ($step in (ConvertFrom-Json ([IO.File]::ReadAllText($env:CASES)))) {
  Set-Location -LiteralPath $env:PRIMARY
  $output = Invoke-Expression ($step + '; $ok = $?')
  $notes += @{ step = $step; ok = $ok; code = $LASTEXITCODE; folder = (Get-Location).ProviderPath; output = ($output -join "\`n")
    leaked = (Test-Path Env:TIMBER_SHELL_DIRECTORY_FILE); files = @(Get-ChildItem -LiteralPath $env:PRIVATE -Filter *.tmp).Count }
}
Set-Location -LiteralPath $env:PRIMARY
$completed = foreach ($line in 'timber op', 'timber open --no-', 'timber open feat', 'timber new --base=feat', 'timber open zzz') {
  $shell = [PowerShell]::Create([Management.Automation.RunspaceMode]::CurrentRunspace)
  $found = [Management.Automation.CommandCompletion]::CompleteInput($line, $line.Length, $null, $shell)
  $shell.Dispose()
  @($found.CompletionMatches | ForEach-Object { $_.CompletionText }) -join ' '
}
[IO.File]::WriteAllText($env:RESULT, (ConvertTo-Json -Depth 5 @{ version = $PSVersionTable.PSVersion.ToString(); notes = $notes; completed = @($completed) }))
`;

for (const shell of shells) {
  test.skipIf(!shell.run)(`${shell.name} ends in the worktree only when timber succeeds`, async () => {
    await withRepository(async (primary, directory) => {
      const odd = join(directory, "it's a [tree] $HOME é 日本");
      await git(primary, "worktree", "add", "-b", "odd-path", odd);
      await git(primary, "branch", "feature-one");
      // A file PowerShell would offer if completion fell back to file names.
      await writeFile(join(primary, "zzz-decoy.txt"), "decoy\n");
      await writeFile(join(primary, ".timber.toml"), 'base_branch = "trunk"\n');
      const [bin, temporary] = [join(directory, "bin"), join(directory, "private files")];
      for (const path of [bin, temporary]) await mkdir(path);
      if (executable) await copyFile(executable, join(bin, win32 ? "timber.exe" : "timber"));
      else if (win32) await writeFile(join(bin, "timber.cmd"), '@"%TIMBER_BUN%" --no-env-file "%TIMBER_ENTRY%" %*\r\n');
      else await writeFile(join(bin, "timber"), '#!/bin/sh\nexec "$TIMBER_BUN" --no-env-file "$TIMBER_ENTRY" "$@"\n');
      if (!win32) await chmod(join(bin, "timber"), 0o755);
      const script = join(directory, "caller.ps1");
      await writeFile(script, "timber open odd-path\n");

      const trees = join(directory, "primary repo-worktrees");
      const cases: { step: string; code: number; folder: string }[] = [
        { step: "timber open feature-one", code: 0, folder: join(trees, "feature-one") },
        { step: "timber open odd-path", code: 0, folder: odd },
        { step: "timber new brand new 1.10", code: 0, folder: join(trees, "brand-new-1.10") },
        { step: "timber new one,two", code: 0, folder: join(trees, "one-two") },
        { step: "timber open nowhere", code: 1, folder: primary },
        { step: "timber open --help", code: 0, folder: primary },
        { step: "timber ls", code: 0, folder: primary },
        // Not redirected: in 5.1 a redirected error stream could make $? false by itself.
        { step: "timber nonsense", code: 1, folder: primary },
        { step: `& '${script.replaceAll("'", "''")}'`, code: 0, folder: primary },
      ];
      const [casesPath, resultPath] = [join(directory, "cases.json"), join(directory, "result.json")];
      await writeFile(casesPath, JSON.stringify(cases.map(({ step }) => step)));
      const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
      const run = await execa(shell.command, ["-NoProfile", "-NonInteractive", ...(win32 ? ["-ExecutionPolicy", "Bypass"] : []),
        "-EncodedCommand", Buffer.from(driver, "utf16le").toString("base64")], {
        cwd: directory, reject: false, timeout: 100_000, stdin: "ignore",
        env: { ...shell.env, [pathKey]: bin + delimiter + process.env[pathKey], XDG_STATE_HOME: join(directory, "state"),
          TMP: temporary, TEMP: temporary, TMPDIR: temporary, PRIVATE: temporary, PRIMARY: primary, CASES: casesPath, RESULT: resultPath,
          TIMBER_BUN: process.execPath, TIMBER_ENTRY: entry },
      });
      expect(run.exitCode, run.stderr).toBe(0);
      const { version, notes, completed } = JSON.parse(await readFile(resultPath, "utf8")) as {
        version: string; completed: string[];
        notes: { step: string; ok: boolean; code: number; folder: string; output: string; leaked: boolean; files: number }[];
      };
      console.log(`${shell.name}: tried ${version}`);
      expect(version.split(".")[0]).toBe(shell.major);
      const seen = await Promise.all(notes.map(async ({ output, folder, ...note }) => ({ ...note, folder: await realpath(folder) })));
      expect(seen).toEqual(await Promise.all(cases.map(async ({ step, code, folder }) => (
        { step, ok: code === 0, code, folder: await realpath(folder), leaked: false, files: 0 }))));
      expect(notes[6]!.output).toContain("odd-path");
      expect(completed).toEqual(["open", "--no-agent --no-editor --no-setup", "feature-one", "--base=feature-one", ""]);
    });
  }, 120_000);
}
