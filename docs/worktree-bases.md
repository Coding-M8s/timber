# Remembered worktree bases

Timber remembers the branch, or the commit, selected when `timber new` creates a worktree. `timber ls`
shows that choice in its BASE column. `timber arena new` saves the arena's source the
same way for each attempt. The saved base is the
intended target for future rebases and cleanup; it follows the branch's current tip.

```sh
timber new my-feature --base origin/main
timber ls
timber rebase my-feature
```

`rebase`, `merge` and `done` choose their base in this order:

1. Explicit `--base`.
2. The worktree's saved base.
3. Repository/global configuration.
4. Existing remote-default and unambiguous main/master discovery.

An explicit replacement becomes the saved choice when the rebase or merge succeeds,
is already up to date, or pauses with conflicts:

```sh
timber rebase my-feature --base origin/release
```

Failures before rebase or non-conflict Git failures retain the previous choice.
Conflicts leave Git paused. Resolve and stage files, then use `git rebase --continue`
or `git rebase --abort` in that worktree. A later native abort restores Git's branch
state but does not restore the old saved base. To have your coding assistant resolve
conflicts, see [assisted resolution](rebase-resolve.md).

## Rebase or merge

Both bring a worktree up to date with its base, fetch and check it the same way,
and never change the base:

- `timber rebase` replays your commits on the base, giving a linear history. It
  rewrites their IDs, so a published branch then needs a force push.
- `timber merge` keeps every commit and adds a merge commit (or fast-forwards).
  Use it for a branch that other branches or worktrees are built on, such as an
  epic branch.

```sh
timber merge my-epic
timber merge my-epic --base origin/release
```

A conflicted merge stays paused: resolve and stage, then use `git merge --continue`
or `git merge --abort` in that worktree. A later `timber rebase` of a merged branch
drops its merge commits, so conflicts you resolved in them can come back.

## Local and remote branches

`--base main` means the selected remote's `main`, matching existing rebase behavior.
Use `origin/main` to select the remote explicitly. Remote bases are fetched and
validated before use; a stale cache never substitutes for a failed fetch. `timber new --base origin/release` also fetches that branch first, even
if it was never fetched before; `open --base` does not fetch.

Select a local branch with its full ref:

```sh
timber rebase my-feature --base refs/heads/main
```

Local bases work offline, including repositories without remotes. Timber uses the
local branch's current commit and checks that it has not changed before starting.
It warns on every invocation that the branch must be up to date. Timber does not
fetch, pull, or advance the local base branch. `ls`, `base`, `rebase` and `merge` show a
local base by its branch name, such as `main`; a name with no remote in front is
local, and remote bases show as `origin/main`. When a local name could be misread,
such as a local branch named `origin/main`, Timber shows its full ref instead.
`ls --json` and result files always report full refs.

## Commit bases

A base can also be a fixed commit, such as the commit you started from or a
release commit that no branch marks. Give its full hash:

```sh
timber new hotfix --base 3f2c9e1d0b7a4c6e8f1a2b3c4d5e6f708192a3b4
timber base my-feature --set v1.2.0
```

Timber checks offline that the hash names a commit in the repository. It refuses
abbreviated hashes and never guesses which commit you meant. A branch whose name
looks like a short hash, such as `1234567`, still works as long as it exists. A tag
name, such as `v1.2.0` or `refs/tags/v1.2.0`, is saved as the commit it points to;
a branch with the same name wins over a plain tag name. Tags are never fetched. `ls` shows the first 12 characters of the hash, and
`ls --json` reports `{ "kind": "commit", "commit": "<hash>" }`.

A commit base never moves. `rebase` or `merge` with it needs no network and does not fetch.
`done` checks the branch against that commit without refreshing it. That counts
only while another branch or a tag contains the commit, since a bare commit keeps
nothing safe on its own. Merged work usually counts through its published upstream
instead; use
`timber done my-feature --base origin/main` to check against a branch once. If the
saved commit no longer exists, `rebase` and `done` stop instead of falling back.

## Existing worktrees and recovery

When `open` creates a worktree for an existing branch, it saves a base: `--base`
if given, otherwise the default `new` would use. `--base` takes the same forms as
`new --base` and is checked offline before anything is created:

```sh
timber open my-feature --base origin/dev
```

If no default base can be found, or the default is the branch itself, `open`
still creates the worktree, leaves its base unset and prints a warning with the
`timber base --set` command to save one.

Opening a worktree that already exists never prompts for or reads its base. It
leaves unassigned bases unset and preserves existing saved or invalid
associations, and it refuses `--base`: use `timber base` instead.

To add, correct or remove a base without rebasing, use `timber base`. It accepts
the same forms as `rebase --base` and changes only Timber's metadata, never the
branch, the index or your files:

```sh
timber base my-feature --set origin/main
timber base my-feature --set refs/heads/epic
timber base my-feature --clear
```

Remote bases are checked against the live remote without fetching, so they need
network access. Use `--result-file <path>` for a JSON record of the old and new
base. `timber rebase my-feature --base <ref>` also saves its base while rebasing.

For rebase and merge, missing saved branches require an explicit replacement;
Timber does not silently switch to a configured default.

Saved bases live in private Git worktree metadata,
without changing TOML or tracked files. `ls` remains offline and shows `?` with a
warning for malformed, stale, or unreadable metadata. Repair malformed/unreadable
records before retrying; an explicit rebase base can replace a stale identity record.
If saving fails after Git finishes or pauses, the diagnostic reports that actual
outcome and gives recovery guidance. Timber never resets or aborts to undo it.

`done` uses the saved base to verify integration, including work merged into an
epic branch. Remote bases are refreshed before cleanup; local bases stay local.
A saved branch that no longer exists, such as a parent branch deleted after it was
merged, is ignored: `done` uses the configured or default base with the same
checks. Invalid metadata stops cleanup.
Use `timber done my-feature --base <ref>` for a one-off cleanup target; this never
changes the saved association. Ordinary cleanup requires clean files and proven
publication or integration. Confirmed upstream deletion or explicit interactive
discard can authorize loss of local commits and modified/untracked files; see
[cleanup details](guide.md#finish-a-worktree). Changes to the saved base during
cleanup stop removal.
