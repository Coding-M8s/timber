import { expect, test } from "bun:test";
import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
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

/** One process runs every case, since starting PowerShell is the slow part. */
const driver = `param($CasesPath, $ResultPath)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
timber completion powershell | Out-String | Invoke-Expression
Register-ArgumentCompleter -Native -CommandName timber-probe -ScriptBlock { 'called' }
Set-StrictMode -Version Latest
$cases = ConvertFrom-Json ([IO.File]::ReadAllText($CasesPath))
$results = foreach ($case in $cases) {
  Set-Location -LiteralPath $case.cwd
  # The same call PSReadLine makes when Tab is pressed.
  $shell = [PowerShell]::Create([Management.Automation.RunspaceMode]::CurrentRunspace)
  $found = [Management.Automation.CommandCompletion]::CompleteInput($case.line, $case.cursor, $null, $shell)
  $shell.Dispose()
  @{ matches = @($found.CompletionMatches | ForEach-Object { $_.CompletionText })
     start = $found.ReplacementIndex; length = $found.ReplacementLength }
}
$json = ConvertTo-Json -Depth 5 @{ version = $PSVersionTable.PSVersion.ToString(); results = @($results) }
[IO.File]::WriteAllText($ResultPath, $json)
`;

for (const shell of shells) {
  test.skipIf(!shell.run)(`${shell.name} completes through the generated script`, async () => {
    await withRepository(async (primary, directory) => {
      const spaced = join(directory, "it's a tree é");
      await git(primary, "worktree", "add", "--detach", spaced);
      for (const branch of ["feature-one", "feature-two", "318-digits"]) await git(primary, "branch", branch);
      // A file PowerShell would offer if the script let it fall back to file names.
      await writeFile(join(primary, "zzz-decoy.txt"), "decoy\n");
      const bin = join(directory, "bin");
      await mkdir(bin);
      if (executable) await copyFile(executable, join(bin, win32 ? "timber.exe" : "timber"));
      else if (win32) await writeFile(join(bin, "timber.cmd"), '@"%TIMBER_BUN%" --no-env-file "%TIMBER_ENTRY%" %*\r\n');
      else await writeFile(join(bin, "timber"), '#!/bin/sh\nexec "$TIMBER_BUN" --no-env-file "$TIMBER_ENTRY" "$@"\n');
      if (!win32) await chmod(join(bin, "timber"), 0o755);

      const quotedTree = "'" + spaced.replaceAll("'", "''") + "'";
      const dashOnly = (matches: string[]) => shell.major === "5" ? [] : matches;
      const features = ["feature-one", "feature-two"];
      // "|" marks the cursor; the expected word replaces the one it touches.
      const cases: { line: string; cwd?: string; matches: string[] }[] = [
        { line: "timber op|", cwd: directory, matches: ["open"] },
        { line: "timber open --no-|", cwd: directory, matches: ["--no-agent", "--no-editor", "--no-setup"] },
        { line: "timber completion --|", matches: dashOnly(["--help"]) },
        // 5.1 never asks a native completer about -, -x or a bare --, as the trivial probe shows.
        { line: "timber-probe x|", matches: ["called"] },
        { line: "timber-probe -|", matches: dashOnly(["called"]) },
        { line: "timber-probe --|", matches: dashOnly(["called"]) },
        { line: "timber-probe --n|", matches: ["called"] },
        { line: "timber-probe -h|", matches: dashOnly(["called"]) },
        { line: "timber open -|", matches: dashOnly(["--agent", "--base", "--editor", "--help", "--issue", "--no-agent", "--no-editor",
          "--no-setup", "--replace-issue", "--result-file", "--setup", "--w", "--workflow", "-h", "-w"]) },
        { line: "timber open -h|", matches: dashOnly(["-h"]) },
        // Completed words with a space and a trailing backslash must stay one argument.
        { line: "timber open 'a b\\' --no-|", matches: ["--no-agent", "--no-editor", "--no-setup"] },
        { line: "timber done |", matches: [quotedTree] },
        { line: "timber open feat|", matches: features },
        { line: "timber open 'feat|", matches: features },
        { line: "timber open 'feat'|", matches: features },
        { line: "timber open feat|ure --no-editor", matches: features },
        { line: "timber open 318|", matches: ["'318-digits'"] },
        { line: "timber new --base=feat|", matches: features.map(name => "--base=" + name) },
        { line: "Get-Date; timber open feat|", matches: features },
        { line: "timber open zzz|", matches: [] },
        { line: "timber open \"$PWD/zzz|", matches: [] },
      ];
      const casesPath = join(directory, "cases.json");
      const resultPath = join(directory, "result.json");
      const script = join(directory, "driver.ps1");
      await writeFile(script, driver);
      await writeFile(casesPath, JSON.stringify(cases.map(({ line, cwd = primary }) => (
        { line: line.replace("|", ""), cursor: line.indexOf("|"), cwd }))));
      const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
      const run = await execa(shell.command, [
        "-NoProfile", "-NonInteractive", ...(win32 ? ["-ExecutionPolicy", "Bypass"] : []), "-File", script, casesPath, resultPath,
      ], {
        // Not the repository: the script must use PowerShell's own location.
        cwd: directory, reject: false, timeout: 100_000,
        env: { ...shell.env, [pathKey]: bin + delimiter + process.env[pathKey], XDG_STATE_HOME: join(directory, "state"),
          TIMBER_BUN: process.execPath, TIMBER_ENTRY: entry },
      });
      expect(run.stderr).toBe("");
      expect(run.exitCode).toBe(0);
      const { version, results } = JSON.parse(await readFile(resultPath, "utf8")) as {
        version: string; results: { matches: string[]; start: number; length: number }[];
      };
      console.log(`${shell.name}: tried ${version}`);
      expect(version.split(".")[0]).toBe(shell.major);
      expect(cases.map(({ line }, index) => ({ line, matches: results[index]!.matches })))
        .toEqual(cases.map(({ line, matches }) => ({ line, matches })));
      const midWord = cases.findIndex(({ line }) => line.includes("feat|ure"));
      expect(results[midWord]).toMatchObject({ start: "timber open ".length, length: "feature".length });
    });
  }, 120_000);
}
