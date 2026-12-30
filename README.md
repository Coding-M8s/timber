<p align="center"><img src="docs/assets/logo.png" width="120" alt="Timber logo"></p>

# Timber

Git worktrees without the bookkeeping.

![Timber creating two worktrees, listing them, and removing one](docs/assets/demo.gif)

Work on several Git branches at once, each in its own folder. Timber creates,
opens, lists, rebases, merges, and removes Git worktrees. It can also run setup scripts
and launch your editor or coding assistant.

## Compared with plain `git worktree`

| Task | Plain Git | Timber |
| --- | --- | --- |
| Start a branch in its own folder | `git worktree add -b fix-login-bug ../acme-worktrees/fix-login-bug main` | `timber new "Fix login bug"` |
| See every worktree and its state | `git worktree list`, then `git status` in each folder | `timber ls` |
| Clean up when finished | `git worktree remove ../acme-worktrees/fix-login-bug`, then `git branch -d fix-login-bug` | `timber done fix-login-bug` |

Timber picks the folder and branch name, remembers each branch's base for
rebases and cleanup, and applies the same safety checks every time.

## Quick start

You need Git. Linux x86_64 is the tested platform.
macOS is available in [beta for Apple Silicon and Intel](docs/releases.md#macos-beta).

On Linux and macOS:

```bash
curl -fsSL https://github.com/Coding-M8s/timber/releases/latest/download/install.sh | sh
timber --help
```

The installer verifies the download and puts `timber` in `~/.local/bin`. If
`timber` isn't found, add that directory to your PATH. Run the same command
again to update.

To read the script first, pin a version, or install by hand, see the
[install steps](docs/guide.md#install-the-standalone-cli). To work on Timber
itself, see [CONTRIBUTING.md](CONTRIBUTING.md).

**On Windows x64** (provisional), install Git for Windows, then paste the
PowerShell block from the [Windows install steps](docs/windows.md#install). Update
later with `timber update`; see [updating on Windows](docs/windows.md#update).

Choose defaults in an interactive terminal:

```bash
timber setup --global
```

Skip tools you don't need. Use `timber setup` inside a repository for project
overrides. Editors and assistants launch only when enabled in setup or explicitly
requested with `--editor` or `--agent`; use `--no-editor` or `--no-agent` to skip.
Assistants normally run in the invoking terminal.

Saving setup also writes [Tab completion](docs/completion.md) files on Linux and
macOS. Timber never edits startup files, so add the line for your shell yourself:

| Shell | Completion file | Line to add |
| --- | --- | --- |
| Bash | `~/.local/share/timber/completion.bash` | `[[ -r ~/.local/share/timber/completion.bash ]] && source ~/.local/share/timber/completion.bash` in `~/.bashrc` |
| Zsh | `~/.local/share/timber/_timber` | `[[ -r ~/.local/share/timber/_timber ]] && source ~/.local/share/timber/_timber` in `~/.zshrc` |
| Fish | `~/.local/share/timber/completion.fish` | `test -r ~/.local/share/timber/completion.fish; and source ~/.local/share/timber/completion.fish` in `~/.config/fish/config.fish` |

Zsh also needs `autoload -Uz compinit; compinit` in `~/.zshrc`, unless a framework
such as Oh My Zsh already runs it.

## Desktop app (beta)

The [Timber app](https://github.com/Coding-M8s/timber-app) shows every
repository, worktree, agent, and terminal in one window. It is a beta for
Linux x64 and Windows x64 and brings its own Timber. Download it from its
[releases](https://github.com/Coding-M8s/timber-app/releases/latest).

## Everyday commands

Run these inside the Git repository you want to work on:

| Command | What it does |
| --- | --- |
| `timber new "Fix login bug"` | Create branch `fix-login-bug` and a worktree |
| `timber new my-feature --base main` | Choose the starting branch |
| `timber new github:123 --assign` | Create a worktree for an issue and assign it to you (`--reassign` replaces someone else); [details](docs/guide.md#assigning-the-issue-to-yourself) |
| `timber new` with a name that exists on a remote | Asks whether you meant `timber open` instead of creating a fresh branch; `new` checks remotes, so it needs network access when the repository has any |
| `timber open my-feature` | Reuse its worktree, or create one for an existing branch |
| `timber open origin/some-feature` | Open a remote branch in its own worktree |
| `timber open my-feature --editor` | Open your configured editor |
| `timber open my-feature --agent` | Start your configured assistant |
| `timber rebase my-feature` | Rebase onto its saved base; [bases and recovery](docs/worktree-bases.md) |
| `timber merge my-epic` | Merge its saved base into it, keeping commit IDs; [rebase or merge](docs/worktree-bases.md#rebase-or-merge) |
| `timber rebase my-feature --resolve` | Let your assistant resolve conflicts; [assisted resolution](docs/rebase-resolve.md) |
| `timber base my-feature --set origin/main` | Save or correct its base without rebasing (`--clear` removes it); [bases](docs/worktree-bases.md) |
| `timber publish my-feature` | Push its branch and set the upstream; never force-pushes, except over a commit you name with [`--force-with-lease=<commit>`](docs/guide.md#publish-a-branch) |
| `timber pr my-feature --title "Add login"` | Publish it and open a GitHub or Bitbucket pull request against its saved base |
| `timber review show` | Read the branch's shared review; `publish`, `decide` and `sync` share reports and decisions, `list` and `delete` clear old ones; [reviews](docs/guide.md#share-a-review) |
| `timber skills install` | Install a skill that teaches coding agents to use Timber; [agent skills](docs/guide.md#teach-coding-agents-to-use-timber) |
| `timber backup create my-feature` | Privately snapshot its commit and files, including `.env`; [backups](docs/cli-contract.md#worktree-recovery-backups-119) |
| `timber backup restore <id> ../recovered` | Recover a backup into a new worktree |
| `timber backup list` | Show backups with branch, time, size, protection and expiry (`--json` for apps) |
| `timber backup done` | Delete backups one at a time after `y` then Enter (`--all` asks once) |
| `timber backup keep <id>` | Keep a backup past its retention (`unkeep` restores it); [retention](docs/cli-contract.md#backup-retention-and-storage-warning-121) |
| `timber backup cleanup` | Delete expired backups now (also runs on `backup create`; default retention 7 days) |
| `timber ls` | List paths, bases, and file status |
| `timber done my-feature` | Remove a finished worktree and its local branch |
| `timber done my-feature --base parent-feature` | Override the cleanup merge target |
| `timber branch delete old-idea` | Delete a branch that has no worktree, after [checking its work is kept](docs/guide.md#delete-a-branch-without-a-worktree) |
| `timber arena pick search-fix --inspect` | Compare arena attempts without changes |
| `timber arena pick search-fix` | Keep a winner; archive and remove the rest |
| `timber update` | Install the latest release; [update notice and opt-outs](docs/guide.md#update-notice-and-timber-update) |

New folders normally live at `../<repository-name>-worktrees/<branch-slug>`.
Timber prints the absolute path. To have `open` and `new` also move your terminal
there, add one line to your shell's startup file, such as
`eval "$(timber shell-init bash)"` in `~/.bashrc`; see [every shell](docs/shell-init.md).
Existing worktrees skip setup scripts unless you pass `open --setup`.

## Cleanup

`done` protects the primary checkout. A confirmed deleted upstream allows removal
**including local commits and modified/untracked files**. Otherwise, unsafe cleanup
requires an interactive confirmation, defaulting to No.

**Ignored files, including `.env` and `node_modules`, are deleted by default.**
Use `--keep-ignored` to refuse cleanup when ignored files exist, and `--keep-branch`
to retain the local branch. Remote branches stay untouched.
See [cleanup details](docs/guide.md#finish-a-worktree).

**`arena pick` is an incomplete beta feature under active testing; its interface
and behavior may change.** It keeps the winner untouched (or, with `--take-name`,
renames it to the arena's branch and folder) and archives each other attempt under
`refs/timber/arena/` before removing it, so nothing but ignored files is lost. See [winner selection](docs/guide.md#choose-an-arena-winner).

## More help

Use `timber <command> --help` for flags. To remove Timber, see [Remove Timber](docs/guide.md#remove-timber).

- [User guide](docs/guide.md): configuration, Jira, trusted shell hooks, and workflows
- [Multiple credentials](docs/credentials.md): several Linear keys or Jira logins, selected per repository
- [Arena](docs/guide.md#arena-multiple-isolated-attempts): create, resume, compare, and pick isolated attempts
- [Bot files](docs/bots.md): `.timber/bots/*.md` settings and templates for the Timber app's bots
- [Move the terminal into the worktree](docs/shell-init.md): Bash, Zsh, Fish, and PowerShell
- [Shell completion](docs/completion.md): Bash, Zsh, Fish, and PowerShell
- [Editor terminals (Orca and VS Code)](docs/editor-terminals.md)
- [Building and releasing](docs/releases.md)
- [Contributing](CONTRIBUTING.md), [development guidance](AGENTS.md), and [code map](docs/shared-contracts.md)
- [Reporting security issues](SECURITY.md)
- [CLI behavior contract](docs/cli-contract.md)

## License

Timber CLI is [MIT License + Commons Clause v1.0](LICENSE): source-available,
not OSI-approved open source. Personal, educational, and internal business use,
modification, forking, and no-charge redistribution are permitted with notices.
Selling Timber or substantially equivalent offerings is prohibited under the
clause's terms, including certain paid hosting, consulting, or support services.
See [licensing details and third-party terms](docs/licensing.md).
