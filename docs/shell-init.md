# Move the terminal into the worktree

A program cannot change the folder of the shell that started it, so `timber open`
and `timber new` need a small shell function to leave your terminal in the worktree.
Add the line for your shell to its startup file, then open a new terminal:

| Shell | Startup file | Line to add |
| --- | --- | --- |
| Bash | `~/.bashrc` | `eval "$(timber shell-init bash)"` |
| Zsh | `~/.zshrc` | `eval "$(timber shell-init zsh)"` |
| Fish | `~/.config/fish/config.fish` | `timber shell-init fish \| source` |
| PowerShell | `$PROFILE` | `timber shell-init powershell \| Out-String \| Invoke-Expression` |

On macOS, Terminal starts Bash as a login shell, which reads `~/.bash_profile`
instead of `~/.bashrc`. Windows PowerShell 5.1 and PowerShell 7 have separate
`$PROFILE` files; [shell completion](completion.md#powershell) shows how to create one
and what to do if running scripts is disabled.

Timber must be on PATH before the line. `timber shell-init <shell>` only prints the
function: Timber never edits a startup file. `timber setup` shows the lines too, and
until the function is loaded, `open` and `new` say how to turn it on.

## When it moves

The terminal moves when `open` or `new` succeeds, after setup, the editor and any
agent in that terminal have finished. It stays where it was when:

- the command fails or an agent in the terminal exits with an error
- you cancel
- the worktree is handed to the Timber app, which opens it there
- you pass `--result-file`

Everything else about Timber stays the same: other commands, prompts, exit codes and
[Tab completion](completion.md). Load the completion line before or after this one.

Scripts are not affected. Bash, Zsh and Fish define the function only in interactive
shells, and in PowerShell a call from a script file does not change the folder. A
function in your own profile that calls `timber open` does move the terminal.

To turn it off, remove the line and open a new terminal. To skip it once, run
`command timber open <branch>` in Bash, Zsh or Fish, or
`& (Get-Command timber -CommandType Application) open <branch>` in PowerShell.

## How it works

The function creates an empty private temporary file and passes its path to that one
Timber process in `TIMBER_SHELL_DIRECTORY_FILE`. Timber removes the variable before it
starts anything, so hooks, editors and agents never see it, and writes the worktree's
path to the file when the terminal should move. The function reads the path, deletes the
file and changes folder. It never reads Timber's printed text, so any path works.

If you press Ctrl-C while Timber runs, Bash, Zsh and Fish can leave that empty file
behind. The next `open` or `new` in the same terminal removes it.

PowerShell drops a bare `--` before calling a function. No Timber command needs one:
branches cannot start with a dash, and absolute paths do not.

## Verified environment

`tests/shell-init.test.ts` starts Bash, Zsh and Fish in a controlling terminal, and
`tests/shell-init-powershell.test.ts` runs Windows PowerShell 5.1 and PowerShell 7 in
Windows CI. A shell that is not installed is skipped locally; in CI a missing Bash, Zsh or
Fish fails on Linux, and a missing PowerShell fails on Windows. They were last run on Linux
x86_64 with Bun 1.5.0 and Bash 5.2.21, Zsh 5.9, Fish 3.7.0 and PowerShell 7.5.0. The Bash
function was also checked by hand in Bash 3.2.57, the version macOS ships, on Linux.
