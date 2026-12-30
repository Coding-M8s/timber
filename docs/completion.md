# Shell tab completion

## Set it up once

On Linux and macOS, saving `timber setup` or `timber setup --global` writes one
completion file per shell and prints the line that loads it. Timber never edits a
startup file: add the line for your shell yourself, then open a new terminal.

| Shell | Completion file | Startup file |
| --- | --- | --- |
| Bash | `~/.local/share/timber/completion.bash` | `~/.bashrc` |
| Zsh | `~/.local/share/timber/_timber` | `~/.zshrc` |
| Fish | `~/.local/share/timber/completion.fish` | `~/.config/fish/config.fish` |

The printed lines use the full path and do nothing when the file is missing, for
example after `timber uninstall --remove-settings`:

```bash
[[ -r '/home/you/.local/share/timber/completion.bash' ]] && source '/home/you/.local/share/timber/completion.bash'
```

```zsh
[[ -r '/home/you/.local/share/timber/_timber' ]] && source '/home/you/.local/share/timber/_timber'
```

```fish
test -r '/home/you/.local/share/timber/completion.fish'; and source '/home/you/.local/share/timber/completion.fish'
```

On macOS, Terminal starts Bash as a login shell, which reads `~/.bash_profile`
instead of `~/.bashrc`; add the Bash line there.

An absolute `XDG_DATA_HOME` replaces `~/.local/share`. Cancelling setup writes
nothing. A completion file that cannot be written, or that is a symlink, gives a
warning and is left alone; your settings are still saved. Setup writes no
completion files on Windows.

Run setup again and save after upgrading Timber to refresh the files.

### Zsh

The line can go before or after `compinit`. When it comes first, completion
starts working at the first prompt. Zsh's completion system must be started
somewhere in `~/.zshrc`; most frameworks do this. If yours does not, also add:

```zsh
autoload -Uz compinit; compinit
```

The file is also a standard completion file, so you can put its directory on
`fpath` before `compinit` instead of sourcing it:

```zsh
fpath=(~/.local/share/timber $fpath)
```

## Try it in the current session

`timber completion <shell>` prints the same script without writing anything. It
does not run setup or write Timber's first-use marker. Timber must be on PATH.

```bash
source <(timber completion bash)   # Bash
source <(timber completion zsh)    # Zsh
timber completion fish | source    # Fish
```

To turn completion off in the current session, run `complete -r timber` in Bash,
`compdef -d timber` in Zsh, or `complete -e -c timber` in Fish.

Source checkouts can generate the same scripts with
`bun --no-env-file src/index.ts completion <shell>`. Install or link Timber first
so completion can call the executable on PATH. Standalone builds embed every
script and need no Bun runtime.

## PowerShell

With Timber on PATH, activate completion in the current session of Windows
PowerShell 5.1 or PowerShell 7:

```powershell
timber completion powershell | Out-String | Invoke-Expression
```

For new terminals, add that line to your profile yourself. This creates the
profile if it is missing, then opens it:

```powershell
if (-not (Test-Path $PROFILE)) { New-Item -ItemType File -Path $PROFILE -Force }
notepad $PROFILE
```

Windows PowerShell 5.1 and PowerShell 7 have separate `$PROFILE` files; add the
line to each one you use. If PowerShell says running scripts is disabled, allow
local scripts for your account with
`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

Windows PowerShell 5.1 does not ask for suggestions after `-`, `-x` or a bare
`--`. Type at least one letter there, such as `timber open --n<Tab>`. PowerShell 7
completes all of them.

The profile line runs Timber once per new terminal, so the script always matches
the installed version. `timber setup` does not write a PowerShell file:
PowerShell has no folder it loads completions from, so a file would still need a
profile line, and Timber never edits startup files. To turn completion off,
remove the line and open a new terminal.

## What Tab suggests

- `timber <Tab>` lists public commands. Type a prefix, such as `timber o<Tab>`,
  to narrow the list.
- `timber done --<Tab>` lists flags accepted by done. Other commands use their
  own flags from the same Commander definitions used for CLI parsing and help.
- `timber done <Tab>` lists registered linked worktrees by branch and absolute
  path, excluding the primary checkout. Detached worktrees use paths. Where
  several worktrees share a branch, only their absolute paths are suggested.
  Local branch names that look like remote selectors also use absolute paths.
- `timber branch delete <Tab>` lists local branches that no worktree has.
- `timber open <Tab>` lists registered worktrees, local branches, and cached
  remote branches. Remote selectors include the remote name, such as
  `origin/feature`. Remote symbolic HEAD entries are omitted.
- `timber new --base <Tab>`, `timber open --base <Tab>` and
  `timber done --base <Tab>` suggest local and cached remote branches. These
  commands also support the `--base=<Tab>` form.
- `timber skills get <Tab>` suggests guide topics, and
  `timber skills install --agent <Tab>` (or `--agent=<Tab>`) suggests agent ids.

Each attempt reads fresh Git metadata, including worktrees created outside Timber.
Completion works in the primary checkout, its nested directories, and linked
checkouts. It uses no network and does not fetch; newly published remote branches
appear only after you update cached refs explicitly. The Git reads for one Tab
press share a one-second deadline and skip optional locks, so a stalled Git
yields no target suggestions instead of a hanging prompt.

Paths containing spaces, quotes, or shell metacharacters are inserted as one
literal argument. Quote or escape shell syntax already entered in a prefix.
Bash declines unescaped variable, command, history, or glob expansion syntax
instead of treating it as a literal selector. Zsh uses its native parsed
completion words and quoting. Fish uses its native tokenizer and insertion rules
without evaluating candidate text. Fish omits selectors containing tabs because
its completion API treats a tab as a description separator; select such
worktrees by branch name where available, or enter the quoted path manually.
Newlines in candidate paths remain supported. PowerShell uses its own parsed
command line, single-quotes suggestions that are not plain words, and declines
a word containing a variable or other expression. It uses the same request as
Fish, so it omits selectors containing tabs too.
Completion does not evaluate candidate text. It does not parse
the ls display, scan dirty-file status, load configuration, run hooks, open
editors, or launch agents. Outside a repository, command and flag suggestions
still work; repository failures quietly yield no target suggestions.

Dirty, locked, or stale worktrees remain discoverable. A suggestion says nothing
about whether cleanup is safe: executing done still applies all normal file,
commit, identity, and publication checks. Ignored files are discarded by default;
use --keep-ignored to refuse removal when they exist.

## Verified environment

Bash and Zsh were verified on Linux x86_64 with GNU Bash 5.3.9, Zsh 5.9,
Git 2.56.0, and Bun 1.4.2 for source tests and standalone builds. Fish was
verified on Ubuntu 24.04 Linux x86_64 with GNU Bash 5.2.21, Fish 3.7.0,
Git 2.43.0, Python 3.12.3, and Bun 1.4.2 in an offline Ubuntu container.
Verification loaded each generated script and pressed Tab in a controlling
terminal, checking the resulting argument bytes. Other shell versions and operating
systems have not been verified. The PowerShell script is checked in Windows CI
in Windows PowerShell 5.1 and PowerShell 7, through the same call the prompt makes
on Tab: 5.1.20348.6016 and 7.6.11 on Windows, and 7.6.10 on Linux. It has not
been checked by hand. All
adapters use the same shell-independent repository candidate service.

`tests/completion-shells.test.ts` starts a new Bash, Zsh and Fish in a controlling
terminal with the file and line from setup, presses Tab, and checks the resulting
arguments. A shell that is not installed is skipped locally; in CI a missing shell fails.
It was last run on Linux x86_64 with Zsh 5.9, Fish 4.6.0 and Bun 1.4.5.
The Bash suite also checks inserted argument bytes for unusual paths.
To test the standalone executable, set `TIMBER_COMPLETION_EXECUTABLE` to its
absolute path when running `tests/completion-bash.test.ts`. See
[release checks](releases.md).

Arena completion follows the same Commander definitions: `timber arena <Tab>`
suggests subcommands, and `timber arena new --<Tab>` suggests creation flags.
`arena new --base` completes cached branch refs using the existing bounded Git
reads. Completion never loads arena presets, reads task snapshots, or writes
arena records. Built-in `--tool` values complete without reading config. Model IDs,
preset names, and prompt-file paths are not completed. Public flags derive from
Commander, including `--model`, `--default-effort`, `--effort`, `--runs`, and `--preset`.
