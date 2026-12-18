---
name: timber
description: Create, open and list Git worktrees with the Timber CLI instead of git worktree add. Use when starting work on a branch or tracker issue in its own folder, opening an existing branch, reading a repository's worktrees, or reviewing any branch, pull request or diff, including writing, publishing or applying a Timber review report, in a repository where Timber is installed or that has a .timber.toml file.
---

# Timber

Timber manages Git worktrees: it creates, opens, lists and removes them, runs
the repository's setup hooks, links tracker issues and hands worktrees to the
Timber app. Use it instead of `git worktree add`.

1. Find the CLI: use the command in the `TIMBER_CLI` environment variable when
   it is set, else `timber` on PATH.
2. Before acting, run `timber skills get timber` (with that command) and follow
   the guide it prints. To review a branch, pull request or diff, for any
   reason, or to publish or apply a Timber review, run
   `timber skills get review` instead. Each guide matches the installed Timber
   version.
3. Do not invent flags. Run `timber <command> --help` when unsure.

Timber wrote this file with `timber skills install` and updates it with the
same command. To change it, edit it: Timber then leaves it alone.
