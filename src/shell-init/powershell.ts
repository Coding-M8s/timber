import { SHELL_DIRECTORY_VARIABLE } from "./directory";

/**
 * One function for Windows PowerShell 5.1 and PowerShell 7. ASCII only, like the completion script.
 * A function changes three things a direct call does not, and this undoes two of them: "a,b"
 * arrives as an array, and $? forgets a failing exit status, which && and || depend on. The third
 * is that PowerShell drops a bare --, which no Timber operand needs.
 */
export function powershellInitScript(): string {
  return String.raw`# Timber shell function. Load with: timber shell-init powershell | Out-String | Invoke-Expression
function global:timber {
    $application = Get-Command -Name timber -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $arguments = @(foreach ($argument in $args) { if ($argument -is [array]) { $argument -join ',' } else { $argument } })
    $moves = $args.Count -gt 0 -and @('new', 'open') -ccontains $args[0]
    $file = $null
    $directory = $null
    $code = 0
    try {
        if ($moves) {
            # A script shares its location with the prompt, so a script's call must not move it.
            $scripts = @(Get-PSCallStack) | Where-Object { $_.ScriptName -and $_.FunctionName -like '<ScriptBlock>*' }
            if (-not $scripts) { try { $file = [System.IO.Path]::GetTempFileName() } catch { $file = $null } }
            $env:${SHELL_DIRECTORY_VARIABLE} = if ($file) { $file } else { 'none' }
        }
        if ($MyInvocation.ExpectingInput) { $input | & $application.Source @arguments }
        else { & $application.Source @arguments }
        $code = $LASTEXITCODE
        # Always UTF-8, which Get-Content would not assume in 5.1.
        if ($file -and $code -eq 0) { $directory = [System.IO.File]::ReadAllText($file) }
    } finally {
        if ($moves) { Remove-Item -LiteralPath 'Env:${SHELL_DIRECTORY_VARIABLE}' -ErrorAction Ignore }
        if ($file) { [System.IO.File]::Delete($file) }
    }
    if ($directory) { Set-Location -LiteralPath $directory }
    if ($code -ne 0) {
        # PowerShell has no public way for a function to report failure through $? without printing an
        # error, so mark this call as failed directly. Where that is not possible, $LASTEXITCODE still tells.
        try {
            $flags = [System.Reflection.BindingFlags]'Instance, Public, NonPublic'
            $target = $ExecutionContext.GetType().GetField('_context', $flags).GetValue($ExecutionContext)
            foreach ($name in 'CurrentCommandProcessor', 'CommandRuntime', 'PipelineProcessor') {
                $target = $target.GetType().GetProperty($name, $flags).GetValue($target, $null)
            }
            $target.GetType().GetProperty('ExecutionFailed', $flags).SetValue($target, $true, $null)
        } catch { $null = $_ }
    }
}
`;
}
