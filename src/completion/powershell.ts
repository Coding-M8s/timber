/**
 * PowerShell parses the command line; Timber supplies raw NUL-delimited candidates.
 * ASCII only: Windows PowerShell 5.1 reads native output with a legacy code page.
 * The process is started directly because 5.1 drops empty native arguments and
 * would decode candidate paths with that same code page.
 */
export function powershellCompletionScript(): string {
  return String.raw`# PowerShell completion for Timber. Load with: timber completion powershell | Out-String | Invoke-Expression
Register-ArgumentCompleter -Native -CommandName timber, timber.exe -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)
    # Returning nothing makes PowerShell offer file names. An empty string prevents that: 7.7 reads it
    # as no suggestions, and older versions reject it, which the prompt also treats as no suggestions.
    try {
        $prefix = ''
        $words = @()
        $elements = @($commandAst.CommandElements)
        for ($index = 1; $index -lt $elements.Count; $index++) {
            $element = $elements[$index]
            $start = $element.Extent.StartOffset
            $end = $element.Extent.EndOffset
            if ($start -ge $cursorPosition) { break }
            $word = $element.Extent.Text
            if ($element -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $word = $element.Value }
            if ($end -lt $cursorPosition) { $words += $word; continue }
            # Variables and other expressions are not literal selectors.
            if ($element -isnot [System.Management.Automation.Language.ConstantExpressionAst] -and
                $element -isnot [System.Management.Automation.Language.CommandParameterAst]) { return '' }
            if ($end -gt $cursorPosition) {
                if ($word -cne $element.Extent.Text) { return '' }
                $word = $word.Substring(0, $cursorPosition - $start)
            }
            $prefix = $word
        }
        $command = Get-Command -Name $commandAst.GetCommandName() -CommandType Application -ErrorAction Stop | Select-Object -First 1
        $arguments = @('__complete', '--fish', '--', $prefix) + $words
        # cmd.exe runs batch files and would expand these even inside quotes.
        if ($command.Source -match '\.(cmd|bat)\z' -and ($arguments -join '') -match '["%\r\n]') { return '' }
        $quoted = foreach ($argument in $arguments) {
            $escaped = [regex]::Replace($argument, '(\\*)"', '$1$1\"')
            '"' + [regex]::Replace($escaped, '(\\+)\z', '$1$1') + '"'
        }
        $startInfo = New-Object System.Diagnostics.ProcessStartInfo
        $startInfo.FileName = $command.Source
        $startInfo.Arguments = $quoted -join ' '
        $startInfo.WorkingDirectory = (Get-Location -PSProvider FileSystem).ProviderPath
        $startInfo.UseShellExecute = $false
        $startInfo.CreateNoWindow = $true
        $startInfo.RedirectStandardInput = $true
        $startInfo.RedirectStandardOutput = $true
        $startInfo.RedirectStandardError = $true
        $startInfo.StandardOutputEncoding = New-Object System.Text.UTF8Encoding($false)
        $process = [System.Diagnostics.Process]::Start($startInfo)
        try {
            $process.StandardInput.Close()
            $null = $process.StandardError.ReadToEndAsync()
            $output = $process.StandardOutput.ReadToEnd()
        } finally { $process.Dispose() }
        $candidates = @($output.Split([char]0) | Where-Object { $_.Length -gt 0 })
        if ($candidates.Count -eq 0) { return '' }
        foreach ($candidate in $candidates) {
            $text = $candidate
            # Quote everything PowerShell might read as more than one plain word.
            if ($candidate -cnotmatch '^([A-Za-z_/\\][A-Za-z0-9_./\\:=+-]*|--?[A-Za-z][A-Za-z0-9_/=-]*)\z') {
                $text = "'" + [System.Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($candidate) + "'"
            }
            New-Object System.Management.Automation.CompletionResult($text, $candidate, 'ParameterValue', $candidate)
        }
    } catch { return '' }
}
`;
}
