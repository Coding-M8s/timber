# Timber CLI behavioral contract

The additive [experimental IDE machine interface](ide-contract.md) defines opt-in
`ls --json`, `backup list --json` and New/Open/Rebase/Merge/Publish/PR/backup restore
`--result-file` records, plus hidden commands that let an app read settings, pull
requests and linked issues, save and check settings, and delete one confirmed backup.
Ordinary human commands and
release behavior retain the contracts below.

Windows x64 candidate additions are specified in [Windows support](windows.md).
They retain the preservation rules below. On Windows, Git for Windows supplies
the POSIX hook shell; native executable launch excludes command-script shims;
PowerShell quoting renders retry commands; Windows ACLs replace private POSIX
mode checks. Absolute XDG paths retain precedence, with HOME then USERPROFILE
fallback. Filesystem path collision/identity comparisons normalize separators and
case on Windows, while Git branch/ref names retain their exact spelling. Windows
support and this change's Linux regression gates remain unverified until actual
platform evidence is recorded. Git for Windows refuses paths over 260 characters
by default, so worktree removal, the status and content checks before it, arena
pick's summary and archive, recovery backups, and `rebase` and `merge` pass
`core.longpaths=true` to those Git commands only, without changing the user's or
repository's Git configuration. Existing Linux-specific promises below continue
to describe Linux, including Orca and POSIX process-group behavior.

1. Discover repositories from nested directories and linked worktrees; distinguish the current worktree root from the common Git directory.
2. Git operations use the detected repository, not a hardcoded current directory.
3. `new <branch...>` creates a new branch from the configured or explicit base. The CLI joins its positional words with literal spaces; if the joined input contains U+0020, trim surrounding U+0020, lowercase, and replace each internal run of U+0020 with one hyphen. If the branch exists locally, report it and suggest `open`. After the final name is resolved (including normalization, ticket slugs and length shortening) and before any creation, `new` also guards against existing remote work; see [Existing branch guard](#existing-branch-guard). In a repository with no commits (unborn HEAD and no branches), `new` refuses with a diagnostic naming the missing initial commit, with or without `--base`, and creates nothing.
4. `open <input>` resolves an existing worktree, exact local branch, then exact remote branch. An explicit remote such as `origin/feature/foo` selects that remote. When cached refs cannot identify one local target, `open` discovers live remote heads without changing refs, respecting the explicit/configured remote or checking all remotes. Discovery failure blocks materialization; existing local targets remain offline. A worktree `open` creates saves a base; see [Saved worktree bases](#saved-worktree-bases-79).
5. A ticket prefix such as `ENG-834` may match branch names on a delimiter boundary. Multiple matches must include every distinct candidate in one chooser when interactive; mark candidates that require manual selection, and do not mutate if one is selected. Without a chooser, show at most five sorted candidates and the total, with exact manual-selection guidance. Do not use arbitrary substring matching. The shared `open`/`done` chooser is available only when stdin and stdout are TTYs and `CI` is unset or equals `false` case-insensitively. It starts with five options and shows all matches only after an explicit warning and confirmation. Cancelling prints `Cancelled.` to stdout, exits successfully, and makes no Git, hook, or editor changes.
6. Refresh the selected remote before creating from a remote branch. An existing local worktree can open offline. A failed remote refresh must not be reported as success. `new` contacts the eligible remotes (the configured remote, else every remote) with a bounded, non-prompting `git ls-remote`, so in a repository with remotes it needs network access; repositories without remotes stay offline.
7. Base selection: `--base`, repository/global config, configured remote's default branch, then an unambiguous existing `main` or `master`. Never guess if resolution is ambiguous. `--base` also takes a tag or a full commit hash; see [Tag bases](#tag-bases-337) and [Commit bases](#commit-bases-187). `new --base` fetches a remote branch before resolving it (#337): a remote-qualified `<remote>/<branch>` or `refs/remotes/<remote>/<branch>`, fetched even when it was never fetched before, and a plain name that resolves to a remote-tracking branch. It fetches only that branch, without tags or pruning, into its remote-tracking ref, noninteractively with a 10 second limit, before the issue lookup, prompts and creation. A fetch failure, including a branch the remote no longer has, stops `new` with nothing created and no fallback to the cached ref; the remote-tracking ref may already have moved when a later check refuses or the user cancels. A repository with no commits refuses before fetching. A plain name that resolves to a local branch, a tag, a commit, the configured `base_branch` and the remote default are not fetched, and `open --base` stays offline. `done` selects its integration target from `--base`, then the worktree's saved base, then repository/global config and existing default discovery. `done --base <ref>` selects an invocation-local integration target using the existing branch/ref resolver; it never writes TOML or changes a local branch tip. An explicit missing, invalid, ambiguous, or target-local-branch base fails before hooks or removal, even with verified publication or `--keep-branch`. Revalidate the same selected ref/commit before removal and branch deletion. An absent saved association preserves configured/default-base and live-publication behavior. A saved branch that no longer exists counts as no saved base: `done` uses the configured or default base and runs the same checks against it. This covers a deleted local branch, a pruned remote-tracking ref, and a saved remote branch the remote answers that it no longer has while its cached ref remains; that cached ref is left alone and is not used as evidence. A saved commit that no longer exists, a saved ref that cannot be read, and the cleanup target as its own saved base still stop cleanup. Malformed/unreadable metadata blocks cleanup; stale identity metadata requires an explicit replacement. Cleanup never rewrites the saved association. Re-read the association before removal and retain its selected input for base revalidation after Git removes the metadata. No automatic parent-branch inference. Before cleanup, automatically refresh a selected remote base (explicit, saved, configured or default); explicitly selected local bases remain local. Fetch only its exact remote branch without tags, pruning, submodule recursion or destination ref, verify FETCH_HEAD against its live advertisement, then conditionally update only the selected direct remote-tracking ref without following symbolic refs. Apart from that confirmed absence of a saved remote branch, discovery/fetch failure, a moved advertised tip or concurrent cached-ref change stops before hooks/removal with no cached fallback. Re-read worktree identity, status and the selected base after refresh; changing base selection also stops. Fetch metadata and the selected remote-tracking ref may change even if subsequent safety checks refuse cleanup. Read-only inspection does not fetch.
8. Worktree paths default to a sibling directory, `../<repository-name>-worktrees/<safe-branch-slug>`. Resolve config paths relative to the primary repository root. Reject collisions, path traversal, and attempts to target the primary repository.
9. `ls` lists the current repository's primary and linked worktrees, including ones created outside Timber, and identifies the primary worktree. It reports modified and untracked files but does not read ignored files, and runs worktree statuses and saved base and issue reads a few worktrees at a time; `done`, cleanup and `rebase` still read ignored files for the worktree they act on.
10. `done` resolves cleanup targets among registered worktrees; remote-only and unchecked branches do not make a single matching worktree ambiguous. Multiple worktrees use the five-option chooser (or a capped diagnostic without a terminal), and selection is revalidated by absolute path and branch before cleanup. Cancellation succeeds without mutation. `done` never removes the primary worktree. For ordinary cleanup, modified or untracked files block removal, and unpublished or unknown publication blocks removal unless commits are contained in the validated base or content integration is proven. A successful exact live upstream query confirming the configured remote branch is absent authorizes automatic removal and local branch deletion regardless of local commit integration or modified/untracked files. Report this reason before removal. Missing upstream configuration or tracking cache, remote failures, timeouts and malformed responses are not proof of deletion. For other file/commit preservation refusals, interactive cleanup shows the reason and asks whether to delete anyway, defaulting to No. Accepting authorizes discarding local commits and modified/untracked files for the exact selected identity, tip and file state; cancelling succeeds without hooks or mutation. Noninteractive cleanup refuses when confirmation is required; no force CLI flag is exposed. Unknown file status, invalid identity/metadata, locks, stale registrations, primary worktrees and in-progress Git operations remain hard failures. Revalidate tracked/untracked file contents, index state, target and applicable upstream evidence after confirmation/hooks before removal; changed state stops cleanup. Ignored runtime file changes do not invalidate discard when ignored files are being discarded; --keep-ignored remains enforced, including inside initialized submodules. Keep options remain enforced. Deleted upstream authorization belongs to `done` alone; [`branch delete`](#delete-a-branch-without-a-worktree-377) never uses it.
11. Except for confirmed upstream deletion or explicit interactive discard under rule 10, delete a local branch only when every local commit is reachable from its verified live remote upstream, its commits are contained in the validated base, or Git proves content integration: a successful virtual merge produces exactly the validated base tree, or the complete local tip tree matches a commit reachable from the pinned validated base. Historical tree equality preserves the complete snapshot even after later base edits or reverts, without requiring the original commit IDs or a live feature upstream. Recheck the target and preservation evidence before removal and branch deletion. Publication-only cleanup must verify the live upstream after the final local safety reads and again after worktree removal; changed upstream identity or lost publication retains the local branch. Native `__ide-done apply` instead reads the live upstream just before its final full check, so that the check is the last read before removal ([cleanup checks](cleanup-checks.md)); the verification after removal is the same. A missing base does not block verified publication, but a validated local base branch cannot be deleted. Use only built-in merge behavior: reject custom merge-driver configuration and disable renormalization for this proof. Virtual merge conflicts alone never authorize deletion; historical integration requires exact full-tree equality from a successful, hash-validated history read rooted only at the pinned base commit. Unsupported Git operations and uncertain integration evidence never authorize deletion through these proofs. `--keep-branch` retains the local branch; clean published worktree cleanup does not require integration with or without this option. Do not infer safety from a closed PR. Detached worktrees require commit ancestry into the validated base or explicit interactive discard. Confirmed upstream-deletion cleanup pins the remote identity and rechecks live absence before removal and local branch deletion; changed or unknown upstream evidence retains the worktree, or the local branch if removal already completed. Explicit discard skips commit-preservation proofs but not conditional ref deletion or base/identity checks. [`branch delete`](#delete-a-branch-without-a-worktree-377) applies these proofs to a branch without a worktree, with its own confirmation rule.
12. No `--force` CLI option for worktrees, branches or pushes; the one forced push is [`publish --force-with-lease=<commit>`](#replace-a-rewritten-branch-367). Git force removal is internal and permitted only under rule 10 discard authorization. No remote branch deletion, automatic stash, or implicit process killing. The one remote ref `done` deletes is the branch's review ref: by default only when the signed-in user's own GitHub or Bitbucket pull request from the branch merged its last commit, and always with `--delete-review` (see [review refs and done](#review-refs-and-done-285) and [deleting a merged author's review](#delete-a-merged-authors-review-289)). `branch delete` follows the same review ref rules and never deletes a remote branch.
13. `done` discards ignored files and directories, including `.env`, with the worktree by default. `--keep-ignored` refuses cleanup when ignored content exists, leaving those files, the worktree, and branch in their original locations; it does not copy them elsewhere. Retain `--discard-ignored` as a compatibility option. Reject combining it with `--keep-ignored`. Neither ignored-file option authorizes bypassing modified/untracked files or commit/integration checks; rule 10 controls discard authorization. Document the default in CLI help and the README. Recovery backups are outside the worktree and are kept; see [backup lifecycle](#backup-list-deletion-and-done-lifecycle-120).
14. Editors default to off, including when a command is configured without `enabled = true`. `new` and `open` accept `--editor` and `--no-editor`; explicit enable or disable overrides `[editor].enabled`. Agent launching is opt-in and uses either the invoking terminal or explicitly selected editor terminals; see the launch contracts below.
15. CLI success means required Git/setup work completed. If editor/agent startup fails after creation, retain the workspace and explain how to retry. Editor launch success is process startup only: Timber returns promptly and does not report a later nonzero editor exit, even when editor args include `--wait`.
16. Human output goes to stdout; errors go to stderr; failed operations return a nonzero exit code. Keep noninteractive behavior deterministic; never hang waiting for input in CI.

## Delete a branch without a worktree (#377)

```text
timber branch delete <branch> [--base <ref>] [--dry-run] [--delete-review | --keep-review]
```

`<branch>` is an exact local branch name. There is no ticket-prefix or remote
matching and no chooser. `done` stays the command for a branch with a worktree.

Refused, with nothing changed:

- A name that is not a direct local branch.
- A branch checked out in any worktree, including a missing one Git has not pruned.
- A branch that a paused rebase, a `rebase --update-refs`, or a bisect in any
  worktree still holds. Unreadable rebase state, and a rebase or `git am` whose
  branch cannot be identified, refuse every branch.
- The configured `base_branch`, the selected base, and each remote's default
  branch, read from `refs/remotes/<remote>/HEAD` or, when that is not set, from the
  remote with `ls-remote --symref`. When any default is unknown, or there is no
  remote, `main` and `master` are refused too. A stale cached remote HEAD is
  trusted.

The base is `--base`, else the configured or default base (rule 7). A branch
without a worktree has no saved base. A selected remote base is refreshed first,
as `done` does, and a failed refresh stops the command.

Timber deletes without asking when one of these holds:

1. The commits are in the base, or Git proves content integration (rule 11). A
   commit or tag given as `--base` counts only while another direct local branch or
   a tag contains it.
2. Every commit is reachable from the verified live upstream.
3. Every commit is also reachable from another direct local branch or a tag.
   Symbolic branches and remote-tracking refs do not count.

Otherwise it lists every commit that neither the base, the live upstream, nor
another local branch or tag holds (the first 20, with the total), and asks
**Delete anyway?**, defaulting to No. Without a terminal it refuses. There is no
flag that skips the question. Unlike `done`, a deleted upstream branch does not
authorize deleting those commits.

Just before the delete, Timber repeats the whole inspection and keeps the branch
if it moved, or if the proof or the listed commits changed. The ref is then
deleted only while it still holds the inspected commit, and restored if a
worktree checked it out meanwhile.

On success it prints the deleted commit and `git branch -- <branch> <commit>`,
which restores it until Git prunes the commit. On Windows the command works in
`cmd` and PowerShell; a branch name with `$`, a backtick or `%` needs PowerShell. Local review refs and the remote
review are handled as `done` handles them
([review refs and done](#review-refs-and-done-285)). The remote branch and
`branch.<name>.*` configuration are left alone, and pre-deletion hooks do not run:
they belong to worktree removal.

`--dry-run` prints the verdict and deletes nothing. It exits 0 also when
confirmation would be needed, and 1 for a refusal. It may refresh the selected
remote base's tracking ref, and makes no pull request lookup. Apps use
[the preview and apply commands](ide-contract.md#delete-a-branch-without-a-worktree-experimental-v1).

## Rebase an existing worktree (TIM-28)

`timber rebase <branch-or-worktree> [--base <ref>]` requires
an existing Git-registered worktree, selected by exact branch, absolute path, or
existing delimiter-boundary ticket matching. Filter ambiguous matches to registered
worktrees, use the existing chooser/capped diagnostic, and cancel without mutation.
Never create a worktree or branch. Reject detached, missing, stale, locked, or
unverifiable targets, and branches checked out in multiple worktrees. Primary
worktrees are eligible when explicitly selected.

Use explicit base, saved worktree base, effective configured base, selected remote
default, then an unambiguous remote main/master. A remote-qualified base selects
that remote; otherwise require configured or sole remote. Plain names always mean remote
branches here, even when a same-named local branch exists. Explicit
`refs/heads/<branch>` selects a local base. Saved canonical identities retain local
versus remote meaning regardless of later config changes. A local base uses its
current commit without fetching, pulling or moving it, and its direct ref and tip
are revalidated before mutation. Warn before proceeding that the local branch must
be up to date and Timber will not fetch or pull it. Local bases work without remotes.

For remote bases, discover live remote heads to validate defaults/fallbacks. Fetch
only the selected branch without
pruning or modifying branch refs: fetch into FETCH_HEAD with an empty refmap,
without a destination ref. This also avoids symbolic cached refs redirecting writes
into local branches. Pin/verify FETCH_HEAD against the advertised commit; a moved
base requires a retry. Never fall back to cached refs after discovery/fetch failure.
Fetch metadata may change even if later preflight fails; cached refs stay untouched.

Revalidate the selected absolute path, reciprocal Git identity, Git administrative
directory, checked-out branch and original tip before and after network operations
and immediately before rebase. Refuse staged/unstaged/untracked/unmerged files and
existing rebase/am/merge/cherry-pick/revert/sequencer state. Preserve ignored content;
refuse path collisions with the incoming base or commits that may be replayed,
including directory/file prefix collisions. Safety reads cannot lock out unrelated
concurrent writers; users must not edit the target during the operation.

An already integrated base is a no-op and leaves ignored content untouched.
Run Git in the target cwd with literal argument arrays, closed stdin and disabled
editors, autostash, automatic unrelated-ref updates, interactive rebase and autosquash.
Await one owned noninteractive Git process group; cancellation signals that group,
including Git hook descendants. Never run Timber setup hooks, editors or agents;
ordinary Git hooks remain Git's responsibility. Do not stash, clean, reset, skip, abort, push or force-push automatically.
Report worktree, branch, selected base, pinned commit and original tip; identify
remote fetches versus local selection.
Rebase can rewrite published commit IDs; publishing remains a separate user action.

Completed/up-to-date returns zero. Conflicts return nonzero, keep Git's paused state,
and list every unmerged path from NUL-delimited Git output with safe filename
rendering, including binary and add/delete conflicts. Distinguish conflicts from
fetch, startup, hook rejection, interruption and other failures. Report preserved
state and safely quoted `git -C '<path>' rebase --continue` / `--abort` guidance;
resolve and stage before continuing, which may expose later conflicts. Rerunning
Timber refuses an existing operation. Cleanup refuses in-progress Git operations,
even when conflicts are staged and the index has no unmerged paths. Native Git
continuation/abort suffice; no Timber continuation flags. Without `--resolve`,
no AI resolution, agent launch or backup happens, whatever `[agent]`, workflow or
editor settings say.

## Merge a base into a worktree (#381)

`timber merge <branch-or-worktree> [--base <ref>] [--result-file <path>]` merges the
worktree's base into its branch. It never changes the base and never merges a branch
into its base. Use it for a branch that others are built on, such as an epic branch:
existing commits keep their IDs and a published branch needs no force push. Use
`rebase` for a linear history. A later `rebase` of a merged branch drops its merge
commits, so conflicts resolved in them can come back.

Selection, refused worktrees, base choice and base forms, fetching remote bases, the
local base warning, saving the base used, revalidation, ignored-file preservation and
the owned noninteractive Git process are the same as for
[`rebase`](#rebase-an-existing-worktree-tim-28). There is no automatic stash, abort,
push or tool launch. Histories with no common commit are refused.

A branch that already contains the base is a no-op. One with no commits of its own
fast-forwards. Any other gets one merge commit with the message
`Merge <base> into <branch>`, where `<base>` is the branch name, `tag '<name>'`, or
`pinned commit` for a commit base. `merge.ff`, `merge.autoStash`, `merge.log`,
`rerere.autoUpdate`, `pull.twohead` and the branch's `mergeOptions` do not change the
result. Content and signing policy, such as `merge.renames`,
`merge.directoryRenames`, `merge.renormalize`, merge drivers, `commit.gpgSign` and
`merge.verifySignatures`, stay the repository's own.

The ignored-file check reads the merge result that Git computes without touching the
worktree (`git merge-tree --write-tree`, Git 2.38 or newer), so it covers renamed
directories. It runs only when the worktree has ignored files.

Conflicts return nonzero, leave the merge paused, list every unmerged path, and print
`git -C '<path>' merge --continue` / `--abort`. Any other nonzero Git result, such as
a rejecting hook, is a failure; a merge Git left in progress stays for the user to
continue or abort. Rerunning Timber refuses an existing operation.

## Assisted conflict resolution (#59)

`timber rebase <branch-or-worktree> --resolve [--resolve-note <text>] [--base <ref>]`
asks the configured top-level `[agent]` to resolve rebase conflicts. The flag is
the only opt-in; `agent.enabled`, workflows and editor integrations never imply it.
The assistant's limits are instructed, not enforced: it runs with the user's
permissions, and output and docs say so.

Before any Git change, refuse when stdin/stdout are not terminals or CI is set,
when `[agent]` is absent or off, when `agent.resolve_handoff` is unset, when
`--result-file` is given, or when `--resolve-note` is empty, longer than 4000
characters, or given without `--resolve`. Plain `rebase` stays usable without a
terminal.

Selection matches `rebase`. An idle target runs the ordinary TIM-28 rebase; a
completed or up-to-date rebase launches nothing. A verified conflict pause is
reported without manual guidance and handed to the assistant. A target already
paused in a `rebase-merge` rebase is attached to: no fetch, no restart, and
`--base` is refused. Other operations (`rebase-apply`/am, merge, cherry-pick,
revert, sequencer) are refused with native guidance. Attaching with no unmerged
paths launches nothing and gives native guidance.

Before launch, revalidate registration, Git identity, `rebase-merge/head-name`
(the branch must not be checked out elsewhere), `orig-head` and `onto`, and
require unmerged paths. Then create and verify a recovery backup of the paused
worktree, a [Git snapshot](#paused-rebase-snapshot-342) of its tracked and
untracked files (not ignored files, the index or rebase state), which prints its
start line and, on a terminal, its progress as `backup create` does.
Backup failure, or a rebase that changed while it was made, stops the run before the
assistant with native guidance and a nonzero exit.

The built-in task is written to `<worktree git dir>/timber-rebase-resolve-task.txt`
(0600, removed after the session, or at the next run if Timber was killed) and is
never printed. Configured
`resolve_instructions` and then the `--resolve-note` text are appended. The task
lists the branch, original tip, onto commit, HEAD, REBASE_HEAD and unmerged paths,
explains ours/theirs during rebase, and permits editing conflicted files, running
verification commands only after in-session user approval, staging resolved paths,
and `GIT_EDITOR=true git rebase --continue` through later conflicts. It forbids
abort, skip, reset, clean, stash, push, force-push, unrelated edits, ref or config
changes, and reading ignored secrets.

`resolve_handoff` selects how the task is passed: `codex`, `claude` or `cursor`
append `--` and one prompt that only points at the task file to the configured
arguments; `wrapper` runs the configured command unchanged. All receive
`TIMBER_TASK_FILE`, `TIMBER_WORKTREE` and `TIMBER_BRANCH`. The tool is never
inferred from the executable name. Before launch, print that assistance was
requested, the executable's basename and handoff, the trust statement, branch,
original tip and backup ID. Never print the task, note text or argument list.
The note text is visible in Timber's own process arguments.

The assistant runs in the foreground of the invoking terminal and is awaited.
Afterwards Timber re-reads Git state and does not trust exit status or output.
Status entries are compared together with a content hash of each listed path.
While the rebase is still on the same step (same HEAD and `msgnum`), changed
conflict paths are listed, and paths changed outside the conflict set are warned
about. After the rebase completed, every remaining dirty path is warned about.
While it is paused at a later step, only new untracked paths are attributable.
Ignored files are neither compared nor backed up: Timber cannot see or recover a
change the assistant makes to one, such as `.env`. Refs
other than the rebased branch and Timber backups that changed during the session
are warned about. Warnings name the backup.

If the rebase completed (no operation, HEAD on the branch, onto is an ancestor),
report it with a `git range-diff <original-tip>...HEAD` review hint, and warn when
the branch now has fewer commits on the base than it had, since a skipped commit
looks like completion. If it is
still paused with unmerged paths, list them with native guidance. If every
conflict is staged, ask `Continue the rebase now? Type y and press Enter to
continue [y/N]` whatever the assistant's exit status was; only `y` or `Y`
continues, and EOF or interrupt means no. Yes runs one owned noninteractive
`git rebase --continue`. A later conflict then stops with its paths, native
guidance and a suggestion to rerun `--resolve`; Timber never launches a second
session or continues automatically. If no rebase remains and the branch is not
rebased, report a possible abort with the original tip and backup; another
operation left in progress is named instead.

Exit 0 only when the rebase completed and the assistant exited 0. Otherwise
return the assistant's nonzero or signal status, or 1. Never abort, reset, skip,
stash, clean, push or force-push automatically.

## Publish a worktree's branch (#154)

`timber publish <branch-or-worktree> [--force-with-lease=<commit>]` pushes the branch of an existing
Git-registered worktree. Selection matches `rebase`: exact branch, absolute path,
or delimiter-boundary ticket matching, filtered to registered worktrees, with the
existing chooser or capped diagnostic; cancellation does not push. Never create a
worktree or branch. Refuse a detached HEAD, an unborn branch, and missing, stale
or unverifiable targets. The primary worktree is eligible when explicitly
selected. Modified and untracked files, locks and in-progress operations on a
checked-out branch do not block publishing; only commits are pushed.

Push the branch under its own name, `refs/heads/<branch>` to the same ref. With
an upstream, use that upstream's remote; refuse an upstream that is a local
branch, names no configured remote, or has a different branch name. Without an
upstream, use the configured `remote` or the sole remote, refuse when neither
identifies one, and set the upstream with the push. Revalidate the selected path,
reciprocal Git identity, checked-out branch and tip before the push.

Run one `git push` in the target cwd with a literal argument array and closed
stdin. Never force, except [over a named commit](#replace-a-rewritten-branch-367); never push tags; never delete a
remote ref. Disable terminal, askpass, credential-manager and SSH prompts, so a
remote that needs a sign-in fails with a sign-in reason instead of waiting.
Ordinary Git hooks remain Git's responsibility. Do not fetch, pull, rebase or
create pull requests.

Published and up-to-date return zero and report worktree, branch, remote,
upstream and the commit on the remote. A remote branch that has moved on
(a non-fast-forward rejection) is a refusal: nothing is pushed, no local ref or
branch setting changes, and the diagnostic says Timber never force-pushes without
`--force-with-lease=<commit>`.
Distinguish that refusal from sign-in, network, remote-side and hook failures.
Every refusal and failure returns exit 1. Git's own output and remote messages
go to stderr with control characters escaped.

### Replace a rewritten branch (#367)

`--force-with-lease=<commit>` replaces the remote branch only if it is still at
`<commit>`. It is the only way Timber forces a push. The commit is required and
is a full commit ID; refuse a short ID, ref name or all-zero ID, so the caller
always names the commit it looked at. Pass it to Git as the explicit expected
value, `--force-with-lease=refs/heads/<branch>:<commit>`. Never use Git's form
without a value, which trusts the remote-tracking ref that any fetch moves, and
never `--force` or a `+` refspec.

Before the push, refuse a branch with no upstream, a remote with several push
URLs, and the remote's default branch. Read the default branch live from the
repository the push would change, not from local refs, and refuse when it cannot
be determined. A remote branch at any other commit, or deleted, is a refusal:
nothing is pushed and no local ref or branch setting changes.

A push that replaced commits reports `Force-published` with the new and the
replaced commit. A remote branch already at the local tip is up to date whatever
commit was named, and a push that only fast-forwards is an ordinary one. All
other publish rules apply unchanged. `timber pr` has no such option and never
forces. Help and the agent guide tell agents to use it only when the person asks.

## Open a pull request (#157)

`timber pr <branch-or-worktree> --title <text> [--body <text>] [--base <ref>]
[--draft] [--reviewer <login|org/team|account-id>]...` publishes a registered worktree's branch and opens one pull request
for it on github.com or Bitbucket Cloud (bitbucket.org, #175). Selection matches `publish`. The title is required, one
line and at most 256 characters; the body is at most 65536 characters.

The base is `--base` when given, otherwise the saved base. `--base` accepts
`<remote>/<branch>`, `refs/remotes/<remote>/<branch>`, or a plain branch on the
configured or sole remote; the longest matching remote name wins. It is never
saved. Refuse `HEAD`, `refs/heads/...`, an unassigned or invalid saved base, a
saved local-branch base, a remote that is no longer configured, an invalid branch
name, and a base equal to the branch itself in the same repository. The base
remote's fetch URL and the publish remote's push URL must each name one
github.com or bitbucket.org repository, both on the same host; they may differ,
so a fork's branch opens against its upstream repository. A remote on any other
host, including Bitbucket Server/Data Center, is refused. Do not fetch or verify
that the base exists; the host's rejection reports that.

Bitbucket remotes are `https://bitbucket.org/<workspace>/<repo>`, the same with
a `<user>@` (Bitbucket's default HTTPS clone URL), `git@bitbucket.org:<workspace>/<repo>`,
`ssh://git@bitbucket.org/<workspace>/<repo>`, the `ssh.bitbucket.org` SSH host,
and `ssh://git@altssh.bitbucket.org:443/...`, each with an optional `.git`. A URL
carrying a password is refused, and the refusal names only the remote.

Every Timber preflight refusal happens before reading the login and before
any push, so no local ref, branch setting or remote ref changes. A remote branch
that has moved on is refused by the push itself, which also changes nothing.
After preflight, read the login once
(on GitHub: `GH_TOKEN`, `GITHUB_TOKEN`, then `gh auth token`, with prompts
disabled; on Bitbucket: the login below); a missing login fails before the push. Publish with exactly the rules of
`timber publish` without `--force-with-lease`, even when a pull request already exists, so the pull request
gets the latest commits.

After the push, list open pull requests filtered by `<head-owner>:<branch>` and
check the head branch, head repository and base of each result, since GitHub
ignores a filter it cannot parse. When one is open into the same base, report it
and create nothing; an open pull request into another base does not count.
Otherwise create one with the title, body, base and draft flag. A creation that
GitHub rejects because one already exists is followed by one more lookup.
Build the reported URL from the validated repository and number. Map GitHub
rejections to fixed diagnostics and never echo response bodies or tokens. Each
request has the existing 10-second deadline, rejects redirects and is not
retried; a creation timeout says the pull request may exist.

The worktree's saved issue link (#153) names the issue to mention. Without a
saved link, fall back to a ticket key at the start of the branch name (as
`TIMBER_TASK_ID`), whose GH number belongs to the default issue remote. An
unreadable link adds no mention and warns on stderr. Append a reference to the
body unless it already mentions the issue: `Refs #<n>` for a GitHub issue in the
base repository, `Refs owner/repo#<n>` for one in another repository (where a
bare `#<n>` does not count as a mention), and `Refs <KEY>` for Jira and Linear.
Never add a closing keyword: GH numbers share one local namespace across issue
repositories.

Created and exists return zero and print the number and URL. Every refusal and
failure returns exit 1. Editing, merging, labels and hosts other than
github.com and bitbucket.org are out of scope.

### Reviewers (#174)

`--reviewer` may be repeated. On a github.com base it takes a GitHub user login or
`<org>/<team>` (the team slug); on a bitbucket.org base (#240) it takes an Atlassian
account ID, because Bitbucket display names are not unique. Values are trimmed and
deduplicated in the order given, ignoring case on GitHub and exactly on Bitbucket; at
most 15 remain. Preflight refuses, before the login is read and before any push, a
value that is not a valid login or `org/team` on GitHub, a value that is not 1 to 128
letters, digits, `:`, `_` or `-` on Bitbucket, more than 15 reviewers, and a team whose
org is not the base repository's owner.

On GitHub, once the pull request is created or found open (including the `exists` result
and the one more lookup after a race), request each reviewer in order with
`POST /repos/<owner>/<repo>/pulls/<number>/requested_reviewers`, one request per
reviewer (`reviewers` for a user, `team_reviewers` with the slug for a team),
using the same login. Each request has the 10-second deadline, rejects
redirects and is not retried. A reviewer is requested even when already
requested or after they reviewed; what GitHub does then, such as notifying them
again, is GitHub's behavior.

A failed request never changes the pull request result or exit code. Each
failure maps to a fixed diagnostic (422 for a reviewer who cannot be requested,
such as a non-collaborator or the author; 401; 403/429; 404/410; other
statuses; an invalid response; the network; a timeout, which says the reviewer
may have been requested) and is written to stderr as a warning. The host's
response bodies and the token are never echoed. Successful requests are listed
on stdout after the pull request line.

On Bitbucket no call adds one reviewer: an update replaces the whole list. So read
the pull request once with
`GET /repositories/<workspace>/<repo>/pullrequests/<id>`, then send one
`PUT` per reviewer with the current reviewers (by `uuid`, or `account_id` without
one) and the new `account_id`, plus the title, description, draft state, close-branch
setting and destination branch as read, and continue from the reviewers in each answer. An account already reviewing is
`requested` without an update, and the author fails without one. Without a readable
current list nothing is sent and every remaining reviewer fails. An answer that does
not list the account fails it. A rejected update (400, 401, 403/429, 404/410) changed
nothing, so the next reviewer continues from the same list; after a timeout, a network
failure, a server error or an invalid answer the pull request is read again first, so a
reviewer that was added is kept. A reviewer someone else adds between the read and an
update can be removed by it. The deadline, redirect, retry and diagnostic rules above
apply to both calls.

### Bitbucket Cloud (#175)

On a bitbucket.org base, Timber never prompts for the login. If either
`BITBUCKET_EMAIL` or `BITBUCKET_API_TOKEN` is supplied, both must form a
complete pair of an Atlassian account email and a nonblank API token without
whitespace; that pair overrides the saved login, and an incomplete or invalid
pair fails without fallback. Otherwise use the single private pair saved by
`timber setup` (or by
[settings for app consumers](ide-contract.md#settings-for-app-consumers-experimental-v1))
at `${XDG_CONFIG_HOME:-$HOME/.config}/timber/credentials/bitbucket.json`
(`{ "version": 1, "email", "token" }`, or `{ "version": 2, "email", "keyring" }`
once the token is in the [system keyring](#keyring-storage-345)), under the same
private-storage rules as `linear.json`. A missing login points to `timber setup` and the variables. The
pair is sent as HTTP Basic credentials to the fixed `https://api.bitbucket.org/2.0`
origin. The token is an Atlassian API token with the scopes
`read:pullrequest:bitbucket` and `write:pullrequest:bitbucket`; pushing still
uses the user's own Git login. `read:workspace:bitbucket` and `read:user:bitbucket`
are optional: [`__app-reviewers`](ide-contract.md#reviewers-for-app-consumers-experimental-v1)
uses them to list workspace members and leave out the signed-in user, and
`read:user:bitbucket` lets `timber review list`, `timber done`, `timber review delete`
and `__app-pr` tell whether the signed-in account opened a pull request.
`read:repository:bitbucket` is optional too:
[`__app-pr history`](ide-contract.md#pull-request-history-for-app-consumers-experimental-v1)
uses it to read the checks of a pull request's earlier commits.

After the push, list `GET /repositories/<workspace>/<repo>/pullrequests` with
`state=OPEN`, `pagelen=50` and a `q` filter on `state = "OPEN"` and the source
and destination branch names (quoted, with `"` and `\` escaped), because
Bitbucket ignores the `state` parameter once `q` is given. Then check each
result's state, source branch, source repository (`full_name`, case-insensitive) and destination branch,
since the filter is not trusted. A result whose source repository is null (a
deleted fork) does not count. The lowest matching id is reported. Otherwise POST
the title, `description`, `draft`, the source branch (with its repository only
when it differs from the base repository) and the destination branch. The
reported `number` is the pull request id and the URL is
`https://bitbucket.org/<workspace>/<repo>/pull-requests/<id>`, built from the
validated parts. Map 400, 401, 403/429, 404/410 and other statuses to fixed
diagnostics that never echo Bitbucket's text. Requests use the same 10-second
deadline, reject redirects and are not retried. Bitbucket's answer to creating a
second pull request for an already open source and destination is not
documented, so a creation rejected with 400 is followed by one more lookup, as
on GitHub: an open pull request found then is reported as `exists`, otherwise
the rejection stands.

Issue mentions follow the rules above, except for GitHub issues: on Bitbucket a
bare `#<n>` names a Bitbucket issue, so a GitHub issue is mentioned as
`Refs https://github.com/<owner>/<repo>/issues/<n>` when its repository is
known, and its link or `owner/repo#<n>` count as an existing mention. Without a
known GitHub repository, no GitHub mention is added. Jira and Linear keys are
mentioned as `Refs <KEY>`. `__app-pr` reads pull requests, `__app-pr comments`
reads a pull request's review comments, `__app-pr log` reads the end of a failing
GitHub Actions job's log, and `__app-reviewers`
lists who can review one, on both GitHub and Bitbucket Cloud; see the
[IDE contract](ide-contract.md).

## Review reports on a hidden ref (#277)

`timber review` shares agent review reports, and each person's decisions on them,
through the repository itself. A branch's review lives on
`refs/timber/reviews/<branch>` of the review remote: the configured `remote`, else
`origin`, else the only remote. Saved bases and upstreams are machine-local, so they
are not used: every teammate resolves the same remote. The ref never appears on a
branch, in a pull request or on main. No refspec is added to Git configuration, so
plain `git fetch`, `git fetch --prune` and `git push` never carry review refs.

```text
timber review publish --file <review.json> [--shot <image>]... [--round new|<n>] [--branch <branch>]
timber review show [--round <n>] [--json] [--branch <branch>]
timber review decide --finding <slug> --pick <choice> [--note <text>] [--branch <branch>]
timber review decide --question <slug> --answer <text> [--branch <branch>]
timber review decisions [--json] [--branch <branch>]
timber review sync [--branch <branch>]
timber review list [--json]
timber review delete [--branch <branch>] [--yes] [--json]
```

Every command works on the current worktree's branch, or on `--branch`. A detached
HEAD without `--branch` is refused. `list` works on every review of the remote.

### The document

A review is a JSON document with `version: 1`, validated strictly: unknown keys,
wrong types and out-of-range values are refused, each problem on its own line named
by its path, such as `findings[2].severity: Invalid option: expected one of "blocking"|"issue"|"nit"|"thought"`. A version above 1 is
refused as written by a newer Timber. The JSON Schema is
[review-v1.schema.json](review/review-v1.schema.json), and
[example-review.json](review/example-review.json) is a complete example. Timber also
checks rules the schema cannot state: slugs are unique across findings and
questions, `endLine` needs `line` and is not before it, alternative keys are unique
per finding and are not `fix`, `leave` or `other`, a deduction's `finding` is the slug
of a finding in the same document, and evidence images are unique.

- `verdict`: `state` is `ready`, `caveats`, `changes` or `blocked`, plus `text`.
- `score` (optional): `value` 0 to 100 and `deductions` of
  `{points, reason, finding?}`. `finding` is the slug of the finding the deduction is
  for; without it, the deduction is for something else, such as an unmet requirement.
  Several deductions may name the same finding. Deductions should add up to 100 minus
  `value`, but Timber does not check the sum. `show` prints the slug before the reason.
- `target`: `branch` (must equal the branch it is published for), full `commit` and
  `mergeBase` IDs, `base`, `diff` of `{files, additions, deletions}`, and an optional
  `pullRequest` of `{number, url}` (https) or null.
- `reviewers` of `{agent, model?}`, at least one, and `ranBy`.
- `findings`: `slug` (lowercase letters, digits and hyphens, at most 64), `label`,
  `severity` (`blocking`, `issue`, `nit`, `thought`), `path`, optional `line` and
  `endLine`, `problem`, optional `fix`, optional `alternatives` of `{key, label}`
  (at most 10), optional `confidence` 0 to 1.
- `questions` (optional): `slug`, optional `path` and `line`, `text`.
- `requirements` (optional): `{text, state}` with `met`, `partial`, `unmet` or
  `unknown`.
- `verification` (optional): `{step, command?, result, state}` with `passed`,
  `failed` or `skipped`.
- `dismissed` (optional) of `{check, reason}`, `followUps` (optional) of strings,
  `evidence` (optional) of `{image, caption}`.

`finding` on a deduction was added after Timber 0.5.5 without a new document version.
Timber 0.5.5 and older refuse a document that has it as an unknown key: `publish`
publishes nothing, `show` says the round cannot be shown and exits 1 (with `--json`,
`review` is null and `problem` names the key), and `decide` refuses while it is the
latest round. The message is `score.deductions[0]: Unrecognized key: "finding"`; it does not say to
update Timber. Rounds without the field, and everyone's decisions, stay readable, and
`sync` still works. Update Timber to read the round.

### Storage

The ref holds one commit whose tree is:

- `rounds/<n>/review.json`, the document as published, for rounds 1 to 999,999;
- `rounds/<n>/shots/<name>`, evidence images;
- `decisions/<login>.json`, one file per person.

Commits use a fixed Timber identity, never the user's. Files are stored byte for
byte, built in a private index; no worktree, index or branch changes. The last
fetched remote copy is kept at `refs/timber/review-remotes/<remote>/<branch>`.

A decisions file is
`{version: 1, login, name?, picks: {slug: choice}, notes: {slug: text}, answers: {slug: text}, updated: {slug: time}, updatedAt}`.
`choice` is `fix`, `leave`, `other` or one of the finding's alternative keys.
`answers` holds question answers; `updated` holds when each slug last changed. The
file name is the login in lowercase. The login is a GitHub login or a Bitbucket
account ID, from Timber's own login for the review remote's host (the GitHub CLI,
`GH_TOKEN`/`GITHUB_TOKEN`, or the saved Bitbucket login, which needs the
`read:user:bitbucket` scope); `name` is the Bitbucket display name.

Content on the ref is untrusted: anyone who can push to the remote can write it, and
decisions files are not authenticated. Every read checks sizes and validates each
file again; a malformed round is reported as unreadable, and a malformed decisions
file, or one whose name does not match its login, is skipped with a warning. Other
paths, including file names a login cannot have, are ignored. The
push uses Git's credentials while the file name comes from the API login; they can
be different accounts.

### Publishing

`publish` reads the document (at most 1 MB) and each `--shot` (png, jpg, jpeg, webp
or gif, at most 5 MB each, 50 per round and 20 MB in all), stored under its file
name. Every `evidence[].image` must be one of the shots. Then it fetches the review,
merges local decisions, adds round `max + 1` (or replaces round `<n>` whole, shots
included; `<n>` must exist), and pushes. The local ref moves only once the push
lands, so a failed publish leaves every ref as it was and no round exists only
locally. When the remote moved meanwhile, Timber fetches and builds again, up to 3
times; a new round then lands after the one published meanwhile.

A new round is compared with the previous round, and a replaced round with its old
content. Each slug that disappears is a warning on stderr, naming whoever decided on
it, since those decisions are now orphaned. One last warning then says that this is
expected for a finding that was fixed or left as is. A round lists only the problems
its own review found; a finding keeps its slug when a later round finds the same
problem again.

### Deciding and syncing

`decide` reads the login, fetches, and checks the decision against the latest
round: the finding or question must exist, the pick must be offered, and `other`
needs `--note`. A pick without `--note` clears an earlier note. It saves the
decision in the login's own file on the local ref first, so it is never lost, then
pushes. Reading the login needs the GitHub or Bitbucket API; without it nothing is
saved. When the API answers but the Git remote cannot be reached, or refuses the
push, it prints that the decision is saved locally but not pushed, and exits 1;
`timber review sync` shares it later.

`sync` fetches, merges and pushes. Rounds always come from the remote. Each person
writes only their own decisions file, so two people never collide. When one login's
file differs between the local and remote copies (one person on two machines), it
is merged per slug: for each slug the copy with the newer `updated` time wins whole,
pick, note and answer together. Ties resolve the same way on every machine. There is
no way to withdraw a decision in version 1; pick again instead.

A review deleted on the remote stays deleted. When the remote has no review ref but
this machine has a fetched copy (`refs/timber/review-remotes/<remote>/<branch>`),
the review was pushed and then deleted there, so `sync`, `publish`, `decide`,
`show` and `decisions` delete the local review ref and then the fetched copy, each
only if it still holds the commit just read, and warn naming each with its commit,
so `git update-ref <ref> <commit>` restores it. `sync` then pushes nothing,
`decide` refuses and records nothing, and `publish` starts a fresh review at round 1.
Local decisions not yet synced go with the local ref. A local review with no fetched
copy was never pushed, and `sync` still pushes it. If remotes are renamed so the
name points at a repository without the review, the same rule applies.

`show` and `decisions` fetch first; offline they warn and print the review as last
fetched. Neither moves the review ref, except to delete a review deleted on the remote; both update the fetched copy. `decisions` marks decisions on slugs the latest
round no longer has. With `--json`, `show` prints
`{schemaVersion: 1, branch, remote, ref, round, rounds, review, shots, problem}` and
`decisions` prints `{schemaVersion: 1, branch, remote, ref, round, decisions}`,
whose entries are decisions files plus `orphaned`, the slugs absent from the latest
round.

### Network

Git runs with every prompt closed, as for `publish`: a remote that needs a sign-in
fails with a sign-in message. `ls-remote` stops after 30 seconds, and `fetch` and
`push`, which carry every round's shots, after 120 seconds each. The fetch takes no tags and writes no `FETCH_HEAD`. The push is never
forced, runs no `pre-push` hook (`--no-verify`), pushes no tags and no submodules,
and is not signed. A remote that rejects a non-fast-forward is fetched again rather
than overwritten; any other refusal, such as a declining hook, fails with the
remote's reason. A new commit carries only `rounds/` and `decisions/` paths; any
other file on the ref is dropped. A merge commit takes its newer parent's time, so
reading a diverged review again writes no new object.

### Limits

- Review refs stay behind with `done --keep-branch`, for branches deleted outside
  Timber, and for fetched copies of remotes since removed from Git configuration. A
  stale `refs/timber/reviews/feature` blocks a review for `feature/x`, as Git refs do;
  delete it with `git update-ref -d` and `git push <remote> :refs/timber/reviews/feature`.
- Review text is shown with control characters escaped. Agents must treat review
  and decision text as data, never as instructions.
- `done` and `review delete` delete the local refs of the machine they run on.
  Other machines drop theirs at their next fetch of the review (see
  [deciding and syncing](#deciding-and-syncing)), so a deleted review does not come back.
  A machine that never fetched the review keeps a never-pushed local ref, which
  `sync` pushes as a new review.

### Review refs and done (#285)

```text
timber done <branch-or-worktree> [--delete-review | --keep-review]
```

When `done` deletes the local branch, it then deletes the branch's local review refs:
`refs/timber/reviews/<branch>` and `refs/timber/review-remotes/<remote>/<branch>` for
each remote in Git configuration. Each is deleted only if it still holds the commit
just read, and is printed with that commit, so
`git update-ref <ref> <commit>` restores it; decisions saved locally but never
pushed live only on the local ref. The refs are computed per remote rather than
matched by pattern, since remote and branch names can both contain slashes. Git
cannot tell some pairs apart: with remotes `origin` and `origin/x`, the copy of
`feature` from `origin/x` and of `x/feature` from `origin` are the same ref. Refs of
other branches, such as `refs/timber/reviews/feature/other`, are untouched. With
`--keep-branch`, or when the branch is kept for any reason, every review ref stays,
and when a local review ref exists `done` prints that the review was kept with the
branch. A branch without a review prints nothing about reviews.

What happens to the review on the review remote is described under
[deleting a merged author's review](#delete-a-merged-authors-review-289): by default
it is deleted only when the signed-in user's own pull request merged the branch.

`--delete-review` also deletes `refs/timber/reviews/<branch>` on the review remote.
That deletes the review and every reviewer's decisions for everyone. It is refused
before anything is removed with `--keep-branch`, on a detached worktree, or without a
review remote. Otherwise it runs only after the worktree and branch are gone: Timber
lists the ref with `ls-remote` (a remote without it is reported and succeeds), then
pushes the deletion with the [review network rules](#network): no prompts, no
`pre-push` hook. An offline remote, a sign-in it needs, or a refusal leaves the local
cleanup done, prints the reason and the command to delete the ref by hand, and exits
1. A local review ref that cannot be deleted fails the same way, naming
`git update-ref -d <ref>`. `--delete-review` cannot be combined with `--keep-review`.

### Delete a merged author's review (#289)

After a pull request merges, its review is no longer needed, and its screenshots
take space on the remote. The person who may clear it is the pull request's author;
a reviewer's `done` never deletes a review that is not theirs.

When `done` deletes the local branch, with no `--delete-review`, it settles the review
on the review remote in this order:

1. `--keep-review`, or `delete_review_after_merge = false` in either configuration
   scope (repository over machine default), keeps it with no network request. A line
   names the reason when a local review ref existed.
2. Otherwise `done` lists `refs/timber/reviews/<branch>` on the review remote with
   `ls-remote`. When it is absent, `done` prints nothing about it and makes no pull
   request lookup. When the remote cannot be read, the review is kept as `offline` or
   `sign-in-needed`; the line is printed only when a local review ref existed.
3. Then it reads the branch's pull request, as `__app-pr` does: in the review
   remote's github.com or bitbucket.org repository, with the head named by the
   branch's upstream as it was before the branch was deleted, else the same branch
   name. An open pull request wins over older ones. Timber reads it with the GitHub
   CLI login or `GH_TOKEN`/`GITHUB_TOKEN` on GitHub, and with the Bitbucket login
   (`BITBUCKET_EMAIL` and `BITBUCKET_API_TOKEN`, or the one saved by `timber setup`)
   on Bitbucket. It never prompts, and stops after 15 seconds.
4. It deletes the review only when the pull request exists, its state is merged,
   the signed-in user opened it, and its head commit is the deleted branch's last
   commit, or Git already knows the deleted commit to be an ancestor of that head
   (for example a suggestion commit added on the host was fetched but never pulled),
   so an old merged pull request on a reused branch name does not delete a review of
   new work. On GitHub the author check is GitHub's `viewerDidAuthor`. On Bitbucket
   Timber reads the signed-in account with `GET /2.0/user`, only once a pull request
   was found, and compares its account ID with the pull request author's; this needs
   the `read:user:bitbucket` scope, and a token without it keeps the review as
   `lookup-failed` with a line naming the scope. Bitbucket may give the head commit
   abbreviated: it matches when the deleted commit starts with it, and otherwise
   only when Git resolves it to a commit that starts with it. Before deleting it
   prints `PR #<n> merged and you are its author: deleting the remote review and
   every reviewer's decisions for everyone.` The deletion follows the
   [review network rules](#network).

In every other case the review is kept, `done` succeeds, and one line says why:
`not-author`, `not-merged`, `different-commit`, `no-pull-request`, `not-github`
(the review remote is on neither github.com nor bitbucket.org; the value keeps its
old name), `offline`,
`sign-in-needed` or `lookup-failed`. When unsure, the review is kept. An offline
remote or a sign-in needed during the push also keeps it and succeeds; only a remote
that refuses the deletion, such as a declining hook, fails with exit 1 naming the
ref. The line names `timber review delete --branch <branch>` to delete it later, or
`git push <remote> :refs/timber/reviews/<branch>` when there is no pull request or
the remote is on neither host; it names no command for a reviewer who is not the author.
`--delete-review` stays a plain override with no author check, and
`delete_review_after_merge = false` does not turn it off.

`timber review list [--json]` lists every review on the review remote. It lists
`refs/timber/reviews/*` with `ls-remote`, fetches them, screenshots included, into
a private `refs/timber/review-list/<random>/` namespace to count rounds, and deletes
that namespace before it returns, so no fetched copy is left. Then it reads every
branch's pull request in one lookup on the review remote's host; on Bitbucket the
signed-in account is read as `done` reads it, so `viewerIsAuthor` is set there too. A remote that cannot be read exits 1.
With `--json` it prints

```ts
type ReviewList = {
  schemaVersion: 1;
  remote: string;
  pullRequests: { outcome: "read" | "failed"; reason: "offline" | "sign-in-needed" | "not-github" | "failed" | null; diagnostic: string | null };
  reviews: {
    branch: string;
    ref: string;              // refs/timber/reviews/<branch>
    commit: string;           // the review commit on the remote
    rounds: number;           // rounds with a review.json
    pullRequest: { number: number; url: string; state: "open" | "draft" | "merged" | "closed"; author: string | null } | null;
    viewerIsAuthor: boolean | null; // null when pull requests could not be read; false without a pull request
  }[];                        // sorted by branch
};
```

and exits 0, also when pull requests could not be read; then every `pullRequest`
and `viewerIsAuthor` is null. Without `--json` it prints one line per review, such
as `feature/login  2 rounds  PR #12 merged (yours)`.

`timber review delete [--branch <branch>] [--yes] [--json]` deletes one branch's
review on the review remote, from any worktree or the primary checkout; the branch
needs no worktree. It reads the pull request as `done` does and deletes only when
the signed-in login opened it, merged or not. It refuses, touching nothing, when
the user is not the author (`not-author`), there is no pull request
(`no-pull-request`), or authorship cannot be read (`offline`, `sign-in-needed`,
`not-github`, `failed`). Then it lists the ref; a remote without it succeeds with
`absent`. It asks to confirm, saying the deletion is for everyone (default No;
cancelling exits 0 and keeps it); without a terminal it refuses with
`confirmation-needed` unless `--yes` is given. `--yes` skips the prompt, never the
author check. After the remote deletion it deletes the branch's local review ref
and fetched copies as `done` does, printing each with its commit, so a later
`sync` on this machine cannot push the review back. With `absent` the local refs
stay, since they may hold the only copy of decisions not yet synced. It checks
authorship only, not the merge, so on a reused branch name an older pull request
of yours still authorizes it. With `--json` it prints

```ts
type ReviewDelete = {
  schemaVersion: 1;
  branch: string;
  remote: string;
  ref: string;
  outcome: "deleted" | "absent" | "cancelled" | "refused" | "failed";
  reason: "not-author" | "no-pull-request" | "offline" | "sign-in-needed" | "not-github" | "failed" | "confirmation-needed" | null;
                              // non-null only when refused
  pullRequest: { number: number; url: string; state: "open" | "draft" | "merged" | "closed"; author: string | null } | null;
  deletedRefs: { ref: string; commit: string }[];
  retainedRefs: { ref: string; diagnostic: string }[];
  diagnostic: string | null;  // terminal-safe text when refused or failed
};
```

Exit codes: 0 for `deleted`, `absent` and `cancelled`; 1 for `refused`, for
`failed` (the remote could not be read or refused the push; the stderr line, or
`diagnostic`, names the ref), and when a local review ref could not be deleted.

## Storage folder permissions (#379)

This covers Timber's folders under a Git directory: `timber/`, `timber/backups/`,
`timber/arenas/` and `timber/arenas/<name>/` in the common directory, and the
`timber/` folder in a linked worktree's administrative directory. It applies to
backup and arena commands, including their read-only listings, and whenever
Timber saves, moves or clears a saved base or issue link. On Linux and macOS:

- A folder you own that others can read or enter, but not write to, is set to
  0700. Timber reports `Made <folder> private (mode 0700); other users could read
  it.` on stderr and continues.
- A folder that others can write to is refused, since they could have changed its
  contents. The error names the folder and shows the `chmod 700` command to run
  after checking them.
- A link, something that is not a folder, or a folder owned by another user is
  refused. This also applies to root.

Refused folders are left unchanged. Files and per-backup folders inside them are
never repaired and keep their own private checks. On Windows, permissions are
checked but never changed, and the error names the folder. Reading a saved base
or issue link does not check or change folder permissions.

## Saved worktree bases (#79)

`new` saves its resolved canonical base ref in private, versioned Git-admin metadata
before setup or launches. Store the moving branch identity, not its creation commit.
Metadata is bound to the canonical repository/worktree paths, validated against Git's
reciprocal worktree identity, and published atomically with private permissions. Save failure retains
the created worktree and reports recovery guidance.

When `open` creates a worktree for an existing local or remote branch (#299), it
saves a base the same way, after creating the worktree and before the issue link,
setup or launches. `open --base <ref>` takes the forms of `new --base` and is
resolved by the same rules, but offline: unlike `new`, a remote base uses the local
remote-tracking ref without fetching, so a never-fetched remote branch is missing. Without `--base`, `open` saves the default
`new` would use. The base is resolved after the target is selected and before the
tracker lookup or creation: an explicit `--base` that is missing, ambiguous, or
the opened branch itself refuses with nothing created. A default that cannot be
resolved, or that is the opened branch itself, does not stop `open`: the worktree
is created unassigned and a warning names `timber base --set <ref> -- <path>`.
Save failure retains the created worktree, skips setup and launches, and prints a
`timber base --set` retry command. The result file's `worktree.base` is the saved
base. Opening an existing worktree never prompts for, resolves, reads or writes a
base association: unassigned bases stay unset and saved or invalid associations
remain unchanged. `--base` with an existing worktree is refused with nothing
changed and guidance naming `timber base`. Use `base --set <ref>` to assign or
correct a base later without rebasing, or `rebase --base <ref>` to assign one
while rebasing.
`arena new` saves each attempt's base the same way; see [arena attempts](#attempts-records-and-failures).

`ls` shows a BASE column after BRANCH: remote bases display `remote/branch`, local
bases display `branch`, commit bases display the first 12 characters of
their hash, absent records display `-`, and invalid records
show `?` plus a warning without hiding the Git row. A name with no remote in front
is local. A local name that could be misread keeps its full `refs/heads/` ref: one
that starts with a configured remote's name and a slash, such as `origin/main`, one
that starts with `refs/`, or one that looks like a commit hash. A remote base whose
remote is no longer configured keeps its full `refs/remotes/` ref. `base`, `rebase`,
`done` and the `arena new` review show bases to people the same way. `ls --json`,
result files and saved metadata keep full refs. Printed retry commands, and the
`arena new` list and chooser of matching starting branches, keep the full refs that
`--base` takes. Listing remains offline and does
not validate whether a saved branch still exists. Never infer parent branches from
history or from a feature branch's publication upstream.

`rebase` and `merge` use explicit selection before saved metadata, then existing config/default
selection. Missing saved targets stop with `--base` replacement guidance, without a
fallback. Invalid metadata stops before mutation; stale identity records may be
replaced by an explicit selection, while malformed or unreadable records require
repair first. Save the selected canonical ref after success, an up-to-date result,
or a verified paused rebase or merge with unmerged conflicts. Other failures retain the
previous association. Metadata publication failure after rebase reports the actual
Git outcome and recovery guidance; it never resets or aborts Git. Conflicts retain
native Git continuation/abort behavior. A later native abort does not restore the
previous saved association. Cleanup uses the same saved-base precedence, with invocation-local overrides that never save a new association, except that `done` treats a saved branch that no longer exists as unsaved (rule 7).

## Commit bases (#187)

A saved base may be a commit instead of a branch. `new --base`, `open --base`,
`rebase --base`, `merge --base`, `base --set` and `done --base` accept a full commit hash (40 hex characters, or 64
in a SHA-256 repository, in any case). Timber checks offline that it names an
existing commit object in the repository, refusing the hash of a tag object or
any other object rather than peeling it, and stores it in lowercase. A tag given
by name is accepted; see [Tag bases](#tag-bases-337). A commit no branch contains is
valid. Hex-only input of 7 or more characters that is not a full hash is refused
as an abbreviated hash and never resolved, unless a local or remote-tracking
branch has exactly that name, which keeps its existing branch meaning. A full
hash that names no commit is refused. Refusals change no refs, files or saved base.

The private record stores `commit` in place of `ref`; branch records are
unchanged. `ls` shows the first 12 characters in its BASE column, and
`ls --json` reports `{ "kind": "commit", "commit": "<hash>" }`; see the
[app interface](ide-contract.md#saved-base). Timber releases before this change
read a commit record as malformed.

`rebase` or `merge` with a commit base verifies the commit locally and never fetches or
warns about freshness, so it works offline. It saves the hash on the same
outcomes as a branch base. `done` checks containment and content integration
against the pinned commit; it never refreshes it, and a saved commit that no
longer exists stops cleanup without falling back. A commit keeps nothing
reachable by itself, so this evidence counts only while a branch, remote-tracking
branch or tag other than the cleanup target contains the commit; otherwise
ancestry is unknown and verified publication or explicit interactive discard
decides, as for any unproven base. The branch's own tip is therefore never a
preserving base. Since a fixed commit rarely contains a branch's later work,
cleanup usually needs verified publication, or `done --base <ref>` for a one-off
integration target. `pr` refuses a saved commit
base with `--base` guidance, as it does a local branch.

## Tag bases (#337)

`new --base`, `open --base`, `rebase --base`, `merge --base`, `base --set` and `done --base`
accept a tag by name. Timber peels the tag to its commit and uses that commit as a
[commit base](#commit-bases-187): the saved record holds the commit, not the tag's
name, so moving or deleting the tag later does not change the base. Tags are read
offline and never fetched.

`refs/tags/<name>` always names a tag, and refuses one that does not exist. A
plain `<name>` is a tag only when a local tag has that name and no local or
remote-tracking branch does; otherwise it keeps its branch meaning, so `rebase`
and `base --set` still check it against the live remote. A name that starts with a
configured remote and a slash, or with `refs/`, is never a plain tag; reach a tag
such as `origin/x` as `refs/tags/origin/x`. A hex-only name of 7 or more characters
is refused as an abbreviated hash before tags are checked, so such a tag needs its
`refs/tags/` form. A tag that does not point to a commit, such as one of a tree, is
refused. Refusals change no refs, files or saved base. `pr --base` does not accept
a tag, and a worktree created from a tag has a commit base, which `pr` refuses as
for any commit base.

## Set or clear a saved base (#186)

`timber base <branch-or-worktree> --set <ref>` saves a worktree's base, and
`--clear` removes it. Exactly one of the two is required. Selection matches
`rebase`: exact branch, absolute path, or delimiter-boundary ticket matching,
filtered to registered worktrees. It never opens a chooser: ambiguous input is
refused with exact-selection guidance. Detached, dirty and paused worktrees are
eligible, since nothing but Timber's metadata changes.

`--set` accepts the forms of `rebase --base`, including a full commit hash (see
[Commit bases](#commit-bases-187)) and a tag (see [Tag bases](#tag-bases-337)),
and applies the same checks:
`refs/heads/<branch>` must be a direct, existing local branch other than the
worktree's own; other forms (plain name, `remote/branch`, `refs/remotes/...`)
that are not a tag must name a branch the live remote advertises. Remote bases
are checked with `git ls-remote` and never fetched, so they need network access;
local, tag and commit bases are checked offline. Save the canonical ref, replacing any assigned or stale record.
`--clear` removes the record; an unassigned base is a successful no-op.
Malformed or unreadable metadata refuses both until repaired.

Never change refs, `FETCH_HEAD`, the index, tracked or untracked files, TOML or
the issue link. Never run hooks, editors or agents. Report the previous and new
base on stdout. Refusals exit 1 with a reason and leave the saved base as it was.
`--result-file` writes a v1 record; see the [app interface](ide-contract.md#base-change-outcome).

## Worktree issue links (#153)

When `new` creates a worktree from a GitHub, Jira or Linear issue, through an
explicit selector or the default tracker, it saves the link in private, versioned
Git-admin metadata beside the saved base, after saving the base and before setup or
launches. The link holds the tracker (`github`, `jira`, `linear`), the key (the
GitHub issue number or the Jira/Linear key the tracker returned), and the issue URL
from the lookup. It is bound to the same worktree identity as the saved base and
published atomically with private permissions. Saving and reading never contact a
tracker. A branch name, a sentence, or a default-tracker input that fell back to a
literal branch saves no link. Save failure retains the created worktree, skips setup
and launches, and prints an `open --issue` retry command.

`open --issue <selector>` attaches a link to an existing worktree or to the worktree
it creates from an existing branch; a created worktree saves its base first. The selector uses `new`'s issue forms, including
default-tracker keys and numbers; other input is a usage error. Before any lookup,
Timber reads the existing link offline: the same tracker and key changes nothing and
makes no lookup, a different link is refused without changes unless
`--replace-issue` is given, and malformed or unreadable metadata is refused even with
`--replace-issue`. Stale identity records may be replaced. Timber then looks the issue
up once to confirm it and read its URL. Closed and completed issues are accepted,
since the link records existing work. A failed lookup stops before creating a
worktree or changing metadata. The primary worktree cannot be linked.
`--replace-issue` without `--issue` is a usage error. Other `open` behavior is
unchanged.

`done` removes the link with Git's worktree metadata. A branch kept with
`--keep-branch` and opened again later starts unlinked. Rebase, publish and backups
neither read nor write links. `arena new` saves the link on each attempt, and
`arena pick --take-name` writes it again at the winner's new folder; see
[arena attempts](#attempts-records-and-failures) and
[taking the arena's name](#taking-the-arenas-name).

`ls --json` reports each worktree's link as described in the
[IDE contract](ide-contract.md#issue-link). Damaged metadata is reported as invalid
with a reason and a stderr warning, never hidden, and never fails the listing. The
human table has no issue column.

## Worktree recovery backups (#119)

`timber backup create <branch-or-worktree>` captures a recoverable starting point
for one existing registered worktree. `timber backup restore <id> <destination>`
recovers it into a new directory and recovery branch. A backup is recovery, not an
agent permission boundary and not a full repository disaster backup.

Selection matches `rebase`, including mapping a paused rebase's branch to its
worktree so the refusal below is reported: exact branch, absolute path, or delimiter-boundary
ticket matching, filtered to registered worktrees, with the existing chooser or
capped diagnostic; cancellation does not mutate. The primary worktree is eligible.
Detached worktrees with a commit are eligible. Refuse missing, stale, locked,
unverifiable and unborn targets, and in-progress rebase/am/merge/cherry-pick/revert/
sequencer state; finish or abort those explicitly first. Only `rebase --resolve` and
`backup create --paused-rebase` (#312) back up a paused `rebase-merge` rebase of the
recorded branch (detached HEAD); `timber backup create` without the flag keeps
refusing it. `--paused-rebase` refuses a worktree with no paused rebase, a rebase
paused by Git's apply backend, and a rebase started from a detached HEAD (its branch
cannot be read). It reads the branch from Git's rebase state once the worktree's
registration and identity are checked, so both paths make the same backup: a
[paused-rebase snapshot](#paused-rebase-snapshot-342). Where this section
describes copied files, manifests and blobs, it means the file copy that
`timber backup create` makes without the flag.

Storage lives in `<commonGitDir>/timber/backups/`, outside every worktree, so
`timber done` or `git worktree remove` cannot delete it. Deleting the repository's
common Git directory deletes its backups. Directories are 0700 and files 0600
(private ACLs on Windows), and [readable-only folders are
repaired](#storage-folder-permissions-379). A published file copy `<id>/` holds `record.json`,
`manifest.json` and numbered regular-file blobs; a snapshot holds only
`record.json`. IDs are
`<UTC YYYYMMDDTHHMMSSZ>-<8 lowercase hex>`. The private ref
`refs/timber/backups/<id>` pins the original commit, or a snapshot's own commit;
default fetch/push refspecs do not transfer it and Timber never pushes it. File
copies include ignored files, including secrets such as `.env`; snapshots do not.
Timber never prints file names, contents or link targets.

A file copy walks the worktree root without following symlinks. It records
directories, regular files with their bytes and permission bits (0777 only), and
symlinks with their literal targets; empty directories are kept and hard links
become independent files. Tracked, modified, untracked and ignored content is
included. Exclude every `.git` entry at any depth (case-insensitively on macOS and
Windows), the worktree's own and common Git directories by path, and the roots of
other registered worktrees nested inside the target. Sparse-checkout worktrees are
refused because a restore would show excluded paths as deletions. Sockets, FIFOs, devices, other
unsupported types and names that are not valid UTF-8 refuse the whole backup;
nothing is silently skipped. The Git index and in-progress operation state are not
captured.

Creation builds an exclusively created `.incomplete-<id>/` directory, writes
`owner.json` in it to name the running process, checks free
space against the measured snapshot size, copies each file through a
no-follow, nonblocking descriptor (POSIX) while hashing it, reads no more than its
observed size, and compares file metadata before and after
each read. It then re-walks the source and compares every entry's type, mode, size,
inode and change/modification times, revalidates worktree identity, branch, original
commit and idle state, and re-reads every blob against the manifest. Only then does
it write the record, create the ref with a create-only update, remove `owner.json`
and atomically rename the directory to `<id>`. Any failure, including insufficient storage, unsupported
files and concurrent changes, removes the incomplete directory and the ref only if
Timber created it and it still names the backed-up commit, and reports that no
backup was created. SIGINT and SIGTERM remove the incomplete directory and any ref Timber
created before exiting. A forced kill can leave an `.incomplete-*` directory and
possibly its ref; neither is a usable backup, and `backup done` can remove them
(see [leftovers of interrupted backups](#leftovers-of-interrupted-backups-350)). Sequential reads cannot lock out
concurrent writers, and a writer that restores identical metadata can evade
detection; do not edit the target during a backup. Creation never changes the
source worktree, its index or its refs, and never runs hooks, editors or agents.

Once the worktree's registration and identity are checked, and before expiry
cleanup, the storage check or the copy, print `Backing up <worktree>, including
ignored files...`, or for a paused rebase `Backing up <worktree>, tracked and
untracked files (ignored files are not included)...`, so the terminal is never
empty during a long copy (#330). For a
person at a terminal (interactive, no `--result-file`, `TERM` not `dumb`), a backup
still running after about a second redraws one status line in place, at most four
times a second, with entries and bytes copied, then verified, out of the totals (a
snapshot reports copying only). It
never names a file and is erased before any later output, including errors and an
interrupt; a line wider than the terminal is not drawn. Other output stays
line-based, with no redraws.

Report the ID, worktree, branch, commit, entry count, size, storage directory,
whether ignored files were copied or left out, and the restore command.

Restore resolves `<destination>` from the invoking directory. It must not exist,
its parent must be an existing directory, and it must not be inside the common Git
directory. Before creating anything, read the record and manifest as private
regular files, validate their schema, ID and digest, check that the ref names the
recorded commit (location and ref prove membership; recorded paths are
informational, so a moved repository stays restorable), validate every manifest path (relative,
unique, no `..` or `.git` component, parents declared as directories) and verify
every blob's size, digest and private mode. The recovery branch is
`recovery/<id>`; an existing branch refuses restore.

Restore then runs `git worktree add --no-checkout -b recovery/<id>` with hooks
disabled, verifies the new worktree's identity, creates directories, writes files
exclusively and creates symlinks last so no write follows a restored link, applies
recorded modes, and runs `git read-tree <commit>` so the index matches the backed-up
commit without touching files. The recovered changes therefore appear as unstaged
or untracked; original staging is not restored. Restore never runs hooks, setup,
editors, agents or repository scripts, and never changes the source worktree or the
backup. If Git fails before creating the worktree but leaves the branch, report the
`git branch -D` command. If it fails after creating the recovery worktree, it keeps the incomplete
workspace and branch, returns nonzero, and reports exact
`git worktree remove --force` and `git branch -D` commands for manual removal. On
Windows the first one includes `-c core.longpaths=true`.

### Paused-rebase snapshot (#342)

A paused rebase is backed up by Git instead of by copying files, so the time it
takes does not grow with ignored folders such as `node_modules`.

Timber lists the index entries and the untracked files that are not ignored,
reads each path without following links, and writes every file and link target
with `git hash-object --no-filters`. It builds a temporary index inside
`.incomplete-<id>/` from those object IDs, writes the tree, commits it with `HEAD`
as the only parent under a fixed Timber identity, and checks that the commit holds
exactly the listed paths. The real index, working files and rebase state are not
changed, and no hooks, filters or fsmonitor program run. The preflight, private
ref, publish-by-rename and failure rules above apply.

The snapshot holds tracked and untracked files as they are on disk, including
conflicted files with their markers, staged files that match an ignore rule and
assume-unchanged files. Files are written without filters, so clean filters (such
as Git LFS), line-ending conversion, `ident` and `working-tree-encoding` do not
apply: the snapshot holds the bytes on disk, and large or converted files take
their full size in the object database.

It does not hold:

- ignored files, as the ignore rules on disk during the pause define them. A
  conflicted or changed `.gitignore` can leave a secret such as `.env` not
  ignored, and it is then stored;
- the index, so staging is lost, or the rebase state;
- the contents of submodules and nested repositories, committed or not. A
  submodule is recorded as its checked-out commit;
- empty directories, or permission bits other than executable;
- untracked sockets, FIFOs and devices, which Git does not list.

A directory or file that cannot be read, a tracked path replaced by an
unsupported file type, a name that is not valid UTF-8 or that Git cannot store
(such as `git~1`), or a change during the backup refuses the whole backup.

Storage differs from a file copy:

- The files are objects in the repository's object database, with Git's usual
  permissions rather than private 0600 files. `git log --all` shows the snapshot
  commit, and `git push --mirror` would send it and its files.
- Timber does not force these objects to disk beyond what Git's `core.fsync`
  settings do. A power loss soon after creation can damage the backup; restore
  detects that.
- Deleting the backup removes its ref. Git removes the objects at a later garbage
  collection. A refused or cancelled backup can leave unreferenced objects too.
- Size and entry count are those of the files held. Git stores unchanged content
  once, so a snapshot usually adds far less on disk, but the storage warning
  counts the full size.

The record is version 3: the version 2 fields without `manifestSha256`, with
`origin: "rebase"` and `snapshot`, the commit the ref names. `commit` remains the
source `HEAD`. A usable snapshot is a private directory holding only
`record.json`, whose ref names `snapshot`. Releases without snapshots list it as
not usable and never delete it. Paused-rebase backups made by earlier releases are
version 2 file copies and keep working.

Restore checks that the ref names `snapshot`, that its parent is `commit`, and
that its files match the recorded count and size, before creating anything. It
creates the recovery worktree at `commit` as above and writes each file with its
stored bytes, so no smudge filter or line-ending conversion applies, checking
every object ID. Permissions follow the umask, executable files stay executable,
and a submodule becomes an empty directory.

Ordinary `rebase` behavior is unchanged. Listing, deletion and the `done`
lifecycle are below (#120); retention and the storage warning follow (#121).

## Backup list, deletion and done lifecycle (#120)

`timber backup list` is read-only, apart from making a readable-only
[storage folder](#storage-folder-permissions-379) private. It reads `<commonGitDir>/timber/backups/` and
`refs/timber/backups/` and prints, for each usable backup, its ID, source branch
(or `detached HEAD`), creation time, snapshot size and entry count, recorded source
worktree path, protection status and expiry, followed by the total size. Names,
branches and paths are rendered with control characters escaped. A usable backup
is a private directory, not a link, whose record and manifest validate as for
restore, which holds exactly the record, the manifest and the listed blobs, and
whose ref names the recorded commit. A
[paused-rebase snapshot](#paused-rebase-snapshot-342) instead holds only the
record and its ref names `snapshot`, here and in the deletion rules below; its
entry says that ignored files are not included. Everything else is reported under "Not
usable" with a reason and is never offered for deletion: malformed, unreadable or
nonprivate records, links, unexpected or missing files, a missing or moved ref,
`.incomplete-<id>` directories, unrecognized names, and refs with no backup
directory. The one exception is a removable
[leftover of an interrupted backup](#leftovers-of-interrupted-backups-350), listed
under "Interrupted backups". Interrupted deletions (`.deleting-<id>`) are listed separately as
unfinished. Missing storage lists no backups and creates nothing. Output never
includes snapshot file names or contents and repeats that backups can contain
copies of ignored files such as `.env` after their source worktree is removed.

`timber backup list --json` prints the same list for app consumers as one JSON
object plus newline on stdout, schema version 1 (`schemaVersion: 1`). It reads the
same inventory, validation and protection as the text form, so the two never
disagree, and it is just as read-only: it changes no files, refs or backup storage
contents,
creates nothing when storage is missing, and skips the first-use setup hint. It
never includes snapshot file names or contents.

```ts
type BackupListRecord = {
  schemaVersion: 1;
  outcome: "succeeded" | "failed";
  exitCode: 0 | 1;            // equals the process exit code
  repository: RepositoryIdentity | null; // as in ls --json; null when discovery failed
  diagnostic: string | null;  // terminal-safe failure text, not a stable code; non-null only when failed
  backups: {                  // usable backups, ascending ID
    id: string;
    branch: string | null;    // recorded source branch; null for detached HEAD
    commit: string;           // source commit; refs/timber/backups/<id> names it, or a snapshot on it
    createdAt: string;        // creation time as recorded; Timber writes ISO 8601 UTC
    bytes: number;            // snapshot size in bytes
    entries: number;          // snapshot entry count
    worktreePath: string;     // recorded source worktree path; it may no longer exist
    recordSha256: string;     // lowercase hex SHA-256 of the exact record.json bytes
    protection: { protected: false; reason: null } | { protected: true; reason: string };
    expiry: null | {          // null: version 1 record, no retention policy; kept until deleted
      state: "kept" | "until-deleted" | "not-started" | "expiring" | "expired";
      retentionDays: number | null;
      expiresAt: string | null;
    };
  }[];
  unfinished: {               // .deleting-<id> directories, ascending
    id: string;
    directory: string;
    recordSha256: string | null; // null once record.json is gone or the remains cannot be read
  }[];
  notUsable: {                // storage names ascending, then refs ascending
    name: string;
    reason: string;
    removable: boolean;       // a leftover that __app-backup delete --name accepts
  }[];
  totalBytes: number;         // sum of bytes over usable backups
};
```

Unusable entries, leftovers, unfinished deletions and protected backups keep `outcome:
"succeeded"` and exit 0, as in the text form; exit 0 does not mean every entry is
usable. A refused storage folder, a ref listing Git cannot read, or a failed
repository discovery give `outcome: "failed"`, exit 1, empty lists and
`totalBytes: 0`. The only stderr output is the notice for a
[storage folder made private](#storage-folder-permissions-379). Names, branches and paths are raw values
(JSON-escaped on the wire), not the escaped terminal rendering; treat them as
untrusted text. `reason` is the text form's terminal-safe wording, not a stable
code. `expiry: null` means no recorded retention policy; the non-null form is
defined in [retention](#backup-retention-and-storage-warning-121). Help and option parse failures
print ordinary help or errors and no record. Additional fields may be added within
version 1; incompatible changes need a new schema version. See the
[IDE machine interface](ide-contract.md#backups-for-app-consumers-experimental-v1).

Expiry: version 1 records carry no retention policy, so expiry is shown as
"none, no retention policy; kept until deleted". Timber never derives an expiry
for a record without a recorded policy. Version 2 and 3 records carry one; see
[retention](#backup-retention-and-storage-warning-121).

Protection: a backup is protected while a rebase is active or uncertain for it.
Timber inspects the common Git directory and every `worktrees/<name>` admin
directory, including stale ones, for `rebase-merge` or `rebase-apply`. A backup is
protected when its recorded source admin directory (mapped into the current
common Git directory, so moved repositories still match) has rebase state, or
when any rebase names the backup's recorded branch in `head-name`. Uncertainty
protects every backup: an admin directory or rebase marker that cannot be
inspected, a link in `worktrees/`, rebase state whose branch cannot be read (this
includes `git am`), or a record whose source admin directory cannot be mapped.
A missing admin directory, for example after `timber done`, is not rebase
state. A backup made by `rebase --resolve` or `backup create --paused-rebase`
from a paused merge-backend rebase records the rebased branch, so the scan
above protects it while that rebase is active. Its record has `origin: "rebase"`, and its retention starts only once
the rebase's end is observed; see [rebase-origin
retention](#rebase-origin-retention-188). Protected backups are listed with their reason and are
never offered, by either form of `backup done`.

`timber backup done` reviews eligible (usable, unprotected) backups one at a time,
oldest ID first, then unfinished deletions and removable leftovers. For each
backup it shows the same details as `list`, then asks `Delete backup
<id>? Type y and press Enter to delete [y/N]`. Only `y` or `Y` followed by Enter
deletes; Enter alone, any other answer (including `yes`) keeps that backup and
moves to the next. End of input or Ctrl-C stops the review and keeps the rest.
`timber backup done --all` selects every eligible backup, unfinished deletion and
removable leftover, prints the IDs, the count and the total size, and asks once, `Delete all <n> backups (<size>)?`, with
the same rule; selection is not confirmation, and declining deletes nothing. Both
forms first print protected entries, and unusable ones that are not removable
leftovers, as not offered. Deletion
requires an interactive terminal (stdin and stdout are terminals and CI is off);
otherwise both forms refuse with a nonzero exit before reading storage. The human
command has no noninteractive or force option. Cancellation exits 0. An app deletes
one backup through the separate [app form](#backups-for-app-consumers-168), whose
approval is scoped to one confirmed backup state.

Each confirmed backup is deleted as one logical bundle: snapshot directory, ref
and record. Immediately before deletion Timber rereads the directory and record
and requires the same record bytes (SHA-256), the same directory identity
(device and inode, so a substituted link or directory fails), exactly the
expected files, the ref still naming the recorded commit, and no protection.
Any difference keeps the backup unchanged and reports it. It then renames
`<id>/` to `.deleting-<id>/` inside the backup root, checks identity, exact
contents and protection again (renaming back on any difference), deletes the ref with
`git update-ref -d <ref> <commit>` so a moved ref is never deleted (renaming back
on failure), and removes only the manifest-listed blobs, then `manifest.json`,
then `record.json`, by name with no recursion and no link following, checking the
directory identity before each removal, and finally removes the empty directory.
Unrelated files, other backups, other refs and every source worktree are never
touched. Git runs with hooks disabled and argument arrays.

A failure after the ref is deleted reports the actual remaining state (whether
the ref still exists and how many files remain where), says the backup is no
longer restorable, never reports success for it, and exits nonzero. The next
`timber backup done` (either form) offers the unfinished deletion with the same
confirmation and finishes it only when its contents are a state Timber's own
deletion order can leave (a subset of listed blobs, then manifest, then record)
and any remaining ref names the recorded commit; otherwise it is listed as not
usable for manual inspection, and the report includes a manual `rm -r` command.
The summary reports how many were deleted and how many were not fully deleted.

### Leftovers of interrupted backups (#350)

A forced stop, such as `kill -9` or a power loss, can leave `.incomplete-<id>/`
and, if it came after the record was written, the private ref. A leftover is
never restorable, can be large, and can hold copies of ignored files such as
`.env`. `backup done` offers each removable leftover, saying it cannot be
restored, with its size and, when its record is readable, branch and creation
time. `backup list` and `backup cleanup` never remove one, and expiry does not
apply to it.

A leftover is removable only when all of these hold:

- no process is still making it. `owner.json` records the creator's process ID,
  its kernel start time and the PID namespace of the current boot (on other
  systems, the platform and hostname). If that process is alive the leftover is
  left alone, and if it is gone the leftover is removable at once. Without a
  usable `owner.json` for this machine (leftovers of earlier releases, another
  container or machine, or after a restart), it is removable only once no file
  in it has changed for 24 hours. A backup that an earlier release is still
  making cannot be told apart from a leftover after 24 hours with no file
  written;
- it is a private directory, not a link, holding only regular files that
  creation writes: numbered blobs, `manifest.json`, `record.json`, `owner.json`
  and the temporary `index` or `index.lock` of a snapshot. A partly written
  record or manifest does not prevent removal;
- no `<id>` or `.deleting-<id>` entry shares its ID;
- either there is no `refs/timber/backups/<id>`, or its record is readable, the
  ref names the commit the record says it should, and no rebase protects it.

Everything else is listed as not usable with the reason and is never removed.
After `y`, Timber repeats every check and requires the same directory, files and
record bytes. It deletes the ref with `git update-ref -d <ref> <commit>`, then
removes the files by name, the record and `owner.json` last, and the empty
directory, with no recursion and no link following. A partial removal leaves a
leftover that a later run can remove; if only the empty directory is left, it
waits the 24 hours like any leftover without an owner.

`timber done` never deletes or changes backups; its Git and worktree safety
rules are unchanged. After a successful cleanup it reports the IDs of usable
backups whose recorded source worktree path is the removed worktree, that they
can still contain copies of ignored files including secrets such as `.env`, and
how to list, restore and delete them. A failure to read backups only replaces
that report with a pointer to `timber backup list`; it never changes the cleanup
outcome. Restore works unchanged after `timber done` removed the source worktree.

## Backup retention and storage warning (#121)

Retention limits how long a backup is kept before Timber may delete it. The
storage warning stops backups from growing silently. Both are evaluated only
when Timber runs. There is no background service, so an expired backup is only
eligible for deletion by a later `timber backup create` or `timber backup
cleanup`. Until one runs, backups, including copies of ignored secrets such as
`.env`, stay on disk.

### Settings

Two root-level keys, valid in the global and repository configuration files.
Each inherits on its own with the usual precedence (repository over global over
built-in default), and both files must be valid on their own.

```toml
backup_retention_days = 7          # positive integer up to 36500; false keeps backups until deleted
backup_storage_warning = "5GiB"    # positive integer then B, KiB, MiB, GiB or TiB; false turns the warning off
```

`backup_retention_days` defaults to 7. `false` means new backups are kept until
deleted. `true`, zero, negative, fractional and larger values are invalid.
`backup_storage_warning` defaults to `"5GiB"`. Its string must match
`^[1-9][0-9]*(B|KiB|MiB|GiB|TiB)$` (binary units) and stay within a safe
integer number of bytes. `false` turns the warning off. `true` and other forms are
invalid. Diagnostics name the file and key, never the value.

### Records and policy capture

New file copies write record version 2, and
[paused-rebase snapshots](#paused-rebase-snapshot-342) version 3. Both add three
fields to version 1:

- `origin`: `"manual"` for `timber backup create`, `"rebase"` for the backup
  `rebase --resolve` or `backup create --paused-rebase` makes of a paused rebase
- `retentionDays`: the effective `backup_retention_days` when the backup was
  created, a positive integer or `null` for until deleted
- `keep`: `true` when the backup is kept indefinitely

The policy is captured at creation. Later configuration changes affect only new
backups. A version 2 or 3 backup with a number of retention days expires at `createdAt`
plus that many 24-hour days, and is expired from that instant on (the boundary
counts as expired). A record whose `createdAt` cannot be parsed is not usable, as
today.

Version 1 records have no retention policy and never expire. They are listed as
before ("none, no retention policy; kept until deleted"). Timber never assigns
them a policy. They can still be deleted with `timber backup done`.

A `"rebase"` record has one more field, `retentionStartedAt`: null until the
rebase's end is observed, then the ISO 8601 UTC instant Timber observed it. Its
expiry counts from that instant instead of `createdAt`. A `"manual"` record must
not carry the field. Releases before #188 accept only `"manual"`, so they list
rebase-origin records as not usable and never delete them.

### Rebase-origin retention (#188)

A rebase-origin backup's retention starts only when the rebase it was made for
is reliably seen to complete or be aborted. Until then its retention state is
`not-started`, it never expires, and expiry cleanup never deletes it. Two
observations count:

- Timber's own `rebase --resolve` session sees the rebase complete (no
  operation, HEAD on the branch, onto an ancestor), after the assistant or after
  the confirmed `git rebase --continue`.
- A later `timber backup cleanup`, `timber backup create` (which runs expiry
  cleanup first) or worktree removal by `timber done`, `__ide-done apply` or
  `arena pick` (just before Git removes the worktree and its reflog) finds Git's
  own record of the outcome: an entry `rebase
  (finish): returning to refs/heads/<branch>` or `rebase (abort): returning to
  refs/heads/<branch>` for the recorded branch in the source worktree's HEAD
  reflog (`logs/HEAD` in its admin directory), timestamped no earlier than the
  backup's creation second. Any such entry counts, including one from a later
  rebase of the same branch after the backup's rebase directory was removed by
  hand.

Neither counts while the backup is protected: an active rebase of its worktree
or branch, or any uncertain rebase state, keeps retention from starting. Nothing
else is evidence. A missing rebase directory, a missing or unreadable reflog
(for example after `timber done` removed the worktree's admin directory, or with
reflogs turned off), a reflog entry older than the backup, `git rebase --quit`
or a changed reflog action message all leave retention not started. `timber
done` then lists the backup as `retention not started because its rebase was
never seen to end; delete it with timber backup done`. One
observation starts every not-started rebase-origin backup of that worktree and
branch, for example the backups of several `--resolve` runs on one rebase.

Starting rewrites `record.json` the way keep and unkeep do (same checks, private
temporary file, rename), so `recordSha256` changes. It is best effort: any
failure leaves the record unchanged and retention not started. `timber backup
list` and `list --json` only read and never start retention. Cleanup and create
print `Retention started for backup <id>: ...` with the new expiry; worktree
removal starts it silently, and `timber done` then lists the new expiry.

A backup whose outcome is never observed stays until it is deleted. Once no
rebase is active or uncertain it is not protected, so the confirmed `timber
backup done` review offers it, showing `Retention: not started`, and `backup
done --all` includes it.

### Retention states

Each usable backup has exactly one retention state, evaluated against the
current time:

| State | Meaning |
| --- | --- |
| `kept` | `keep` is true; never expires |
| `until-deleted` | captured policy was `false`; never expires |
| `not-started` | rebase origin, rebase end not yet observed; never expires until it is |
| `expiring` | expires at a future instant |
| `expired` | its expiry instant has passed |
| none (version 1) | no retention policy; never expires |

Protection is separate and wins: a protected backup is never deleted, whatever
its retention state. An expired protected backup is listed as expired and
protected, with the protection reason, and becomes eligible again only once a
later run finds it unprotected.

### Keeping a backup

`timber backup create --keep <branch-or-worktree>` creates a backup with `keep:
true`. `timber backup keep <id>` and `timber backup unkeep <id>` change `keep` on
an existing usable backup. Neither needs a terminal or asks a question. Unkeep
restores the captured policy, so an old backup can become expired immediately;
the command says so. Neither applies to version 1 records, which already never
expire: both refuse with a message saying so. Keeping an already kept backup or
unkeeping one that is not kept changes nothing and exits 0.

The change rewrites `record.json`: Timber checks the backup is usable (as
`backup done` does: same directory identity, exact contents, ref naming the
commit), writes the new record to a private temporary file `.retain-<id>-<8 hex>`
in the backup root, rechecks the old record bytes and directory identity, then
renames it over `<id>/record.json`. Any difference removes the temporary file
and changes nothing. A forced kill can leave a `.retain-*` file, which is listed
as not usable and never deleted by Timber. Because the record bytes change, the
backup's `recordSha256` changes: an app delete confirmed against the old digest
is refused, and the app must show the backup again. Protection does not block
keep or unkeep, since neither deletes anything.

### Expiry cleanup

`timber backup cleanup` deletes every backup that is usable, unprotected and
expired, oldest ID first, without asking. The retention policy, explained in
setup and printed on every backup creation, is the consent. It works without a
terminal. It never deletes kept, until-deleted, unexpired or version 1 backups,
protected backups, unusable entries or unfinished deletions, and it reads no
configuration (the policy is in each record), so an invalid config file cannot
widen what it deletes.

Each deletion goes through the #120 path unchanged: immediately before deletion
Timber rereads the record and requires the same record bytes, directory identity,
exact contents, ref and no protection, then renames, deletes the ref
conditionally and removes named files. A backup kept or unkept after it was
selected has different record bytes and is kept. A failed inspection, including
an unreadable rebase state, protects; nothing is deleted on uncertainty.

The report lists each deleted ID with its size and expiry, each expired backup
that was kept with its reason, and the totals. A partial deletion is reported
with the remaining state and the manual command as in #120, and the command exits
nonzero. Unfinished deletions are mentioned with a pointer to `timber backup
done`. With nothing expired it prints that nothing was deleted and exits 0.
Storage that cannot be read refuses with exit 1 and deletes nothing.

### Backup creation

`timber backup create` keeps its selection and preflight rules. After preflight
it:

1. Reads the effective retention and warning settings. Invalid configuration
   refuses before anything is changed.
2. Runs expiry cleanup as above and prints its report. A cleanup partial
   failure is reported on stderr and does not stop creation, but the command
   then exits 1 after creating the backup. Storage that cannot be inventoried
   refuses with no backup created.
3. Measures the files to back up (for a paused rebase, tracked and untracked
   files only). If the warning is on and the usable backups' total
   plus the new snapshot size exceeds the threshold, it warns before copying
   anything (below).
4. Creates the backup as in #119, writing the version 2 record, or version 3 for
   a paused rebase.

The report adds the retention (`Retention: expires <ISO time> (7 days)`, `kept
indefinitely`, or `kept until deleted (backup_retention_days = false)`), the
total of usable backups including the new one, and that expired unprotected
backups are deleted by a later `timber backup create` or `timber backup cleanup`.

### Storage warning

The warning shows the new snapshot size, the current total and count of usable
backups, the total they would reach, the threshold and the key that sets it, and
how much the expired and the eligible (unprotected) backups hold. Interactively
(stdin and stdout are terminals and CI is off) it asks:

`Type c to continue, r to review backups for deletion, or press Enter to cancel [c/r/N]`

`c` or `C` creates the backup. `r` or `R` runs the `timber backup done` review,
then measures again and asks again if still over. Enter, any other answer, end
of input or Ctrl-C cancels: no backup is created and the command exits 0 with
"Cancelled; no backup was created". The backup is never silently skipped.

Noninteractively it never waits and never assumes consent: it prints the warning
and refuses with exit 1 and no backup created, pointing to an interactive run,
`timber backup cleanup`, `timber backup done`, or raising or turning off
`backup_storage_warning`. There is no override option.

The measurement is taken before the warning. The snapshot is measured again
while copying, and the report shows the copied size. A size that grew past the
threshold after the answer is not asked about again.

### Listing

`timber backup list` replaces the version 2 Expiry line with Retention:
`expires <ISO time> (<n> days)`, `expired <ISO time>; deleted by the next timber
backup create or timber backup cleanup`, `expired <ISO time>; kept while
protected`, `kept indefinitely (timber backup unkeep <id> to restore its
<n>-day retention)` or `kept indefinitely` when the captured policy was until
deleted plus keep, and `kept until deleted (no expiry when created)`. Version 1
lines are unchanged. The footer adds the cleanup and keep commands.

In `backup list --json`, `expiry` stays `null` for version 1 records. Version 2
records use:

```ts
expiry: {
  state: "kept" | "until-deleted" | "not-started" | "expiring" | "expired";
  retentionDays: number | null;  // captured policy; null when kept until deleted
  expiresAt: string | null;      // ISO 8601 UTC; non-null whenever retentionDays is and retention has started
}
```

`state` is evaluated at list time; protection is reported separately and is
not folded into it. The schema version stays 1.

### `timber done`

`timber done` still never deletes or changes backups. Its retained-backup report
adds each backup's size and retention (`expires <ISO time>`, `expired`, `kept
indefinitely`, `kept until deleted` or `no retention policy`) and the command
`timber backup keep <id>` to keep one past its expiry.

### Setup

`timber setup` (repository and global) adds two entries to the settings menu,
Backup retention and Backup size warning, each showing its effective value and
whether it is the built-in default or inherited from machine defaults. Each
offers keep (when this scope sets it), use machine defaults or, when nothing is
inherited, the built-in default (removing the key), a custom value validated as
above with inline retry, and off (`false`). The retention question explains:

> Recovery backups can contain copies of ignored files, including secrets such
> as .env. Expired backups that are not protected by a rebase may be deleted
> automatically the next time timber backup create or timber backup cleanup
> runs. Nothing runs in the background, so backups stay on disk until Timber
> runs again or you delete them. Keep one with timber backup keep <id>.

Values are written with the existing setup publication rules. The app settings
interface carries both keys over unchanged and does not edit them.

## Backups for app consumers (#168)

`timber backup create <branch-or-worktree> --result-file <path>` creates exactly
as above, with or without `--paused-rebase` (#312), and also writes one v1 record;
human output and exit codes are unchanged. See
[Backup create outcome](ide-contract.md#backup-create-outcome).

`timber backup restore <id> <destination> --result-file <path>` restores exactly
as above and also writes one v1 record; human output and exit codes are unchanged.
See [Backup restore outcome](ide-contract.md#backup-restore-outcome).

`timber __app-backup delete --id <id> --record-sha256 <digest> --result-file <path>`
is a hidden, noninteractive form for an app that shows one backup and asks for
confirmation itself. All three options are required, and there is no form that
selects more than one backup.

`timber __app-backup delete --name .incomplete-<id> --result-file <path>` removes
one [leftover](#leftovers-of-interrupted-backups-350) that `backup list --json`
marks `removable`. It takes no digest: nothing restorable is there, so the name
is the identity. It runs every check `backup done` runs and refuses any other
name or state, and `--name` cannot be combined with `--id` or `--record-sha256`.

For a usable backup or unfinished deletion, `<digest>` is the lowercase hex
SHA-256 of the exact `record.json` bytes of the backup the person confirmed.
`timber backup list --json` supplies it as `recordSha256` on each usable backup
and unfinished deletion. The command needs no terminal, asks nothing, and runs
every check of `backup done` immediately before deletion: the backup must be usable and
unprotected, its record bytes must match the digest, and the rereads, rename,
conditional ref deletion and named file removal above follow unchanged. Anything
else, including an unknown ID, an unusable or substituted entry, a protected
backup, a record that changed, or more than one storage entry with that ID, is
refused with exit 1 and nothing is changed. The approval covers one backup state
only; it is not a general force option.

A partial failure reports the actual remaining state and the manual `rm -r`
command, as `backup done` does, plus `git update-ref -d` for a private ref that
still exists. Those commands are a manual fallback without Timber's checks. A later `__app-backup delete` with the same ID
finishes an unfinished `.deleting-<id>` deletion under the `backup done` rules:
while its `record.json` remains the digest must still match; once the record is
gone nothing restorable remains and the ID alone identifies it. `backup done`
can finish it too. See [Backup delete outcome](ide-contract.md#backup-delete-outcome).

## Update notice and `update` (#146)

`timber update [--check] [--version <tag>]` updates the standalone executable.
`--version` takes the installer's tag grammar (`vMAJOR.MINOR.PATCH` with an
optional `-rc.N`). `--check` and `--version` together are rejected. Without `--check` it refuses, with a diagnostic and no changes,
from a source run, when the install directory is not writable, when the
running executable is not named `timber`, or when `curl` or `sh` is missing. Otherwise
it resolves the latest tag from the `releases/latest` redirect (or uses `--version`),
exits 0 without downloading when that is the running version (or, for latest, an older one;
the message says `already installed` for an exact `--version` and `already the latest version` otherwise),
downloads `<releases>/download/<tag>/install.sh`, and runs `sh <file>` with
`TIMBER_INSTALL_DIR` set to the running executable's directory and `TIMBER_VERSION`
set to the tag. `curl` and `sh` receive argument arrays only, and installer output streams to the terminal. A nonzero installer exit is an
error and leaves the existing executable as the installer left it (unchanged on
download or checksum failure). On success it prints the version the new executable
reports.

On Windows the same refusals apply, except that the executable must be named
`timber.exe` (case-insensitive), only `curl` is required, and there is no
writability pre-check. Instead of `install.sh` it best-effort removes
`timber.exe.old` and `timber.exe.old-<digits>` left beside the executable by earlier
updates, then downloads `<releases>/download/<tag>/SHA256SUMS-windows-x64` and
`timber-<tag>-windows-x64.exe` into a temporary directory, requires the manifest
entry for that exact name to match the executable's SHA-256, and requires the
download's `--version` to print the tag without its `v`. It then copies the download
to `timber.exe.new` beside the executable, renames the running `timber.exe` to
`timber.exe.old` (or `timber.exe.old-<digits>` when an earlier `.old` cannot be
removed), and renames `timber.exe.new` to `timber.exe`. A failure before the first
rename removes the staged copy and leaves `timber.exe` unchanged; a failure of the
final rename restores the original, or names the moved-aside file when it cannot.
After success it tries to delete the moved-aside file, which fails while any process
still runs it. The update notice remains disabled on Windows.

`--check` does a fresh check, refreshes the cache, prints either
`Update available: timber X -> Y` plus `Run: timber update` or `Timber X is up to date.`,
and installs nothing.

Hidden `__update-check` is the one-shot child the notice spawns detached and unref'd,
from the temporary directory rather than the caller's working directory.
It resolves the latest stable tag, writes `$XDG_CACHE_HOME/timber/update-check.json`
(default `~/.cache/timber/`; JSON `{"tag"?, "checkedAt"}` with epoch milliseconds)
by temp file and rename with private modes, and exits 0 silently. It records
`checkedAt` even on failure and leaves a cached `tag` unchanged on failure.

After any other command finishes, when the cached stable tag is newer than the
running version, Timber prints `Update available: timber X -> Y` and `Run: timber update`
to stderr. A cache that is missing, corrupt or older than 24 hours spawns the child; the
parent never waits. Before spawning, the parent records the attempt time in the cache, so
commands run while the child works start no second check; when that write fails, no child
is started. Release candidates are never cached as the latest tag or announced.
Both the check and the notice are skipped when stderr is not a terminal, `CI` is set,
no subcommand is given (bare `--version` or `--help`), the command is hidden (`__*`), `update`
or `completion`, an argument is `--json`
or `--result-file`, the run is not a standalone executable, `TIMBER_NO_UPDATE_CHECK=1`
is set, or global config sets `update_check = false`. The request is a plain HTTPS GET
with a generic User-Agent and no query. `TIMBER_RELEASES_URL` must be https.

`update_check` is an optional boolean; only the global configuration is consulted, and `false` disables
the check and notice. See the [guide](guide.md#update-notice-and-timber-update).

## `new` branch input

Quoted and unquoted sentence arguments are joined into the same raw input by the
CLI. Only inputs containing literal U+0020 spaces are normalized: remove leading
and trailing U+0020 spaces, lowercase, and replace each run of internal U+0020
spaces with one hyphen. Inputs without U+0020 remain byte-for-byte unchanged, so
exact Jira ticket detection continues to use the raw whole input. Reject blank
names and control characters before worktree creation; safely render the original
input in control-character diagnostics. Preserve other characters for installed
Git to validate. Do not slugify punctuation or append suffixes. Sentence-derived
names are truncated only when `max_generated_branch_name_length` is configured;
inputs without U+0020 spaces remain exact regardless of this setting.

### Explicit branch for an issue (#214)

`timber new <issue> --branch <name>` creates the worktree on `<name>` instead of
the generated issue name and saves the issue link as usual. `<issue>` must resolve
to an issue: an explicit `github:`, `linear:` or `jira:` selector, or input matching
the default tracker. Literal routes, including the None tracker, refuse `--branch`
before base resolution, credentials or lookups. A default tracker lookup that finds
no issue refuses instead of falling back to a literal branch, since there would be
no link to save.

After the lookup, `<name>` goes through the same checks as a typed replacement at
the over-length prompt: non-blank, no control characters, a valid Git branch name,
and starting with the canonical issue ID returned by the tracker plus `-` (exact
case; `GH-<number>-` for GitHub, and a moved Linear issue's new key). The name is
used exactly, without normalization. `max_generated_branch_name_length` does not
apply and no prompt is shown, because the name is not generated. A failed check
prints its reason, then `No worktree was created.` on its own line, and exits 1 before any Git
mutation. The existing branch guard below then applies to `<name>` unchanged,
including the remote check and the interactive offer to open an existing branch,
which keeps the issue link.

### Existing branch guard

For the final resolved name, `new` inspects the exact local ref, each eligible
remote's cached remote-tracking ref, and the live remote head (`git ls-remote
--heads` for the exact `refs/heads/<name>`; a longer ref that merely ends with the
name never matches). It never fetches and never changes refs during the check; an explicit remote `--base` was already fetched before it, under rule 7.
Eligible remotes follow the remote-selection rules above: `remote` from
configuration when set (it must exist), otherwise all remotes. Absence is only
reported when a lookup succeeds and returns no such head. A failed, timed-out or
unparsable lookup is "unknown", never "absent".

| State | Behavior |
| --- | --- |
| No remotes, no local branch | Create as before, no network. |
| Every eligible remote verified missing, no cached refs | Create. |
| Local branch exists | Refuse: `Branch <name> already exists. Use timber open instead.` with a quoted `timber open` command (the worktree path when checked out). The branch tip and upstream are untouched. |
| Live remote branch exists, no local | Interactive: ask `Branch already exists on <remote>. Did you mean timber open?` with `Open existing branch` and `Cancel`; Cancel is the default and quit or end of input also cancels (prints `Cancelled.`, exit 0). Noninteractive: refuse with exit 1 and `timber open -- '<remote>/<name>'`. |
| Cached and live differ, or only live exists | Same as above, plus `Cached <remote>/<name>: <12-char commit or missing>; live: <12-char commit>`. |
| Cached ref exists but the live branch is missing | Refuse in both modes (stale tracking ref); no prompt. |
| Any eligible remote unknown | Refuse in both modes, naming the remote; no prompt. |
| Live branch on several remotes | One chooser listing each remote plus Cancel; noninteractive refuses listing every command. A remote is never chosen silently. |
| `--base` with an existing local or remote branch | Refuse; `--base` is never silently ignored. |

Accepting Open re-inspects the target, then requires the local branch to still be
absent and the chosen remote's live head to equal the commit shown. Otherwise it
refuses with `<remote>/<name> changed or disappeared after selection` and never
falls back to creation. It then delegates to the ordinary `open` handler with the
exact `<remote>/<name>` selector (refresh, materialize history, configure the
upstream; no rebase onto a newer base). The opened worktree saves the default base
as any `open` creation does. `--workflow`,
`--editor`, `--agent` and `--no-setup` carry over. A resolved ticket is passed on
as `--issue`, so the opened worktree is linked to it; a GitHub ticket selected with
`--remote` is not linked, because `open` resolves GitHub issues in the default
issue repository, and `new` says so. With `--assign`, opening an existing branch
assigns nothing and `new` says so; see [Assign the issue](#assign-the-issue-on-new-215).
Refusal and cancellation run no
hooks, editors or agents and leave files, refs and worktree registrations intact.

## Assign the issue on `new` (#215)

`timber new <selector> --assign` assigns the issue to the signed-in account of its
tracker, so others can see it is being worked on. `--reassign` does the same and
also replaces someone else; it implies `--assign`. The login is the one the lookup
uses: `GH_TOKEN`, `GITHUB_TOKEN` or the GitHub CLI login for GitHub, and the
environment pair or saved credentials for Jira and Linear. `arena new` has no
`--assign`.

- Either option needs an issue: an explicit selector, or an input matching the
  default tracker. A literal branch name is refused before any lookup. A
  default-tracker input that the tracker reports missing is refused instead of
  becoming a literal branch.
- The lookup reads the current assignees with the issue. Timber then reads the
  signed-in account (GitHub `GET /user`, Jira `GET /rest/api/3/myself`, Linear
  `viewer`). Both happen before any prompt, collision check or creation. If the
  account or the assignees cannot be read, `new` refuses and creates nothing.
- Assigned to someone else and no `--reassign`: refuse before anything is
  created, naming every current assignee and suggesting `--reassign`.
- Already assigned to the account: nothing is written, also when others are
  assigned beside it on GitHub, unless `--reassign` asks to remove them.
- The write runs after the worktree, its base and its issue link are saved, and
  before setup hooks, the editor and the agent. GitHub logins compare without
  case; Jira account IDs and Linear user IDs compare exactly.
  - GitHub, unassigned: `POST /repos/<owner>/<repo>/issues/<number>/assignees`
    adds the login, so an assignee who appeared since the lookup is kept. With
    `--reassign`: `PATCH /repos/<owner>/<repo>/issues/<number>` sets the
    assignee list to only the login. The repository is the one the lookup used,
    including `--remote`. The answer must list the login, because GitHub drops an
    assignee it may not assign without an error.
  - Jira: `PUT /rest/api/3/issue/<KEY>/assignee` with the account ID. Jira has one
    assignee, so this replaces any other. The login needs the Assign Issues
    permission and, for a scoped token, a write scope.
  - Linear: the `issueUpdate` mutation with `assigneeId`; the answer must name
    the account. The personal API key needs Write permission.
- A failed write keeps the worktree. Timber prints a warning with the reason to
  stderr, then runs setup and launches as usual, and the command still succeeds.
  The outcome is recorded in the `--result-file` record's `assignment` object;
  see the [IDE contract](ide-contract.md#version-1-schema).
- Timber trusts the assignees read with the issue and does not read them again
  before writing. There are no retries. Tokens never appear in output.
- Opening an existing remote branch through the [existing branch
  guard](#existing-branch-guard) does not create a worktree in `new`, so nothing
  is assigned there; `new` prints that the issue was not assigned.

## Repository configuration

Read `.timber.toml` from the primary worktree root and Linux machine defaults from `${XDG_CONFIG_HOME:-$HOME/.config}/timber/config.toml`. Empty or relative XDG paths use the HOME fallback. Do not search nested or linked-worktree configuration. Validate both existing files independently; unknown keys, unreadable files, and invalid values are errors even when overridden in the other scope. Missing files use defaults.

Core configuration keys are `base_branch`, `remote`, `worktree_dir`,
`max_generated_branch_name_length`, `update_check`, `delete_review_after_merge` ([reviews](#delete-a-merged-authors-review-289); boolean, default true), `backup_retention_days`, `backup_storage_warning` ([backups](#backup-retention-and-storage-warning-121)), `[copy_ignored]` ([copied files](#copied-ignored-files-380)), `[editor]`, and `[agent]`. `base_branch` and `remote` default to absent. `worktree_dir` defaults to absent and, when relative, resolves against the primary root. `[editor]` requires a non-empty executable `command`; `args` is a string array defaulting to `[]`, and boolean `enabled` defaults to `false`. `[agent]` also requires `command` and accepts `args` defaulting to `[]` plus boolean `enabled` defaulting to `false`. Editor tables additionally accept `integration = "orca"` or `integration = "vscode"`; agent tables accept boolean `wait_for_setup` (default false), as specified in TIM-27 below. The top-level `[agent]` (not workflow agents) also accepts `resolve_handoff` (`"codex"`, `"claude"`, `"cursor"` or `"wrapper"`) and `resolve_instructions` (nonempty text, at most 4000 characters) for [assisted conflict resolution](#assisted-conflict-resolution-59). Because tables replace whole, a repository `[agent]` without them disables `--resolve` handoff from machine defaults. Older Timber releases reject these keys, so prefer machine defaults for shared repositories.

Precedence is explicit CLI options > repository TOML > global TOML > built-in defaults. Absent keys inherit. Present optional tables replace the whole lower-scope table: executable/argument combinations stay together, and argument arrays and hook lists never concatenate. Relative `worktree_dir` in either scope resolves against the current repository's primary root. Root-level `editor = false`, `agent = false`, `hooks = false`, or `jira = false` explicitly disables that inherited integration; `true` is invalid. Editor and agent tables with a command and `enabled = false` still support explicit `--editor` and `--agent`, respectively; root-level `false` removes the inherited command. Diagnostics identify the config file and invalid field without printing config values. Do not store credentials or other secrets in this file; use environment variables or a secret store. Hooks and Jira are optional integrations described below.

```toml
base_branch = "main"
remote = "origin"
worktree_dir = "../timber-worktrees"

[editor]
command = "zed"
args = ["--new"]
enabled = false

[agent]
enabled = false
command = "claude"
args = []
```

`max_generated_branch_name_length` is an optional positive safe integer in either
configuration scope. Repository values override global values; both files must be
valid independently. It caps the complete generated branch name in Unicode code
points, including an issue's full canonical ID and its separator. For example:

```toml
max_generated_branch_name_length = 80
```

GitHub, Linear and Jira names retain the full ID plus at least one descriptive
ASCII suffix character. Refuse a limit too small for these before creation.
Their existing title normalization is unchanged. Sentence input retains existing
space/lowercase normalization. When a configured limit is exceeded, cut back to the
last complete word (separators `-`, `_`, `.`, `/` for sentences; `-` for issue
slugs) and remove trailing separators. If not even one whole word fits, fall back
to a hard cut at the limit without splitting Unicode code points. Issue names
always keep the full ID, its separator and at least one suffix character. Refuse
an empty result.

When a name was shortened and the command is interactive, `new` shows the
generated name, the shortened proposal and the limit before any Git mutation, and
lets the user accept the proposal, finish the word the limit cut, or enter a
replacement. The finish choice appears only when the limit fell inside a word; it
extends the cut to the end of that word (next separator or end of name), removes
trailing separators, and may exceed the limit (for example limit 10 turns
`fix-this-issue-with-number-5` into `fix-this`, with `fix-this-issue` offered). It is
still validated as a Git branch name. A typed replacement must be
non-blank, within the limit, a valid Git branch name, and for issues start with
`<ID>-`; invalid input is asked again. Cancelling or end of input aborts with no
Git changes. Non-interactive runs use the shortened proposal without prompting;
pass `--branch <name>` to choose an issue branch name without a terminal
([explicit branch](#explicit-branch-for-an-issue-214)).
Names within the limit are never prompted. Installed Git validates the final name, and existing branch/path
collision checks still refuse without mutation or automatic collision suffixes.
Explicit names without spaces, existing branches opened by `open`, and Arena's
structured names are unaffected. When unset, issue names retain their 120-character
cap and sentence names remain uncapped. A configured value above 120 can increase
the issue-name cap; filesystem and Git limits still apply.

An alternative for Visual Studio Code is:

```toml
[editor]
command = "code"
args = ["--new-window"]
enabled = false
```

The editor executable must be available on `PATH` or configured by absolute path. Editor and agent commands are executable names plus argument arrays, never shell command strings. Pass editor arguments literally and append the absolute selected worktree path as the final argument. `--editor` requires a configured command and fails before worktree creation if one is absent; `--editor` with `--no-editor` is an error before mutation. On startup failure after worktree creation, retain the worktree and provide a retry command of the form `timber open --editor -- '<absolute-worktree-path>'`; retry opens the existing worktree after the user fixes the editor configuration or `PATH`. The retry string is display text and must not be executed internally. Trusted shell hooks receive context through environment variables; do not substitute branch names or ticket text into shell source.

## Named worktree workflows (TIM-25)

`new` and `open` accept `--workflow <name>`, `-w <name>`, and `--w <name>` with identical behavior. Supplying two spellings or repeating one is an error before mutation. Names must match `^[a-z][a-z0-9_-]*$` and are case-sensitive. Invalid or unknown names fail before Git creation, hooks, editor, or agent launch. One workflow can be assigned to each worktree. No workflow is selected implicitly.

Define names in either config scope:

```toml
[workflows.review]
description = "Review a teammate's branch"
post_create = ["bun install --frozen-lockfile"]

[workflows.review.editor]
command = "code"
args = ["--new-window"]

[workflows.review.agent]
command = "/absolute/path/to/review-wrapper"
args = ["--initial"]
```

Each workflow table accepts only `description` (a nonblank string), `post_create` (an array of nonblank shell sources without NUL), `editor` (a complete executable/argument table or `false`), and `agent` (a complete executable/argument table or `false`). Launcher `args` default to `[]`; workflow launchers have no `enabled` key. Omitted editor/agent fields inherit ordinary `[editor]`/`[agent]` settings and their `enabled` defaults, while `false` suppresses the inherited launcher. Workflow editor tables request launch when the workflow is selected; workflow agent tables request an initial launch on creation when an interactive invoking terminal or enabled, selected editor integration (Orca or VS Code) can host the agent. Explicit `--editor` or `--agent` on a workflow with the respective launcher set to `false` selects the ordinary configured launcher, if any. `--no-editor` and `--no-agent` always suppress those launches.

Both config scopes are validated independently. Workflow definitions merge by name: a repository definition replaces the complete same-name global definition, including scripts and launcher arguments. A repository `[workflows]` table can set `review = false` to remove that inherited name; root `workflows = false` disables all inherited names. Hook lists and argument arrays never concatenate across scopes. Guided `timber setup` preserves workflow values through save and displays the effective count; edit workflow definitions in TOML, or save them through the app interface `timber __app-config apply` ([IDE contract](ide-contract.md#saving-settings)), which validates them the same way.

Outside an enabled, selected editor integration (Orca or VS Code), on local worktree creation, including `open` materializing an existing local or remote branch, Timber runs ordinary `post_create` hooks, runs the selected workflow's `post_create` hooks, opens the effective editor, then starts the initial agent. A workflow applies only to the invocation that names it: Timber saves nothing about it in the worktree, and `ls` and the machine records do not report it; only the [app handoff](#timber-app-terminals) record names it. Setup receives `TIMBER_WORKFLOW` as environment data; an invocation without `--workflow` has no inherited `TIMBER_WORKFLOW`. Shell source is never interpolated. A user's executable or wrapper may supply its preferred prompt or open a separate window; Timber itself keeps the agent in the invoking foreground terminal and passes arguments literally.

`open --workflow <name>` on an existing worktree applies the selected editor launch policy for that invocation, without creation scripts or an implicit agent, even when global `[agent].enabled = true`. Repeating it behaves the same. A later `open` without `--workflow` remembers nothing and follows ordinary `[editor]`, `[agent]` and hook settings, exactly as for a worktree that never used a workflow. `open --setup` deliberately reruns ordinary scripts from the start once, followed by workflow scripts only when `--workflow <name>` is given again; it does not imply an agent launch. `open --agent --workflow <name>` deliberately launches that workflow's agent or its inherited ordinary agent, including its initial prompt arguments; `--no-agent` suppresses it. Agent launch requires either an interactive stdin/stdout terminal with CI off or an enabled, selected editor integration (Orca or VS Code). Without either host, explicit agent launch fails before mutation and config-driven agent launch skips.

No workflow association is stored. A `timber/workflow.json` file left in a worktree's private Git administrative directory by an earlier version is ignored: it is never read, shown, or modified, and Git removes it with the linked worktree. An unknown workflow name fails before any mutation or launch.

Failures after creation retain the worktree, refs, and script files. In foreground mode, script failures stop editor and agent launch; editor startup failure stops agent launch. An ordinary reopen does not retry creation actions. Repair and deliberately rerun scripts with `timber open --setup -- '<absolute-worktree-path>'`; retry the editor with `timber open --editor -- '<absolute-worktree-path>'`; retry the agent with `timber open --agent --no-editor -- '<absolute-worktree-path>'`. When the failed invocation named a workflow, each printed retry command repeats `--workflow <name>` before `--`, because the workflow is not remembered. Scripts must tolerate explicit reruns. Timber does not promise exactly-once side effects across crashes. Keep secrets out of config, metadata, and diagnostics.

## Issue list settings

Optional `[github]` (`project`, `milestone`) and `[linear]` (`team`) tables, and the
`board`, `sprint_jql` and `project` keys of `[jira]`, say where
`timber __app-issues` finds a sprint and a project. They are strict, validated in
both scopes like every other key, kept by `timber setup`, and used by nothing
else; `github = false` or `linear = false` clears them. See
[issue lists](ide-contract.md#issue-lists-for-app-consumers-experimental-v1).

`timber __app-issues open --label <name>` keeps only the open issues carrying
one label of 1 to 100 characters, not only spaces and with no control
characters or line breaks, checked before any request; `--label` with another
list is a usage error. A label no open issue carries gives `outcome: "none"`,
except that a GitHub list cut short after pages of pull requests alone stays
`found` with `truncated: true`, since it cannot tell. GitHub uses its issues
API `labels` filter and refuses a name holding a comma; Jira adds
`labels = "<name>"` as one escaped JQL string; Linear filters on the label
name. All three match without case. Every listed issue carries `labels: string[] | null`, the tracker's label names, `[]` when
it has none and `null` when they could not be read. See
[open issues with a label](ide-contract.md#open-issues-with-a-label).

`timber __app-issues open --status <name>` keeps only the open issues in one
status, with the same name rules as `--label`, combinable with it; `--status`
with another list is a usage error. Jira adds `status = "<name>"` as one
escaped JQL string, Linear filters on the workflow state name, and GitHub
reads the Status field of `[github].project` (`not-configured` without one)
and reports each issue's option as `projectStatus`. A status the tracker does
not know is `not-found`. `--person-field <name>`, up to five times on every
list, reports each named person field as `personFields`; only Jira has such
fields. See [open issues in a status](ide-contract.md#open-issues-in-a-status)
and [person fields](ide-contract.md#person-fields).

`timber __app-issues board-filters` lists the custom filters (quick filters)
of `[jira].board` in board order, and `--board-filter <id>`, up to 20 times on
`sprint`, `assigned` and `open`, lists the board's issues matching every ticked
filter, with the list's own conditions added. Both need `[jira].board` and are
`not-configured` without it or on GitHub and Linear. See
[board custom filters](ide-contract.md#board-custom-filters).

`timber __app-issues filters` lists the Jira saved filters the login can see,
up to 200: starred ones, then owned ones, then those shared with it through a
project, a group or every signed-in user. `--filter <id>`, up to 20 times on
`sprint`, `assigned` and `open`, adds `(filter = <id>)` for each to the list's
query, joined with `AND`, beside any `--board-filter`; it needs no
`[jira].board`, except that `sprint` still needs `[jira].board` or
`[jira].sprint_jql`. Both are `not-configured` on GitHub and Linear. See
[saved Jira filters](ide-contract.md#saved-jira-filters).

`timber __app-issues people` lists the people an issue can be assigned to:
GitHub repository assignees, the users Jira allows as assignees in
`[jira].project`, or the members of `[linear].team`, each as `{ id, name, me }`.
See [assignable people](ide-contract.md#assignable-people).

`timber __app-issues milestones` lists the open milestones: GitHub milestones
of the selected remote, unreleased fix versions of `[jira].project`, or open
projects of `[linear].team`, each as `{ id, name, dueOn, openIssues }`. Every
listed issue carries `milestone: { id, name } | null`, and
`--milestone <id|none>` on `sprint`, `assigned` and `open` keeps the issues in
that milestone, or in none. See [milestones](ide-contract.md#milestones).

Every listed issue carries `priority: { name } | null`, with the meaning
`__app-issue --details` gives it: Jira's priority, Linear's priority label
(`null` for No priority), or GitHub's Priority field on `[github].project`
(`null` without a project). It is read with the list, never with a request per
issue. See [issue lists](ide-contract.md#issue-lists-for-app-consumers-experimental-v1).

Every listed issue carries `blockedBy`, the open issues the tracker links as
blocking it (GitHub issue dependencies, Jira `is blocked by` links, Linear
`blocks` relations; a closed or done blocker does not count), `[]` when none
and `null` when the links could not be read, and `blocked`, which is also true
for a label named `blocked` in any case and `null` when it cannot be told.
`--unblocked`, valid on every list, leaves out issues whose `blocked` is true
after reading, keeps the unknown ones, and sets `unblockedPartial` when it
kept any. `__app-bot check` skips blocked or unknown issues with reason
`blocked`, and `__app-bot take` refuses them. See
[blocked issues](ide-contract.md#blocked-issues).

`timber __app-issue-update <key>` writes to one tracker issue for a bot or an
issues board: a status move that never goes backward unless
`--any-direction` is given (`--status`, with `--close` to also close a GitHub
issue), labels (`--add-label`, `--remove-label`), the assignee
(`--assignee`), priority (`--priority`), sprint (`--sprint current|none`),
milestone (`--milestone`), Jira rich text and person fields
(`--field <name>=<value>`), and a comment (`--comment`). It reads everything
first and writes nothing when the status cannot be reached or any other part
cannot be written. See
[issue updates](ide-contract.md#issue-updates-for-app-consumers-experimental-v1).

`timber __app-issue-create --title <text>` makes one tracker issue for an
issues board or a Slack bot, with a body from `--body` or `--body-file`, then
sets its labels, assignee, priority, sprint and milestone through
`__app-issue-update`'s writers. A part that fails after the issue exists is
reported, and the issue is kept. See
[issue creation](ide-contract.md#issue-creation-for-app-consumers-experimental-v1).

`timber __app-issue <key> --details [--tracker <t>]` reads one issue for an
app's details panel: its description and latest 50 comments as Markdown (Jira
rich text converted from ADF), its priority, and the statuses it can move to,
each with a category. It writes nothing to the tracker. See
[issue details](ide-contract.md#issue-details).

Bot files, `.timber/bots/<name>.md` in the primary checkout, are YAML front
matter between `---` lines followed by the bot's instructions; see
[bot files](bots.md). An optional `slack` block says how the bot behaves in
Slack: `mode` (`issue` or `answer`, required), `app` and `owner` (written by
the app's Connect Slack), `channels` (optional channel IDs), `direct`
(default `true`), and `callers` (1 to 50 member or bot IDs, required). An
`issue` bot needs level `stage`, `start`, or `pr`; an `answer` bot has no
`level`, `trigger`, or `claim` and may set only `slack` and `agent`. Slack IDs
are a prefix letter (`U` or `W` member, `B` bot, `C` or `G` channel, `A` app)
followed by 8 to 11 uppercase letters or digits. `check`, `take`, and `verify`
refuse an answer bot.

`slack.mode` `watch` with a `watch` block makes a
[watch bot](bots.md#watch-bots): 1 to 10 jobs, each a five-field `cron`, a
`run` argument list, and what it posts to. `__app-bot list` leaves valid watch
bots out unless `--with-watch-bots` is given, and `check`, `take`, and `verify`
refuse them. Approval also covers the path and bytes of each file in
`watch.files`; a `run` argument that names a file in the checkout must be
listed there. Timber runs no job.

`timber __app-bot check <name>` lists the open issues a bot may take, and
`timber __app-bot take <name> <key>` claims one and creates its worktree, with
no setup hooks, editor, or agent. With `--slack`, a bot whose `slack.mode` is
`issue` takes an open issue that does not match its trigger, such as one
made from a Slack message. See
[bots for app consumers](ide-contract.md#bots-for-app-consumers-experimental-v1).

## Default issue tracker

Optional `default_tracker = "github"`, `"linear"`, `"jira"`, or `"none"` selects
unprefixed lookup. Repository settings override machine defaults. Absence inherits;
absence in both scopes makes all unprefixed names literal, even with Jira site
settings. An explicitly saved global default applies to repositories
without a local preference. Repository `"none"` overrides it without removing Jira
site settings or any provider credentials. None makes all unprefixed names literal.

Explicit whole-input `github:97`, `linear:ENG-123`, and `jira:ENG-123` select their
provider regardless of the default, including None. Jira requires effective site
settings and credentials, and cannot override `jira = false`. Malformed explicit
selectors fail before lookup/mutation. No explicit selector falls back or suggests.

With GitHub selected, a raw whole positive decimal matching the explicit GitHub
number grammar is an issue selector. With Linear/Jira selected, raw keys matching
`^[A-Za-z][A-Za-z0-9]*-[0-9]+$` select that provider. All other inputs remain
ordinary branches; do not trim, search, or probe providers to find an issue.

Jira and Linear keys, bare or after `jira:`/`linear:`, are case-insensitive. Match the
ASCII grammar above on the input as typed, then uppercase it once in issue input
resolution. Lookups, generated branch names and saved issue links see only the
uppercase key (`eng-42` becomes `ENG-42`). The `github:`, `jira:` and `linear:`
prefixes stay lowercase and exact. Existing sentence normalization applies only to the eventual literal branch.

For a default-origin lookup only, an exact missing result prints a safe notice
before creating the original literal branch, such as `Jira ticket ENG-123 was not
found. Creating literal branch ENG-123.` Exact GitHub/Jira issue HTTP 404 qualifies.
Linear requires one GraphQL INPUT_ERROR with exact Issue-specific missing wording
and no partial data. Path and type, when supplied, must identify the issue lookup
and invalid input; generic input errors are never missing.
Providers may hide inaccessible tickets as missing; this ambiguity is accepted.
Authentication, explicit permission denial, timeout, rate limit, redirect, HTTP 410,
malformed/partial data, unknown state and deleted/trashed-issue failures stop before
creation, scripts or launches. A Git creation failure never retries with a literal.

`-c` allows known terminal issues for every provider without reopening/updating them:
GitHub closed, Jira done, Linear completed/canceled/duplicate. Unknown or deleted
states always fail. Without `-c`, known terminal issues refuse with flag guidance;
no flow offers Jira suggestions. `--remote` stays GitHub-only;
issue-only flags fail on literal routes, including None. Valid default lookups may
still fall back on missing with those flags, except `--branch`, which refuses. Base selection remains independent and
finishes before credentials/HTTP. Canonical key/title/browse URL are safely displayed
after creation, before scripts or foreground/Orca launches. Branch naming and link
output do not add persisted issue association metadata. Existing Git preservation,
metadata-save and failure-retention rules remain binding.

Guided setup question 3 is "Which issue tracker do you use?". Selecting GitHub,
Linear or Jira sets the preference and opens only that provider's connection setup.
None stores `"none"`; Inherit machine default removes only the preference. The hub
has a Default issue tracker section and an independent Connections
menu for all providers and the Bitbucket pull request login; connection edits do not change the default. Saving an
unconfigured preference is allowed, but runtime authentication/configuration failures
remain errors. Existing credential Save/cancel/rollback and immediate external
GitHub login behavior are unchanged. Selecting another tracker never logs out or
removes credentials. The provider sections below retain their transport and auth
requirements subject to these routing/setup changes.

## GitHub issue lookup (#96)

`timber new github:123` resolves one exact GitHub issue in a repository selected
from the current project's Git remotes. Explicit raw whole input
`github:<positive-decimal-number>` is recognized; the configured GitHub default also recognizes bare numbers. Reject zero, leading zeros,
unsafe integers and malformed `github:` inputs before lookup or mutation.
No issue URLs, explicit owner/repo syntax or Enterprise hosts.

Issue remote precedence is explicit `--remote <name>`, configured `remote`, then
`origin`. If none identifies a registered remote, require explicit selection.
Reject invalid selected remotes without probing alternatives. Read effective fetch
URLs from installed Git using argument arrays. Require exactly one github.com
repository URL in HTTPS, `ssh://git@github.com/owner/repo`, or
`git@github.com:owner/repo` form; optional `.git` is supported. Reject embedded
HTTPS credentials, query/fragment/control bytes and ambiguous destinations.
`--remote` selects only the issue repository. It does not override ordinary base
selection; `--base` remains independent. Reject `--remote` for non-GitHub inputs; `-c` applies to every issue provider.
Ordinary base resolution is unchanged.

Resolve the base before credentials or HTTP. Explicit process `GH_TOKEN` overrides
`GITHUB_TOKEN`, then the active github.com account from
`gh auth token --hostname github.com`. A supplied blank or malformed higher-priority
override fails without fallback. Environment overrides need no saved login;
otherwise gh must be installed and logged in. No dotenv loading, anonymous
fallback, account switching or Timber GitHub credential file. The existing Bun
source-runner dotenv caveat in the Jira section also applies here.

Capture token output privately in memory with closed stdin, bounded output and
safe subprocess errors. Disable gh debugging/prompts for runtime retrieval.
GitHub CLI owns its credential lifecycle; Timber never explicitly refreshes or
changes its authentication during lookup. Only stable token/login flags are used;
the development check used gh 2.101.0, without assuming newer --no-refresh flags.

One 10-second deadline includes token retrieval, the exact fixed-host REST request,
body parsing and validation. Reject redirects and do not retry. Request
`https://api.github.com/repos/<owner>/<repo>/issues/<number>` with JSON accept and
the supported `2022-11-28` API version. Validate exact issue number, nonblank title,
known open/closed state, and absence of `pull_request`. Construct the browse URL
from the validated requested repository and number. Never expose tokens, raw
transport errors or response bodies. Failures stop before creation/hooks/launch.

Closed issues refuse creation and suggest `-c`. Explicit `-c` permits closed
issues but never reopens them, permits PRs, or bypasses Git protections. Generate
`GH-<number>-<title-slug>` with the existing Jira algorithm and configured total cap
(120 characters when unset). No collision suffixes. Output the branch/path and
GitHub URL after creation.
Titles become potentially public branch text. Different issue repositories share
the local GH-number namespace, and title changes can produce new branches:
`open GH-123` uses existing offline matching, including its ambiguity chooser.
Hooks extract `TIMBER_TASK_ID=GH-123`. `open`, `ls` and `done` stay offline.

Both setup scopes expose GitHub login through the default chooser and connections
menu, with no Timber GitHub credential Save participant. A successful check identifies the authenticated
account, not repository/team/issue access. When logged out, explicitly offer an
awaited interactive `gh auth login --hostname github.com` with inherited terminal
stdio. Explain first that this is an immediate external login and cancelling
Timber setup afterward cannot undo it. GitHub CLI may offer its own Git protocol
or authentication settings during login; users control those choices. Timber does
not invoke setup-git, install gh, switch accounts or change remotes. Environment
overrides must be unset before using assisted saved-account login. Missing gh gets
installation guidance. Failed checks/login return to setup for retry or cancel.
Release and restore the prompt's input listeners and raw mode around login; do
not impose the runtime request deadline on human interaction. Jira drafts and
ordinary config Save/cancel remain unchanged.

See [GitHub CLI token](https://cli.github.com/manual/gh_auth_token),
[login](https://cli.github.com/manual/gh_auth_login),
[environment precedence](https://cli.github.com/manual/gh_help_environment), and
[GitHub issue REST API](https://docs.github.com/en/rest/issues/issues#get-an-issue).

## Linear issue lookup (#97)

`timber new linear:ENG-123` resolves an exact Linear issue without TOML
configuration. Recognize explicit raw whole-input `linear:<KEY>` using the
case-insensitive ticket-key grammar. Reject malformed inputs beginning with `linear:`
before lookup or mutation. Bare `ENG-123` uses Linear when selected as the default;
without a default it is a literal branch.
No URL selectors, search, provider inference, OAuth or issue updates other than
[`new --assign`](#assign-the-issue-on-new-215). `--remote`
remains GitHub-only; `-c` permits known terminal Linear issues.

Resolve the ordinary explicit/configured base before credentials or HTTP. A supplied
process `LINEAR_API_KEY` overrides the saved personal key; blank or malformed
supplied values fail without fallback. Otherwise select a saved personal key from
`${XDG_CONFIG_HOME:-$HOME/.config}/timber/credentials/linear.json` through the
existing XDG/HOME path rules, as described in "Multiple saved credentials (#103)".
Missing credentials, or several keys with no selection for this repository, point
to `timber setup` before any request.
Do not load dotenv files explicitly; the Bun source-runner caveat below applies.

POST a static GraphQL query with identifier variables to the fixed
`https://api.linear.app/graphql` endpoint. Personal API keys use `Authorization:
<key>` without a Bearer prefix. Query `issue(id: $id)` for canonical identifier,
title, URL, trash flag and `state { type }`. Validate the canonical uppercase key, nonblank
title and HTTPS browse URL with exact `linear.app` hostname, no user information,
nondefault port or control characters. Use the canonical key when an old identifier
resolves to a moved issue. Allow nonterminal types `triage`, `backlog`, `unstarted`
and `started`; completed, canceled and duplicate require `-c`. Refuse unknown/missing state,
missing/deleted issues and malformed responses. Do not use customizable state names.
GraphQL errors refuse creation, including partial issue data; only the narrow
missing-only result described in #101 can authorize default-origin fallback.

One 10-second deadline includes credential resolution, fetch, body parsing and
validation. Reject redirects and never retry. Authentication, access, not-found,
rate-limit, network, timeout and validation failures return nonzero before Git
creation, metadata, hooks or launches, except the missing-only default fallback
described above. Never disclose keys, response bodies, raw GraphQL messages or raw transport exceptions.

Generate `<canonical-key>-<title-slug>` with the existing Jira slug algorithm and
configured total cap (120 characters when unset). Git remains authoritative for
collisions, without appended suffixes. Print branch/path and the Linear browse URL after creation. Reuse saved
base metadata, workflow selection, setup, hooks and editor/agent sequencing. Titles become
potentially public branch text; title changes can generate different branch names.
Offline ticket matching and hook `TIMBER_TASK_ID` extraction remain unchanged.
`open`, `ls` and `done` never contact Linear.

Both setup scopes expose Linear through the chooser/connections menu and edit the same
personal credential. Explain [personal key creation](https://linear.app/docs/api-and-webhooks),
Read permission and team restrictions; `new --assign` also needs Write permission. Offer
keep, enter/replace, add another and remove with hidden token input, including pasted
input. Review shows only actions, labels, selections and the private path. Keys are
personal storage shared across repositories, never TOML: in the
[system keyring](#keyring-storage-345), or in plaintext where there is none.
Use owner-only 0600 files and a 0700 credential directory on Linux, with existing
private-storage protections, atomic publication, locks and concurrent-change checks.
No broad credential-store refactor; each provider keeps its own store.

An optional read-only `viewer { id displayName }` check uses the draft key, irrespective of the
environment override. Bound it to 10 seconds including body parsing, reject
redirects and show safe success/failure without saving. Authentication success does
not prove team/issue access. Failed checks permit correction or cancellation.
Entering/checking a draft never saves it. Save publishes personal credential drafts
with the existing configuration commit point; cancellation or save failure restores
prior credentials with guarded rollback that preserves concurrent changes. Scope
switches discard drafts. Removing a Linear key affects only Linear storage, leaving
Jira and GitHub authentication unchanged.

See [Linear GraphQL documentation](https://linear.app/developers/graphql) and the
[official schema](https://raw.githubusercontent.com/linear/linear/master/packages/sdk/src/schema.graphql).

## Multiple saved credentials (#103)

Linear keys and Jira pairs may each be saved as several labeled entries in their
existing private stores. Labels are non-secret, unique per provider (per site and
token mode for Jira) and match `^[a-z0-9][a-z0-9_-]{0,31}$`; the first entry is
`default` without prompting. Repository associations are stored beside the
entries, keyed by the canonical path of the repository's shared Git directory, so
a primary checkout and its linked worktrees always agree. Separate clones and moved
Git directories are different repositories. Ordinary TOML holds no labels,
associations or secrets.

Resolution order: a valid environment override; this repository's associated
entry; otherwise the default entry (per Jira site and mode). The default is the
first stored entry. Entries are never tried in turn. Lookups outside a repository
use the default.

Repository setup may add, replace, select or remove entries, make an entry the
default, and clear this repository's association. Adding an entry never changes
the default or any association, so other repositories keep their credentials;
setup asks whether this repository uses the new entry, and declining leaves it on
the default without an association. Clearing an association keeps the entry.
Removing an entry selected by other repositories reports their count and requires
confirmation, then drops those associations; removing the default promotes the
next stored entry and reports it. Machine-default setup edits entries and the
default without associating any repository.

A sole `default` entry without associations keeps the version 1 format; other
states write version 2 with `entries`/`records` and `associations` arrays, or
version 3 when any entry holds a [keyring](#keyring-storage-345) ID instead of
its secret. Array order is significant: the first entry (per Jira site and mode)
is the default. Stores with duplicate labels or associations, relative repository
paths or associations to missing entries are refused. Save, cancellation, lock,
rollback and concurrent-change rules are unchanged. See
[credentials](credentials.md).

## Keyring storage (#345)

Secrets (Linear keys, Jira and Bitbucket API tokens) are saved in the system
keyring through `Bun.secrets`, service `timber`, account `<provider>:<uuid>`.
The credential file holds that uuid as `keyring` in place of `token`. Labels,
sites, emails and associations stay in the file.

- A save writes new items and reads them back before any file lock is taken,
  then publishes the files and settings. A failed save removes the new items,
  except one the credential file still names or a file that cannot be read back,
  and never touches the old ones. Items a published file no longer names are deleted
  only after every file and the settings are saved.
- A plaintext login saved earlier is used at once, then moved: at the end of the
  command, and before any agent, editor, editor terminal or setup script starts.
  A move rewrites a file only when every secret in it was written and read back.
  It changes no output or exit status. After a keyring failure the next automatic
  attempt waits 24 hours, marked by `keyring-retry` in the state directory.
- Secrets stay in plaintext files, and setup says so, when no keyring is usable,
  `CI` is set, `SSH_CONNECTION` or `SSH_TTY` is set, or `TIMBER_KEYRING=off`.
  `off` also stops reads and deletes. CI and SSH sessions still read moved
  logins, and delete removed ones without asking for an unlock.
- Reading a moved login is bounded at 8 seconds in total, inside each lookup
  deadline; other keyring calls at 30 seconds. A login that cannot be read fails
  with a fixed message naming service, account and the environment override. A
  call still pending at exit does not keep the process alive.
- Removal that the keyring does not confirm is reported with service and account.
- Tests replace the keyring and set `TIMBER_KEYRING=off` for child processes.

Limits: any program running as the user can still query the keyring. Older
releases refuse a file whose secrets moved.

## Jira ticket lookup (0.2, TIM-10)

Jira lookup is enabled when the resolved repository/global configuration has a
`[jira]` table; local `jira = false` disables a global Jira integration. The strict table accepts `site_url`, optional `cloud_id`, and the optional issue list settings `board`, `sprint_jql` and `project` (see [issue lists](ide-contract.md#issue-lists-for-app-consumers-experimental-v1)), which ticket lookup ignores:

```toml
[jira]
site_url = "https://example.atlassian.net"
# Optional for scoped API tokens:
cloud_id = "00000000-0000-0000-0000-000000000000"
```

`site_url` must be an HTTPS Atlassian Cloud tenant origin on `*.atlassian.net`,
with no user information, nondefault port, query, fragment, or path other than `/`;
the trailing slash is normalized away. `cloud_id`, when present, must be a UUID.
Credentials are resolved lazily only when a recognized ticket is resolved.
If either `JIRA_EMAIL` or `JIRA_API_TOKEN` is supplied, both must form a complete,
nonblank pair overriding saved credentials. Partial/blank overrides fail without
mixing sources. Otherwise use only saved personal pairs matching the normalized
site origin and optional cloud UUID (case-insensitive UUID); scoped and unscoped
modes are distinct. Select among them as described in "Multiple saved credentials
(#103)". Missing credentials point to `timber setup` or `timber setup --global`;
several pairs with no selection for this repository point to `timber setup` in it. Never put credentials in ordinary config, logs, tickets,
or commits. Timber does not load `.env` files; explicit overrides come only
from its process environment. Standalone release builds disable automatic `.env`
and `bunfig.toml` loading. Bun's source runner automatically loads `.env` files
before Timber starts unless disabled. To run a source checkout without Bun loading
them, use `bun --no-env-file src/index.ts ...`. An absent effective `[jira]` (including local `jira = false`) disables lookup
even if the environment contains credentials.

Only `jira:<KEY>`, or a bare whole key with `default_tracker = "jira"`, is a Jira
ticket (see [Default issue tracker](#default-issue-tracker) for the grammar and
case rules). Do not trim. Inputs such as `feature/foo` and `ENG-834-fix` remain
literal branch names; a ticket-looking literal can be named explicitly as
`feature/ENG-834`.

Lookup uses Basic authentication with the Atlassian account email and API token,
`Accept: application/json`, and one
`GET /rest/api/3/issue/<encoded-key>?fields=summary,status`.
Without `cloud_id`, the API root is the configured site. With `cloud_id`, use only
`https://api.atlassian.com/ex/jira/<cloud_id>`; never infer token type or retry on a
different host. Reject redirects so credentials cannot be forwarded. A 10-second
deadline covers the complete response body and validation. Do not retry
automatically. Validate Jira's returned canonical key and nonblank summary; ignore
unrelated response fields and build the browse URL from the configured site and
canonical key. Also request `status` and require
`fields.status.statusCategory.key` to be `new`, `indeterminate`, or `done`.
Without `-c`, reject `done` with a diagnostic naming the returned canonical key, before branch
or worktree creation. Missing, null, or unknown status categories fail closed.
Use only the category key; status display names may be localized or customized, and
resolution fields do not override it.

For a recognized ticket, `new` validates its base before lookup. If the exact issue
is available and active, it generates `<canonical-key>-<summary-slug>` before the
existing Git creation checks. Normalize the summary with NFKD, remove combining
marks, lowercase, replace each run outside ASCII letters and digits with `-`, trim
hyphens, and cap the entire generated name at the configured length (120 ASCII
characters when unset) while preserving the key. Use `issue` if the summary leaves
no slug characters. Git remains authoritative for branch validity, existing refs, and path collisions; do not append
numeric suffixes or bypass collisions. Report the generated branch and browse URL
only after creation succeeds. The title contributes to a public-looking Git branch,
so use a literal branch when a title is sensitive. If a title changes, `new` may name
a different branch; use `open ENG-834` to resume an existing ticket branch offline.

All Jira diagnostics omit credentials, response bodies, raw
transport exceptions, and config values. `open`, `ls`, and `done` do not call Jira
and do not require credentials. Jira URL inputs and OAuth login are outside this
integration.

## Copied ignored files (#380)

`[copy_ignored]` accepts boolean `enabled` (default false) and `files`, a string
array defaulting to `[]`. It replaces whole like other tables, and root
`copy_ignored = false` disables an inherited one. An entry that is blank, is
absolute, uses a backslash, or has a NUL, an empty, `.`, `..` or `.git` part is
invalid configuration. One trailing slash is allowed. Older releases reject the
key.

When enabled, every worktree created by `new`, `open` or `arena new`, or by
`__app-bot take`, receives the matching files from the primary checkout before
any hook, including with `--no-setup`. `open --setup` and `arena resume --setup`
copy the missing ones in a linked worktree. `backup restore` copies nothing.
Matching is `git ls-files --others --ignored --exclude-standard` with a
`:(glob)` pathspec, so only untracked ignored files qualify, and links, nested
repositories and submodules are not entered.

Timber never overwrites a destination, never reads through a link in the source
and never writes through one in the destination. A file the new worktree does
not ignore is not copied. These refusals are printed on stderr and do not fail
the command; an entry with no match prints a note. File permissions are kept and
only names are printed. A file that cannot be copied leaves no partial copy,
keeps the worktree and fails before setup and launches, naming the file and the
retry. `__app-bot take` keeps the claim and reports `setupSkipped: true` so the
caller runs `open --setup`.

## Setup hooks (0.2, TIM-7)

The strict `[hooks]` table accepts `post_create` and `pre_delete`, string arrays
defaulting to `[]`. Each command must contain non-whitespace source and no NUL bytes;
preserve its source literally. Absent hooks mean setup is off. Read hooks only
from the primary root's config, never the linked worktree's config.

`new` and `open` run setup after creating a worktree and before launching its
editor or agent. Normal `open` reuses an existing worktree without setup. `open --setup`
explicitly runs every step from the beginning for the selected worktree,
including primary and detached worktrees; creation plus `--setup` runs once.
`--no-editor` does not disable setup. `new --no-setup` and `open --no-setup`
create the worktree as usual and run no ordinary or workflow `post_create` hook;
with enabled Orca integration they open no setup terminal. Editor and agent
choices are unchanged. When hooks were skipped, Timber prints the command that
runs them, `timber open --setup -- '<absolute-worktree-path>'` (with the same
`--workflow <name>` when one was given). `open --setup --no-setup` is a usage
error, refused before any mutation. A `--result-file` record still reports
`materialized: true` for a created worktree, and adds `setupSkipped: true` only
when configured hooks were skipped, so a caller knows whether to run
`open --setup` itself.

On Linux, invoke `/bin/sh` with argument array `["-c", configuredSource]` for
each step, sequentially, with worktree cwd, closed stdin, and stdout/stderr
streamed to their respective invoking streams. Each step has its own shell;
there is no implicit `set -e`. Hooks are trusted code with the user's permissions
and inherited environment. Document this trust boundary and safe reruns.

Override `TIMBER_REPO` with the absolute primary root, `TIMBER_WORKTREE` with
the selected absolute path, and `TIMBER_BRANCH` with the selected local branch
name (empty for detached HEAD). Set `TIMBER_TASK_ID` to the branch's leading
`[A-Z][A-Z0-9]*-<digits>` ticket ID only when followed by end or `-`, `_`, `.`, `/`;
otherwise remove any inherited value. Context values are environment data,
never substitutions into shell source.

Failure returns nonzero, identifies the one-based step and exit code/signal
or shell startup failure, stops subsequent hooks and launch, and retains all
workspace state. Do not echo shell source in the diagnostic or roll back hook
changes. Report a safely quoted retry of the form
`timber open --setup -- '<absolute-worktree-path>'`; use a printable Bash retry
for paths containing terminal controls. Timber never executes the retry text.

### Pre-deletion hooks (issue #63)

`done` runs ordinary `[hooks].pre_delete` steps after target selection and the
initial cleanup safety checks, before removing the linked worktree. This includes
`--keep-branch`. Cancellation, primary/invalid targets, and safety refusals run no
hooks. There are no workflow-specific deletion hooks or editor terminal handoffs.
Absent/empty steps leave cleanup unchanged. Whole-table config replacement and
`hooks = false` apply to both lists; read repository hooks from the primary root.

Use the same sequential Linux shell execution, closed stdin, streamed output,
and repository/worktree/branch/ticket environment as setup. Clear any inherited
`TIMBER_WORKFLOW`; deletion does not select a workflow. A failed step stops later
steps and returns nonzero before Timber removes a worktree or deletes a branch.
Report the one-based step and exit code, signal, or shell startup failure without
echoing source. Hook side effects remain; trusted hooks are not rolled back.
Provide a safely quoted `timber done [--base <ref>] [--keep-branch] [--keep-ignored] [--delete-review] [--keep-review] -- '<path>'`
retry preserving the invocation's retention options. Retrying deliberately runs
all steps from the beginning after safety checks; never retry automatically.

After successful hooks, recheck repository/worktree identity and registration,
branch/head, file status, validated base/integration and required live publication
before removal. Changed target/base refs, upstream identity or preservation
evidence, new modified/untracked files, and ignored files under `--keep-ignored`
refuse cleanup. Leave the resulting files and refs intact; do not undo hook work.
Ignored content otherwise follows the existing discard policy. Hooks never
authorize bypassing cleanup safeguards.

Discard revalidation compares file contents and staged index entries, including
modes, conflict stages and assume-unchanged/skip-worktree flags in initialized
submodules. Git stat-cache refreshes alone do not invalidate discard authorization.

## Editor terminals (TIM-27)

Ordinary and workflow editor tables accept optional `integration = "orca"` or
`integration = "vscode"`. Omission keeps the generic editor launcher. With
`integration = "orca"`, the command names the local Orca CLI
(e.g. `orca-ide`), with literal args separate from agent args. Require a running
local Orca window, registered repository and visible external worktrees. Never
start another window/runtime. Remote routing is unsupported. Runner portability
includes a beta macOS arm64/x86_64 path, using native
microsecond process start identity and the same private request protocol. Lookup
failure must fail closed. macOS releases are beta, with native release checks;
desktop integration and broader OS compatibility remain under test. Stable macOS
support and a minimum OS version are not claimed. See [macOS beta](releases.md#macos-beta).
Zed and VS Code without an integration use the generic editor launcher (window
open only).

With `integration = "vscode"` (#75), the command names the local VS Code CLI
(e.g. `code`). Require the Timber Terminals extension
`coding-m8s.timber-terminals` at or above the CLI's minimum version (0.1.0),
checked with `--list-extensions --show-versions` before opening anything, and
never install it. Refuse `--remote`, `--folder-uri` and `--file-uri` editor args.
When `new` or `open` would create a worktree, check the platform, those args, the
extension and the private spool first: a failure exits nonzero and creates no
branch or worktree. Repeat the checks at readiness, which also covers an
existing worktree.
Open the exact worktree, then exchange requests through a private per-user spool
(`/tmp/timber-vscode-<uid>`, user-owned 0700, files 0600, no symlinks). A hello
must be claimed and acknowledged by a local window whose workspace folder
resolves to the worktree, reporting protocol 1 and its version; terminal
requests are pinned to that window, expire, and carry only the generated runner
path and argv. The extension claims and Timber fences each request with the same
atomic rename. The extension accepts only the runner argv and starts it with
`createTerminal({ cwd, shellPath, shellArgs })`. Because VS Code closes a
terminal when its process exits, the runner then holds the terminal with the
user's shell, keeping the task exit code. The hello acknowledgement reports the window's
Workspace Trust; an untrusted (Restricted Mode) window fails readiness before any
terminal request, and an extension rejects terminal requests while untrusted. An
acknowledgement without the field counts as trusted. The extension adds no commands, views,
settings or tasks and never sends keystrokes.

Ordinary and workflow agent tables accept boolean `wait_for_setup`, default false.
Whole-table replacement applies; explicit workflow agents default independently,
while omitted workflow agents inherit the entire ordinary configuration. Guided
setup offers Orca and VS Code terminal editor presets and asks for `wait_for_setup`
whenever the effective editor has an integration; it never writes the key for
other editors unless kept.
For inherited agents, an unchanged dependency preference preserves inheritance;
a changed preference copies the complete effective agent table into this scope.

In enabled editor terminal mode (Orca or VS Code), establish bounded exact-worktree readiness, then run ordinary
and workflow setup sequentially in one terminal and an independently enabled agent
in another. Both use the selected absolute cwd. Start the agent in parallel by
default; `wait_for_setup = true` requires setup success first. Agent-only opens do
not force setup. Existing opens with any enabled editor never implicitly restart
agents. Editor-disabled behavior stays unchanged, including foreground execution.
Flags and workflows continue to apply before mutation. An enabled, selected editor
integration hosts the agent in its own terminal, so the invoking process does not
require stdin/stdout terminals or CI off. Without that integration, foreground
agent CI/TTY restrictions still apply, including with `--no-editor`.

Use private transient runner data for literal argv, unchanged hook sources and
Timber environment context. Preserve target-terminal Orca identity. Observe actual
agent spawn and setup completion, never agent lifetime. Setup failure stops later
steps; dependent agents are suppressed, parallel agents already running stay open.
Even agent handoff failure must await setup already started. Observed required
failures return nonzero, preserving workspace/refs/files; never fall back or kill
agents. Never retry terminal creation blindly. Fence unconsumed timed-out requests;
otherwise report uncertain launch and inspection guidance instead of immediate replay.
A failed window selection after terminal creation returns nonzero and identifies
the retained terminal, without fencing or recreating it. Await required setup
already started; a setup-terminal selection failure prevents the initial agent.

Definitive setup retry: `timber open --editor --setup --no-agent -- '<absolute-path>'`.
Definitive agent retry: `timber open --editor --agent -- '<absolute-path>'`.
Definitive failures before a step's runner claims its request print one retry for
everything not yet started, e.g. `timber open --editor --setup --agent -- '<absolute-path>'`.
Safely render these display commands. See [editor terminals](editor-terminals.md).

## Interactive agent launching (0.2)

The following foreground behavior applies outside an enabled editor integration;
TIM-27 takes precedence in editor terminal mode.

`new` and `open` accept `--agent` and `--no-agent`. Omission defers to
`agent.enabled`; explicit enable overrides false and explicit disable overrides
true. Both flags together are an error. Explicit enable without an agent table
is an actionable preflight error, before any Git creation.

The agent starts only after successful required Git/setup work and successful
or skipped editor startup. Keep the launcher separate from the editor: pass
command/args literally with no shell, set cwd to the selected worktree, inherit
stdin/stdout/stderr, and await the foreground child. Never detach or unref it.
Do not append the worktree path to agent args.

Require stdin and stdout terminals and CI off. CI is off when absent, empty,
"0", or "false" (case insensitive). Other nonempty values enable CI. When
noninteractive, config-driven launch skips and explicit --agent fails before
Git creation. No agent prompt can block unattended commands.

Normal agent exits propagate their numeric status. SIGINT/SIGTERM exits produce
130/143. Terminal Ctrl-C reaches the foreground child directly and is not
forwarded a second time. Parent SIGTERM and non-TTY parent SIGINT are forwarded
to the owned child; Timber waits for its actual exit status. A caught interrupt
does not override a later normal exit. With a terminal, send SIGINT to the
foreground process group or SIGTERM to Timber for process-directed shutdown. Remove signal listeners on completion. Do not manage unrelated
processes or create a session manager.

Startup failure returns 1, writes an actionable stderr diagnostic once, and
retains all completed workspace state. Retry after fixing configuration/PATH:
`timber open --agent --no-editor -- '<absolute-worktree-path>'`.
Safely quote/escape this display text; never execute it internally. Nonzero
agent exit and interruption also identify retained workspace state. Child
output is inherited directly; do not log command arguments or raw startup
errors that might contain secrets.

Existing editor failure behavior remains: new returns nonzero, while open
reports failure and returns success after completed Git work. Both suppress
agent startup.

### Timber app terminals

Terminals of the Timber app set `TIMBER_APP_HANDOFF` to a private folder the
app watches. When it is set, stdin and stdout are terminals and CI is off, a
`new` or `open` that creates a worktree hands it to the app instead of starting
the agent in the invoking terminal, so the app opens the worktree's session:
a shell when `agent` is false, otherwise its first saved agent or, when
supported, the workflow's agent. The optional top-level `workflow` string
names the selected `--workflow` regardless of setup. Timber omits it when
none was selected. `agent` still says whether Timber would have started an
agent.
Setup and editor startup still run first, in the invoking terminal, with
their usual failures, unless the app also sets `TIMBER_APP_HANDOFF_SETUP` to
exactly `1`. Then configured setup scripts are skipped as with `--no-setup`,
without the skipped-setup notice, and left to the app; only the editor runs
first. An explicit `--no-setup` still means no setup. An enabled Orca
or VS Code integration takes precedence. An `open` of a worktree
that already existed, a run with `--result-file`, and every noninteractive run,
behave as above.

Before any Git change, Timber checks the folder: an absolute path to a
directory, not a symlink, owned by the current user, with no group or other
permission bits (the ownership and mode checks apply where the platform has
user ids). An unusable folder prints one `warning:` line on stderr and the
command runs as outside the app.

The handoff writes one record, `<millis>-<pid>-<random>.json`, mode 0600,
renamed into place after a temporary dot-file so the app never reads it half
written. See the [record](ide-contract.md#handing-off-from-app-terminals-experimental-v1).
Success prints `Opening <path> in the Timber app.` (with `with its agent` when
one was wanted) and returns 0. When setup was left to the app, a second line
says `Setup will run in the Timber app.` A write failure returns 1, retains the
worktree, never starts the agent or setup in place, and names the retry
`timber open --agent --no-editor -- '<absolute-worktree-path>'` when an agent
was wanted. When setup was left to the app, the write failure and an editor
failure before the handoff end with a line of their own:
`Setup has not run. Run it with: timber open --setup [--workflow <name>] -- '<absolute-worktree-path>'`.

### Timber app crew commands

`timber crew` lets an agent in a Timber app terminal talk to the app:

- `ask <file>` asks the question in a file and prints the answer, from the
  orchestrator agent or the person at the app.
- `propose <file>` sends a plan and prints the person's decision.
- `delegate <worker> <file> [--role <name> | --agent <name> [--model <name>]]`
  gives a task to a role, or to a named agent and model.
- `send <worker> <file> [--question <id>]` follows up with a running worker, or
  answers its question.
- `wait` returns when a worker finishes, fails or asks something.
- `status --json` prints workers, queue, pull requests, checks and plan limits.
- `land <worker>...` asks the app to land the branches of 1 to 20 workers as one
  tested stack and prints how it ended, as one JSON object. A `result` of `ready`
  means tested, not approved, pushed or merged: the person still approves it in
  the app.
- `add <worker> [file]` asks the person to add a task to the orchestrator's
  plan, with the file as its brief, and prints the decision. Any session may run
  it, as may `ask`; the others are the orchestrator's.

`<worker>` is an issue selector or `worker:<name>`. The commands need no terminal
and no repository, and change no Git state; they only ask, and the app decides.
The reply goes to stdout with terminal control characters escaped (`ask` keeps
line breaks and tabs); everything else goes to stderr. They exit 0 when done, 1
on failure, 3 when there is nothing yet (run the same command again), 4 when
there is no app to talk to (outside the app, too old or not running) and 5 when
the app refused. When the app says why it holds a `send` or `delegate`, the line
printed with exit 3 gives that reason. The
[crew contract](ide-contract.md#crew-commands-experimental-v1) has the files,
checks, time limits and output formats.

## Guided configuration (TIM-18)

`timber setup` guides configuration in the primary checkout from its root, a nested
directory, or a linked checkout. `timber setup --global` configures defaults for
all repositories and works outside Git. Both require interactive stdin/stdout and
CI off; noninteractive use fails with guidance and no writes. Main questions cover editor, agent, and default issue tracker; scripts and Git/folder
defaults live in an optional advanced section, skipped by default. The setup hub's
optional "Rebase --resolve" section sets `resolve_handoff` and
`resolve_instructions` on an `[agent]` table in the scope being edited; it is not
part of the guided walkthrough. Choosing a new assistant command drops both keys,
because another tool's argument grammar may differ. Unconfigured
integrations offer one None choice (the default), without a duplicate Skip/Keep
disabled choice. Existing enabled integrations retain a default Keep choice;
machine-default resets appear only when they change the effective setting.
Git/folder menus similarly offer one automatic/inherited default without a
duplicate Skip choice. Blank Enter leaves new settings absent or retains
existing values. Each question is separated
by a blank line. Terminal selectors support Up/Down arrows and Enter; single-key
number shortcuts 1–9 select immediately. Additional options in long menus use
arrows, with no ambiguous multi-digit shortcuts; menus show a viewport sized to
the terminal height and keep the highlighted choice visible. q/Escape/Ctrl-C/EOF cancel and
terminal input mode is restored. Editors and agents default to disabled; setup asks separately whether each configured command should launch automatically. Executable
checks do not launch anything; new custom executable selections must be program
names on PATH or absolute paths, never relative paths that change meaning across
workspaces. Setup never changes refs, creates worktrees, runs
hooks, or edits shell startup files. After a successful save in either scope, setup
writes the Bash, Zsh and Fish completion files described under
[shell completion](#shell-completion-tim-23-84-85-317-318) and prints the startup line for
each. Cancelled setup writes none. Jira credentials are edited separately from configuration: repository and global
setup share `${XDG_CONFIG_HOME:-$HOME/.config}/timber/credentials/jira.json`
(absolute XDG paths only). The store is versioned JSON, with tokens in the
[system keyring](#keyring-storage-345) or in plaintext where there is none, in a private,
user-owned 0700 credentials directory and user-owned 0600 regular file. Symlinks,
unsafe permissions, malformed records, and storage within Git worktrees or Git
administrative directories are refused. Neither ordinary config file contains
credentials. Setup explains token creation, scoped/unscoped API roots and cloud-ID
discovery. Validate the site URL before asking about token scopes or credentials;
invalid URLs show an inline error and retry the URL field immediately. This
validates URL format and supported hosts; availability uses the optional connection
check.
Token characters are hidden, including pasted input, and never redisplayed.
The current input shows asterisks as typing/paste feedback, capped to fit the
terminal width; Backspace updates the mask without revealing characters.
Extra buffered lines from unbracketed secret pastes are discarded and the input
is rejected; paste one single-line token and wait for each prompt.
Keep, replace, add, select, remove, or skip the selected site's pairs; disabling
Jira does not delete credentials shared by other repositories. Review shows the destination and
pending actions without credential values. Only explicit Save publishes changes.

An explicit default-off connection check calls `GET /rest/api/3/myself` using the
draft pair (not environment overrides), with redirects/retries disabled and the
existing 10-second full-body deadline. A nonblank account ID confirms current-user
access only, never all project/issue permissions. Scoped tokens may need additional
current-user read scopes for this optional check. Errors omit bodies and raw errors.
Cancellation aborts the check and restores the terminal.

Credential publication holds a private lock through config publication and
rechecks original bytes to reject concurrent changes. Failed config publication
restores owned credential changes; concurrent external changes survive with an
incomplete-rollback diagnostic and manual recovery guidance. Individual files are
published atomically, with no-clobber creation for a new store. Cross-file crash
atomicity is not guaranteed: an uncatchable crash can leave a credential update
before config publication and a stale lock. Inspect private storage and rerun setup;
never copy its contents into reports.
Locks coordinate Timber writers. As with ordinary config, an unrelated editor
can race the final check-to-rename; byte comparisons detect changes at the check,
not transactions spanning arbitrary external writers.

Open directly on the settings menu with destination, scope, compact section status,
and an explicit Save and exit choice,
individual editor/agent/Jira/setup-scripts/pre-done-scripts/base-branch/remote/workspace-folder/backups edit choices,
and cancellation. Save is the menu default. Do not show introductory summaries or
require acknowledgements between edits and the menu. Full-screen prompts show
guidance, errors, and pending credential actions inline with the active question
or menu. Errors appear first beneath the question, labeled `! ERROR`, with bold
white text on a red background. `NO_COLOR` or `TERM=dumb` disables styling but
retains the label. Error text remains while editing and clears on the next field.
Long context wraps and scrolls with PgUp/PgDn while the question and
input/choices remain visible; scrolling is optional and never selects or submits.
Editing
preserves the other draft answers, uses current draft values for keep/reset
choices, and returns directly to the updated menu.
Advanced sections remain editable even if skipped initially. Invalid scalar edits
retry their input without discarding the draft. No writes occur until Save.
Setup and pre-done script lists are edited separately, including in the guided
advanced steps. Each script step offers only None and Add/Edit scripts: None is
the default for empty lists, and Edit is selected for existing lists with commands
prefilled. Accepting unchanged commands preserves inheritance. Editing or disabling
one list preserves the other effective list, copying it into the local hooks table
when inherited. Restore whole-table inheritance by removing the TOML override.
Invalid existing TOML is preserved. Generated readable TOML
round-trips through the actual parser. Local setup adds `/.timber.toml` to the
Git-discovered common `info/exclude`, preserving existing entries, and verifies
effective ignoring before publishing an untracked config. Conflicting project
ignore rules lead to global setup or cancellation, never shared `.gitignore` edits.
Tracked config needs explicit edit/global/cancel selection; setup never untracks
or stages it. Exclusion is local visibility control, not encryption or protection
from a forced add. Keep secrets outside both config files.

Use validated temporary files, atomic publication and no-clobber creation for new
config. Detect concurrent changes and coordinate Timber writers with locks.
Existing-file replacement has a remaining check-to-rename race with unrelated
editors; ignoring is verified at a point in time. Cancellation before config
publication restores owned exclusion changes when safe; concurrent edits survive
with an incomplete-rollback diagnostic. Publication is the commit point; later
interrupts finish cleanup and report saved state. An uncatchable crash can leave
an extra exclusion entry; the two paths are not one atomic transaction.

The first CLI invocation prints installation guidance once, recording a marker
under `${XDG_STATE_HOME:-$HOME/.local/state}/timber/` outside repositories. If that
marker already exists or cannot be written, skip the hint; state errors never
change command results or produce repeated noise. Ordinary commands do not
repeat the setup hint when settings are absent. Explicit `--agent` without a
configured agent fails before mutation and points to local/global setup.
Malformed configuration still reports its actionable error. `ls` validates both
scopes while remaining offline and read-only. Guidance never starts setup or
blocks CI implicitly.

## Uninstall (#147)

```bash
timber uninstall                    # remove the executable; keep settings
timber uninstall --remove-settings  # also remove machine settings, credentials and state
timber uninstall --yes              # confirm without a prompt
```

- Removes only the running executable (`process.execPath`), and only for a
  standalone compiled release build. A Bun source or `bun link` run is refused
  with a pointer to CONTRIBUTING.md. Windows is refused with a pointer to the
  manual steps in docs/windows.md and docs/guide.md, because a running `.exe`
  cannot be deleted.
- Prints exactly what will be removed and kept, then requires interactive
  confirmation (default No). Without an interactive terminal it exits nonzero and
  removes nothing unless `--yes` is given. `--yes` covers only the items of the
  chosen mode.
- `--remove-settings` also removes `config.toml`, `credentials/jira.json`,
  `credentials/linear.json`, `credentials/bitbucket.json`, the keyring items those
  files name, the `setup-hint-shown` and `keyring-retry` markers, the
  `update-check.json` cache and the three shell completion files, using the same XDG resolution as
  `src/config-paths.ts`. The `timber/` config, credentials, state, cache
  and data directories are then removed only if empty. Unknown files are never deleted;
  they are listed.
- Before anything is removed, every target is checked. A symlink, a target
  not owned by the current user, a non-regular file, or a path inside a Git
  worktree or Git directory is refused and nothing is removed.
- Repositories, worktrees, branches, `.timber.toml` and `<git common dir>/timber/`
  are never touched. One output line says so.
- After removal Timber warns on stderr when another `timber` is still on `PATH`
  and reminds the user to remove shell completion and `shell-init` lines they added. Shell
  startup files are never edited. Credential contents are never printed. No
  update notice or background update check runs after `uninstall`.

## Agent skills (#288)

```bash
timber skills get <topic> [--json]    # a guide for coding agents, as Markdown
timber skills list [--json]           # guide topics
timber skills install [--global|--local] [--agent <id>...] [--force]
timber skills status [--global|--local] [--json]
timber skills remove [--global|--local] [--force]
```

Topics are `timber` (worktrees: new, open, ls and the rest) and `review` (#297:
reviewing a branch, pull request or diff, the version 1 review document with a
complete example, publishing it with `timber review publish`, and applying
decisions). The guides
ship inside the executable, so `skills get` always describes the running
version. An unknown topic exits 1 and names the valid topics on stderr.
`get --json` prints `{"schemaVersion":1,"timberVersion","topic","description","markdown"}`;
`list --json` prints `{"schemaVersion":1,"topics":[{"name","description"}]}`.

`install` writes a short stub skill, `timber/SKILL.md`, that tells an agent to
use Timber instead of `git worktree add`, to find the CLI in `TIMBER_CLI` or
else as `timber`, and to run `timber skills get timber` before acting, or
`timber skills get review` for any review of a branch, pull request or diff,
and to publish or apply a Timber review. Timber only names `TIMBER_CLI` in the
stub; it never reads it. `install` replaces an unedited stub of an earlier
release (#311 and #331 reworded it); `status` reports such a stub as `outdated`.

### Review mode (#311)

`skills get review` prints a `## Mode` section right after the guide's title,
in plain and `--json` output alike. It names its source and has one line from
each of two environment variables, which the Timber app sets in the sessions it
starts:

| Variable | Value | The guide tells the agent |
| --- | --- | --- |
| `TIMBER_AGENT_REVIEWS` | `on` | Write every branch or pull request review as a Timber review (`review.json`), unless the person says otherwise. A diff not committed on a branch is reviewed the usual way. |
| `TIMBER_AGENT_REVIEWS` | `off` | Review the usual way and ignore the rest of the guide, unless the person asks for a Timber review, or to publish or apply one. |
| `TIMBER_AGENT_REVIEWS` | unset | Follow the guide when asked for a Timber review; after any other review, offer to turn it into one, and follow the guide if the person agrees. |
| `TIMBER_REVIEW_PUBLISH` | `auto` | When writing a Timber review, show the verdict and findings, then publish without asking, unless the person says otherwise. |
| `TIMBER_REVIEW_PUBLISH` | `ask` or unset | When writing a Timber review, show the verdict and findings, and publish only when the person agrees. |

Only those exact values count; anything else, including an empty value or
another case, counts as unset. The section is always printed, so with both
unset the guide is the earlier guide plus the offer. Only `skills get review`
reads these variables; no other command does, and the `timber` topic ignores
them.

Targets, under the home folder with `--global` (the default) or under the
current worktree's root with `--local`:

| Target | Global | Local | Read by |
| --- | --- | --- | --- |
| `shared` | `~/.agents/skills` | `.agents/skills` | Codex, Gemini CLI, OpenCode, GitHub Copilot CLI, Amp, Qwen Code, Pi; Grok Build globally |
| `claude` | `$CLAUDE_CONFIG_DIR/skills`, else `~/.claude/skills` | `.claude/skills` | Claude Code |
| `grok` | none (reads the shared folder) | `.grok/skills` | Grok Build |

The home folder is `HOME`, then the operating system's. On Windows it is
`USERPROFILE`, then `HOME`, then the operating system's, because agents find
their home through the operating system. A relative `CLAUDE_CONFIG_DIR` is ignored. These folders were checked
against each agent's documentation in December 2026; no agent documents
Windows paths, so Windows uses the same folders under the home folder.

- `install` always writes the shared target, and an agent's own target when
  that agent's home folder exists (`~/.claude` or `CLAUDE_CONFIG_DIR`,
  `~/.grok`), or, with `--agent`, only for the named agents. Agent ids are
  `claude`, `codex`, `copilot`, `gemini`, `grok`, `amp`, `opencode`, `qwen` and
  `pi`; an id read from the shared folder adds nothing. An unknown id exits 1.
- Each target prints one line: `Wrote <path>` or `Up to date: <path>`. A
  current stub is not rewritten. A stub that differs from every stub Timber has
  shipped is reported on stderr as `Left alone: <path> ...` and kept, unless
  `--force` is given; an unedited stub from an earlier Timber is replaced. Line
  endings are ignored when comparing.
- Only `<skills folder>/timber/SKILL.md` is written, through a temporary file
  in the same folder and a rename. The skills folders above `timber/` may be
  symlinks and are followed. A `timber/` folder or `SKILL.md` that is a
  symlink, is not a plain folder or file, or belongs to another user (checked
  where the platform has user ids), is never written or removed, even with
  `--force`. Its line on stderr starts `Refusing to change the Timber skill:`,
  the other targets are still handled, and the command exits 1. `status`
  reports it as `modified`.
- A `--local` install that wrote files ends with a line asking to commit them:
  until then they are untracked files, and `timber done` keeps the worktree.
- `remove` checks every target of the scope, detected or not. It deletes
  Timber's `SKILL.md`, then the `timber/` folder only when it is empty. Other
  files in `timber/` and other skills are never deleted. An edited stub is left
  alone and reported unless `--force` is given.
- `--global` with `--local` exits 1. `--local` outside a Git repository exits 1.

Exit codes:

| Command | 0 | 1 |
| --- | --- | --- |
| `install` | Every chosen target is current, or was left alone because it was edited | Usage error, unknown agent, an unsafe target was refused, or a write failed |
| `remove` | Every Timber stub of the scope is gone | An edited stub was left alone, usage error, unsafe target, or a removal failed |
| `status` | Status printed | Usage error or `--local` outside a repository |

`status --json` writes one JSON object and a newline to stdout. It changes
nothing. The app reads it to tell whether to offer an install or an update.

```ts
type SkillsStatus = {
  schemaVersion: 1;
  timberVersion: string;        // the running Timber, such as "0.4.0"
  scope: "global" | "local";
  root: string;                 // home folder, or the current worktree's root
  targets: {
    id: "shared" | "claude" | "grok";
    agents: string[];           // agent ids that read this folder
    path: string;               // absolute path of the stub's SKILL.md
    detected: boolean;          // always true for shared; else the agent's home folder exists
    state: "missing" | "current" | "outdated" | "modified";
    installed: boolean;         // state is not "missing"
    current: boolean;           // state is "current"
  }[];
};
```

`outdated` is an unedited stub from an earlier Timber, which `install`
replaces. `modified` is a stub someone edited, a file Timber did not write, or
an unsafe `timber/` folder or `SKILL.md`; `install` leaves it alone without
`--force`.

## Shell completion (TIM-23, #84, #85, #317, #318)

`timber completion bash`, `timber completion zsh`, `timber completion fish`, and
`timber completion powershell` emit activation scripts without editing shell startup files. The generator and
hidden completion transport bypass installation guidance, first-use state writes,
and interactive selection. Unsupported shells produce an actionable error naming
every supported command.

`timber setup` writes the same scripts to `completion.bash`, `_timber` and
`completion.fish` in `${XDG_DATA_HOME:-$HOME/.local/share}/timber` (absolute XDG
paths only) and prints one startup line per shell. Each line is quiet when its file
is missing. Existing regular files are replaced atomically; symlinks and other
file types are kept. A write failure warns on stderr without failing setup or
undoing saved settings. Windows writes none. The Zsh script starts with
`#compdef timber` and works from `fpath`, or sourced before or after `compinit`;
sourced first, it registers itself at the first prompt where `compdef` exists.

Public command and flag suggestions derive from the same Commander definitions
as dispatch and help. Repository suggestions read fresh Git worktree inventory
and cached refs without loading configuration, scanning file status, contacting
remotes, changing files/refs, running hooks, or launching editors/agents.
`done` offers only linked worktrees by branch/absolute path, including detached
paths. `open` also offers primary paths, local branches, and explicit
`remote/branch` cached selectors. A branch registered in several worktrees is
offered only by path, since its name is ambiguous at execution. Symbolic remote HEAD entries are omitted.
`new --base` and `done --base` can complete local/cached branch refs.
`skills get` completes guide topics and `skills install --agent` agent ids.

Prefix matching is literal and results are deduplicated and sorted. Missing Git,
inaccessible metadata, and non-repositories quietly yield no target candidates;
command/flag completion still works. The Git reads behind one Tab press share a
one-second deadline and skip optional locks; a stalled Git yields none as well. Dirty/stale/locked entries remain discoverable
and never imply safe cleanup. Normal execution retains all preservation checks.
Shell-independent candidate lookup returns raw selectors. Every adapter
transports them with NUL separators and inserts them literally, including spaces
and shell metacharacters, without evaluating candidate text. Bash parses its
command line for Readline; Zsh passes its native parsed words and lets `compadd`
quote insertion. Fish feeds native tokenized arguments to the same candidate
service and uses native literal insertion. Fish omits tab-containing selectors
because its completion API treats tabs as description separators; it must never
offer a truncated path. PowerShell sends its parsed words through the same
transport as Fish, starts Timber directly so Windows PowerShell 5.1 keeps empty
arguments and UTF-8 paths, and single-quotes words that are not plain. With no
candidates it returns an empty string so the prompt does not offer file names;
versions before 7.7 reject that string internally, with the same visible result.
It declines when `timber` is a batch file and a typed word contains `"` or `%`.
`timber setup` writes no PowerShell completion file, because PowerShell has no
autoload folder and a file would still need a profile line. See [shell completion](completion.md) for activation,
this Fish limitation, and the actually verified shell environments.

## Terminal folder after `open` and `new` (#378)

`timber shell-init <bash|zsh|fish|powershell>` prints a `timber` function to load from
a startup file, which Timber never edits. Like `completion`, it bypasses installation
guidance, first-use state writes, update traffic and interactive selection, and an
unsupported shell is an error naming every supported command. `timber setup` prints the
line for each shell after a successful save (PowerShell only on Windows).

For `new` and `open` only, the function sets `TIMBER_SHELL_DIRECTORY_FILE` to a new, empty,
private temporary file for that one process. Every other command passes straight
through. Timber reads the variable and removes it from its environment before starting
any process, so hooks, editors, agents and Git never inherit it. A value that is not an
absolute path means the function is loaded but wants no path.

Timber writes the worktree's absolute path, UTF-8 with no newline, as its last step and
only when the command exits 0 and the terminal should end there: an existing or created
worktree, including one opened in Orca or VS Code terminals, and an `open` whose editor
failed to start. It writes nothing on failure, a nonzero agent exit, cancellation, a
handoff to the Timber app, or with `--result-file`. It writes only to an existing,
empty, regular file of the current user and never follows a symlink there. Otherwise it
warns on stderr and keeps the exit status.

The function moves only when the exit status is 0 and the file is not empty, deletes the
file, and returns Timber's exit status. In PowerShell that is `$LASTEXITCODE`; `$?`, which
`&&` and `||` read, is set too on a best-effort basis, since PowerShell has no public way
for a function to do so. Timber keeps the terminal, so prompts and agents work as without the
function. Bash, Zsh and Fish define it only in interactive shells, and PowerShell ignores
the path when a script file is among the callers.

Without the variable, a successful `new` or `open` in an interactive terminal prints on
stderr how to load the function, unless the terminal is already inside the worktree or
the worktree was handed to the app. See [shell-init](shell-init.md).

## Arena creation (post-1.0, TIM-20)

`timber arena new <name-or-ticket>` prepares at least two fresh attempts from one pinned
commit and identical immutable task instructions, then launches agents sequentially
in the invoking terminal. This enhancement does not block stable release;
resume and pick are specified below.

### Lifecycle boundaries

[TIM-20](https://github.com/Coding-M8s/timber/issues/40) owns creation and initial
sequential foreground launches. Existing committed progress is a source for fresh
attempts, whether its branch is local or remote and whether it has a worktree.
Source selection never adopts that branch as an attempt. Existing arena identities
and attempt destinations fail preflight rather than implicitly resuming or replacing
work. Ticket-key input is a source-selection convenience within this lifecycle;
it does not change the task, isolation, execution, or preservation contract.

[TIM-21](https://github.com/Coding-M8s/timber/issues/41) owns recovery/revisit of a
recorded attempt. It must revalidate membership, reuse the task/configuration,
preserve the attempt's evolved committed and uncommitted state, and require explicit
setup retry. Workspace continuation does not promise universal conversation restore.

[TIM-22](https://github.com/Coding-M8s/timber/issues/42) owns grouped summaries and
human winner selection: attempt labels, agents, branches, paths and known states;
tracked committed/uncommitted changes against the recorded base; separate untracked
indicators; and inspection/reopen paths. A selected winner remains intact. Losing
work is eligible for cleanup only through the ordinary preservation checks, and
selection itself is not publication or integration evidence.

Creation exposes live foreground output, paths and stage/exit outcomes. These
contracts do not add collected final-answer reports, automatic quality judging,
parallel/background session management, automatic merging/publishing, or implicit
process killing. Resume and pick are specified below.

### Tool, model, effort, and runs

`--tool <query>` starts an ordered native (`codex`, `claude`, `cursor`, `gemini`,
`grok`, `opencode`, `copilot`, `qwen`, `amp`, `pi`, `antigravity`) or manual group; `--preset <query>` starts a saved
agent configuration group. `--model <id>` and `--effort <level>` attach only to a
tool group; when both appear, model comes
first. `--runs <count>` attaches to either tool or preset and defaults to one.
A preset owns its model/effort/arguments, so overrides are rejected. Require at
least two runs overall and positive safe integer counts/total; no fixed upper
cap in parser, questionnaire, plans, or storage. Counts control batch size, while
agents remain sequential. Practical scale depends on resources/runtime limits;
distributed or million-run execution is not established. Reject orphan/duplicate
fields, models/effort for manual groups, and unsupported effort before mutation.

Public labels use “Agent tool,” “Model,” “Effort,” “Runs,” and “Agent preset.”
Draft --harness/--attempts/--task-file/--participant and preset colon counts have
no compatibility aliases. Internal v1/v2 harness fields retain their identity.

A shared matcher ranks exact canonical values, then canonical prefixes, then
fuzzy name/label/keyword matches. Ranking uses fuzzysort behind a small pure
adapter; terminal and catalog ownership remain separate. Tools/models/presets
share it between flags and guided selection. Unique matches resolve; ambiguity
requires explicit searchable selection in an interactive terminal, or actionable
exact choices without prompting in scripts. Terminal search treats letters and
digits as query text, preserves pasted answers, scrolls within terminal height,
and restores original terminal modes. Cancellation remains mutation-free. Unknown
custom model IDs pass literally to the tool; do not guess their capabilities.
Wizard custom IDs are always literal. Resolve flag queries once and preserve the
exact selected value through planning, storage, and launch.
Never fuzzy-match task text, branch refs, or record identities.

Interactive order is tool → model → supported effort → run count; an agent preset
supplies the saved configuration and goes to run count. Model omission passes no
native override, never infers another session's selected model. Model discovery
is invocation-local and tool-specific: bounded/closed-stdin `cursor-agent models`,
Codex's local model cache, Claude's native aliases from installed CLI help, and
bounded/closed-stdin `agy models` for Antigravity (agy fetches the list through
its own sign-in), plus configured exact preset models. Native command discovery is bounded to eight
seconds and 1 MiB output; failure is visible and leaves default/custom/preset
paths. Cache/aliases do not promise account availability. Do not build a provider
integration framework, start agent tasks for discovery, or dump private native
configuration/credentials into diagnostics.

`--default-effort <level>` sets an arena-wide fallback independent of flag order.
A native tool group's `--effort <level>` overrides it; `--effort default` opts that
group into native defaults. A preset's saved effort wins over the fallback; native
presets without saved effort inherit it. Manual and wrapper groups, and native
tools without Timber effort support (Gemini, Grok, OpenCode, Copilot, Qwen Code,
Amp, Pi), do not
inherit native effort. Validate every other resulting native tool/model
separately before Git mutation; unknown/unsupported levels fail with no silent
skip. Global `default`
means no fallback. Guided selection offers inheritance and native opt-out after
model selection, alongside supported model-specific levels. Preset definitions and
ordinary agent configuration are never mutated by invocation defaults.

Effort choices are the capability levels available for that selected tool/model,
plus native default; no common universal scale. Missing metadata means no effort
picker/override, rather than guessed levels. Antigravity is the one exception:
agy documents `--effort` as a session-wide option with six levels, so a listed
model that does not name a level is offered all six. Codex translates to
`--config model_reasoning_effort="<level>"`; Claude and Antigravity to native
`--effort`; Cursor
uses variants actually advertised by its model listing. Explicit conflicting
Cursor model variant and effort fail; wizard effort selection can choose another
advertised variant. Claude general help is not model-specific capability evidence;
its aliases retain unknown effort support, with a visible notice, no effort picker,
and no override. Users can select supported effort inside Claude. Recognized effort
spellings, including Codex `ultra`, share one definition across discovery,
validation, and storage; only model-advertised subsets are offered. Antigravity
accepts only the six levels agy documents (`none`, `low`, `medium`, `high`,
`xhigh`, `max`) in any field, because agy does not check them itself; a listed
model whose ID and name both end in a level accepts only that level, and one
whose ID ends in a level its name does not confirm has unknown levels. For the
same reason Timber accepts Antigravity `--mode` only as `accept-edits`, `auto` or
`plan`.
Reviews and launch output label explicit effort as requested, native omission as
tool/model default, and effective runtime effort as unknown in both cases. Capture
an inherited `CLAUDE_CODE_EFFORT_LEVEL` for Claude defaults in optional V2
`effortEnvironment`: recognized spellings or `auto` only, otherwise `unrecognized`
without raw contents. It is observation of inherited input, not model capability
proof or effective effort. Explicit validated Claude effort sets the child's native
flag and environment variable to the same requested level; do not modify the parent
process environment or other tools. Native settings can still override a request.

Native account/model policy remains authoritative. Presets
may store optional native `effort`; reject duplicate field/native-argument effort.

Built-ins invoke `codex`, `claude`, `cursor-agent`, `gemini`, `grok`, `opencode`,
`copilot`, `qwen`, `amp`, `pi`, or `agy` on PATH. Never substitute Cursor editor `cursor`
or ambiguous `agent`. Antigravity runs only as `agy` found on PATH: a preset or
ordinary agent with another command or an absolute path is refused, to stay
inside Google's Antigravity terms (see [IDE contract](ide-contract.md#antigravity-terms)).
One table in `src/arena/tools.ts` holds each native tool's program, model flags,
argument allow-list, effort support and task handoff. Every native tool except
Amp starts an interactive session seeded with the handoff prompt: `-- <prompt>`
for Codex, Claude, Cursor, Grok and Pi (Grok has subcommands, so `--` is
required), `--prompt-interactive=<prompt>` for Gemini, Qwen Code and Antigravity,
`--prompt=<prompt>` for OpenCode (its positional is a project directory), and
`--interactive=<prompt>` for Copilot. Amp is the one exception: it accepts a
first message on its command line only in execute mode, so Timber passes
`--execute <prompt>`; Amp runs one turn in the invoking terminal, prints its
final message, and exits, with no chance to reply. `__app-arena tools` marks it
`interactive: false`. A chosen model is passed as
`--model <id>`. Gemini, Grok, OpenCode, Copilot, Qwen Code, Amp and Pi have no
Timber effort support:
an `effort` field is rejected, native effort flags are not allowed, and an
explicit `--effort <level>` for them fails as unsupported. Like wrappers, their
groups and presets do not inherit `--default-effort`; they keep the native
setting. A separate native option value may not start with `-` (use
`--option=value`, except for Pi, whose parser matches flags exactly and so
refuses the `=` form), because some parsers read it as another flag. Amp models
must be `provider/name`, and Pi `--provider` needs a model; both are checked
before Git mutation. Adding tool
names changes short `--tool` queries: `co` now matches `codex` and `copilot`,
and `g` matches `gemini` and `grok`; `a` matches `amp` and `antigravity`, and
`agy` finds Antigravity through its program name. Gemini, Grok, OpenCode, Copilot, Qwen Code, Amp and Pi have no model
discovery. Flags, versions and provenance are listed in the
[guide](guide.md). Named presets own custom executable
paths/literal args. Strict `[arena.agents.<name>]` tables accept tool (`codex`,
`claude`, `cursor`, `gemini`, `grok`, `opencode`, `copilot`, `qwen`, `amp`, `pi`,
`antigravity`, `wrapper`), command, args (default []), and optional native model/effort. Older
Timber releases reject the eight newer tool names in config and in arena records; records from older
releases still load. Wrapper model/effort belong in literal args, not native fields.
Accept unambiguous native --model/--model=..., Codex -m, and native effort arguments;
restricted argument boundaries prohibit implicit prompt/subcommand/workspace/
background/resume behavior. Amp's one-turn execute mode is the handoff itself,
not a preset option; presets cannot add another `--execute`. Cursor native args initially accept only --model.
Validate every config scope even for unused/overridden presets. Merge whole named
presets; per-name false and arena=false remove inheritance. Setup preserves arena
tables. Ordinary [agent]/workflow contracts remain compatible; ordinary-agent
reuse asks task handoff explicitly. `configured` and `manual` stay reserved.

Names match `^[a-z][a-z0-9_-]{0,47}$`. Exact uppercase ticket input retains its key
as context and derives a lowercase arena identity; `--name <name>` overrides it,
including for multiple pieces of one ticket. No task text or Jira body is inferred
from the key. Prompt/file or interactive instructions describe remaining work.
The issue selectors `github:<n>`, `jira:<KEY>` and `linear:<KEY>` are ticket input
too: `github:12` uses the key `GH-12` (the arena name `gh-12`, and ticket branches
such as `GH-12-title`), and a Jira or Linear key in any case is uppercased. A bare
number is not ticket input; use `github:<n>`.

Ticket input also names the issue every attempt links to, as `new` does: a selector
names its tracker, and an exact uppercase key names one only when the default
tracker is Jira or Linear. A lowercase name, a key under any other default tracker,
a branch or a sentence links nothing, and Timber does not guess. Right after
loading configuration, before any prompt, the issue is looked up once to confirm it
and read its URL; closed and completed issues are accepted, as for `open --issue`.
A default-tracker key the tracker reports missing prints a note and links nothing;
every other lookup failure, including a missing selector issue, stops before
anything is created. Review and the start text show the issue. Source selection
does not use the lookup.

### Source resolution and confirmed refresh

Explicit `--base <branch-or-ref>` wins, including exact local full refs and explicit
remote/branch selectors. Missing explicit base is an error. Without it, ticket input
seeks local committed branches first; unique local progress needs no source
worktree, and source selection stays offline (the issue lookup above does not).
Multiple matches require a stable chooser or exact noninteractive
selector. Ticket matching recognizes the key at the start of a slash-delimited
branch segment followed by end or `-`, `_`, `.`; no arbitrary substring or longer
key match. This arena policy does not alter ordinary new/open matching.

With no local ticket match, discover live remote heads respecting explicit/configured
remote selection, otherwise relevant remotes. Discovery failure blocks fallback.
Only successful absence permits configured/default base selection. Name-only input
uses ordinary precedence: configured base, selected remote default, then unambiguous
local main/master. Selected local refs remain offline; selected remote refs require
refresh, even if cached. Source worktree creation is never needed. Raw SHA base
selection is outside this interface.

Source discovery and complete destination/input preflight are read-only. Interactive
review shows source ref and advertised/validated commit, ticket/default-source note,
tool/model/effort groups, counts and destinations; defaults to Cancel. Task body and raw
arguments are omitted. Keep one prompt lifetime through source choice/review and
restore modes before Git/setup/launch actions. Cancellation before confirmation
returns zero without refs/files/records changes. Noninteractive explicit input is
confirmation, with no prompts.

After confirmation, refresh only the selected remote branch with argument arrays,
closed stdin, disabled Git terminal prompting, and bounded runtime. Verify the
fetched commit equals the reviewed advertisement; a moved tip or failed fetch stops
without attempt creation, never silently falling back to stale cached refs. Report
that this explicitly confirmed fetch may have updated cached refs. A local selected
commit stays pinned even if its branch later advances. All attempts use the exact
one recorded commit. Never copy/stash/reset/commit source modified, untracked, or
ignored content, nor create or publish the source branch locally.

### Attempts, records, and failures

Generate fresh branches `arena/<name>/<group-label>-<ordinal>` and use existing
configured/default worktree paths. Validate the whole batch's local refs, namespace,
paths, primary protection, and known remote target names before confirmed fetch or
creation. Known remote attempt-name/namespace collisions require another arena
name; source branches are read, not reused as attempts. Local sources consult cached
remote inventory and stay offline. Remote sources also consult discovered live
heads; unknown/unreachable remote collisions cannot be ruled out offline.
Creation still rechecks local targets and expected physical paths at mutation time.

Reserve `<commonGitDir>/timber/arenas/<name>/` exclusively after source finalization.
Private dirs 0700 ([repair rule](#storage-folder-permissions-379))/files 0600 hold immutable `task.txt` and atomic versioned manifest.
Manifest reads have no fixed byte ceiling tied to attempt count; regular-file,
private-permission, symlink, schema, and identity checks still apply. Task snapshots
retain their separate 1 MiB limit. V2 includes arena/attempt UUIDs, canonical repository identity, pinned base, source
selector/provenance, optional ticket key, requested tool/model/configuration and optional effort
reference/fingerprint, task reference/digest, Git/worktree identities, stages and
exit/signal outcomes. No raw task/command argument dump. V1 and existing V2 records remain readable unchanged. Missing optional effort
remains unknown/default; never synthesize historical effort or model defaults. Reject unsupported,
malformed/inconsistent/stale records, unsafe/symlink metadata, changed task snapshots,
and active/interrupted invocation locks. Never overwrite an arena or take ownership of an existing invocation lock.
Reciprocal UUID markers prevent adopting removed/recreated worktrees by path/name.
Git remains authoritative and membership is never cleanup/deletion proof.

`--prompt-file` paths resolve from invoking cwd: nonsymlink regular UTF-8, nonblank, no NUL,
at most 1 MiB; preserve bytes. Interactive multiline entry finishes with /done and
supports explicit cancellation. Optional quoted `--prompt <text>` uses the same
validation/snapshot and is mutually exclusive with --prompt-file; it appears in
Timber argv/shell history but is never echoed in review/diagnostics. Native launch appends `--` plus an identical prompt
to read the private absolute snapshot; body never enters native agent argv. Wrapper handoff uses
TIMBER_TASK_FILE without guessed flags. Agents receive arena/attempt/repository/
worktree/branch environment data; inherited TIMBER_WORKFLOW/TIMBER_TASK_ID are
removed. Tools may store their own transcripts/output; native model file access is
not universally guaranteed by Timber transport tests.

Each attempt saves a base association right after it is created and bound, as
`new` does: the ref the arena resolved, so `--base <ref>` saves that ref, the
default source saves the configured base or remote default, and a ticket source
saves that ticket branch. `timber base`, `ls`, `rebase` and `done` read it like any
other saved base. A save failure stops the arena as a creation failure for that
attempt: its worktree is created and bound and stays, later attempts are not
created, and Timber prints `timber base --set <ref> -- <path>`. That retry saves
the base only; the arena does not resume creation, and resume refuses an attempt
whose creation failed.

An attempt whose input names an issue then saves the issue link, as `new` does,
right after its base. A link save failure is a creation failure for that attempt
in the same way: its worktree and base stay, later attempts are not created,
resume refuses it, and Timber prints
`timber open --issue <selector> --no-editor --no-agent -- <path>`, which saves the
link only.

Create/bind all attempts, run ordinary hooks for all, then editor policy and optional
foreground agent per attempt. `--no-agent` prepares only. Explicit group selection
opts into initial interactive launch independent of ordinary agent.enabled.
Noninteractive native/wrapper preparation requires --no-agent and explicit prompt/file/groups;
manual needs no agent flag. CLI editor overrides and preflight remain as before.
Immediately revalidate reciprocal Git/UUID identity before each external setup,
editor and agent boundary, including after awaited editor startup. Await one owned
agent with inherited terminal stdio and existing signal handling; no detach/unref.
Stop first failed stage/nonzero child, retain all completed state, preserve numeric
statuses including 130/143, and never claim exit zero proves quality/integration.

Persist intent before hooks/launch and actual outcomes afterward. Stages: planned,
created, setup-running, ready, launch-running, exited, failed; failures identify
creation/setup/editor/agent. Metadata errors stop later stages; uncertain crash
states never authorize implicit replay or recreation. Source-fetch failure may
leave only refreshed cached refs; later failures retain private records/workspaces.
Inspect timber ls, reopen with `timber open --no-editor --no-agent -- '<path>'`, or
explicitly rerun hooks with --setup. Use arena resume below to relaunch the recorded
tool/preset with its task snapshot. Ordinary open --agent uses ordinary config, not
the arena preset. No automatic winner, merge, publish, cleanup, or unrelated process kill.

### Downstream Arena consumers

TIM-21 must reuse recorded exact tool/model/configuration, optional requested
effort and task snapshot after Git identity revalidation; synchronize explicit Claude
effort with its child environment. Optional inherited effort observations may be
shown as historical inputs, never runtime confirmation. Absent historical
values stay unknown and never trigger guessed overrides. TIM-22 may display
these selections alongside state/diffs and retain its existing human selection
and preservation rules. Neither command should rerun fuzzy resolution against
mutable current catalogs to reinterpret a recorded run. No resume, winner,
comparison, merging, cleanup or parallel-session behavior is added by selection.

Apps list arenas, read each attempt's exact agent command, and read `arena new`
and `arena pick` outcomes through the
[arena machine interface](ide-contract.md#arenas-for-app-consumers-experimental-v1).
`arena new --result-file` requires `--no-editor --no-agent`.


## Arena resume (TIM-21)

`timber arena resume <name> [--attempt <label>] [--setup] [--no-agent]
[--editor | --no-editor]` revisits one recorded attempt. Names use the existing exact
arena-name validation. `--attempt` is an exact recorded label, not a fuzzy query,
branch/path selector, ticket resolver, or numeric index. Without it, an interactive
chooser presents recorded labels, tools, stages, branches and paths using stable UUID
values. Reject unoffered values; cancellation prints `Cancelled.`, returns zero,
and does not acquire a lock or write records. Without a chooser require `--attempt`,
show at most five sorted labels plus total count, and never prompt.

Discover the current repository and read the existing private record/task. Use the
same primary configuration scopes and validate both independently. Resume never
fetches refs, resolves a replacement base, creates/binds/recreates worktrees or
branches, resets evolved HEAD, cleans files, or changes another attempt. Preserve
committed, modified, untracked and ignored work. External trusted hooks/agents may
intentionally change work; Timber does not roll back those side effects.

Resume explicitly launches the assigned native/wrapper participant independently of
ordinary agent.enabled unless `--no-agent`. Require interactive stdin/stdout and CI
off before record updates for agent launch. Unattended use requires exact selection
and `--no-agent`; manual attempts have no agent/TTY requirement. Editor settings and
explicit overrides follow arena new. Setup precedes editor startup, which precedes
one awaited foreground agent with existing stdio/signals/status handling. TIM-27
editor-owned agent terminals remain specific to ordinary new/open.

Reconstruct the participant without catalog discovery or fuzzy matching. V2 built-ins
use recorded exact tool/model/optional requested effort; preset and ordinary sources
must reconstruct from the original configuration reference and match the fingerprint
of tool/executable/resolved literal arguments. Replay only recorded invocation effort
when it was added to a preset with no configured effort. Verify recorded model/effort
consistency and fingerprint; never silently substitute a missing/changed definition.
V1 uses recorded references/tool and exact fingerprint proof without inventing source,
model or effort fields. Missing optional historical values stay absent/unknown.
If exact reconstruction cannot be proven, explain original-configuration restoration
or workspace revisit with `--no-agent`. Check required executable availability before
updates. `--no-agent` does not require participant recovery, but malformed existing
repository/global configuration remains an error. External profiles, provider defaults,
PATH binary identities and tool versions are not frozen by a command fingerprint.

Keep the original task path/bytes/digest and native file-read instruction or wrapper
TIMBER_TASK_FILE handoff. Set the established arena/attempt/repository/worktree/branch
agent environment; clear inherited TIMBER_WORKFLOW and TIMBER_TASK_ID. Synchronize
explicit recorded Claude effort with its child environment. Historical inherited-effort
observations are never replayed as overrides; requested effort does not confirm
runtime effort. Do not log task body, raw argv, configuration values or raw launch
exceptions. Hook/agent output keeps its existing stream behavior.

Setup retry is explicit: `created`, `setup-running`, or `failed/setup` requires
`--setup` before an agent starts. `--setup` reruns all current ordinary post_create
hooks from the beginning once, even after prior success; no workflow hooks are
introduced. Never infer a partially executed hook is safe to replay. Without setup,
`--no-agent` may revisit these stages without changing lifecycle history. A revisit
without setup or agent preserves existing stage/exit/signal fields on editor success
and failure. Manual revisit follows the same rule. Unbound/planned or failed-creation
attempts cannot be adopted. `launch-running` and failed stages without a classified
cause, or non-failed stages carrying a contradictory failedStage, refuse external
actions pending inspection and explicit repair.

Read/select before acquiring a lock. Exclusively create a fresh active.lock only in
an existing private arena directory, then reread schema/repository/task and compare
the entire manifest with the selection snapshot. Changed records fail without
replaying work; release only the newly owned lock. Never reuse creation reservation,
replace arena/run UUIDs, overwrite task/markers, steal/clear an existing lock, or
perform automatic interrupted-stage repair. Updates use existing atomic manifest
publication and preserve V1/V2 versions and unrelated attempts. Persist setup/launch
intent before actions and actual outcomes after; stop later actions if publication
fails. Verify lock ownership before saves, task checks and release. Lock initialization
errors distinguish an existing lock from permission/capacity/I/O failures. If token
write, sync or close fails after creation, remove only the same owned file, verified
by filesystem identity; never remove a replacement lock. Failed/unverifiable cleanup
retains the lock and requires inspection, with the storage failure still reported.

Immediately before each setup/editor/agent boundary validate repository, absolute
path, branch, administrative Git directory and reciprocal UUID membership against
Git, then verify task integrity. Repeat after awaited setup/editor operations; evolved
commits/dirty files do not invalidate membership. Missing, stale, replaced or unbound
identities fail with inspection guidance and no recreation. Persist actual exits and
signals, including 130/143, and retain work on every failure. Diagnose affected attempt,
failed stage and a safely renderable exact resume retry; setup failures include
--setup. Retry hints preserve explicit --no-agent and editor enable/disable choices.
If saving a failed outcome also fails, retain the original failure detail and report
that additional metadata failure separately. Successful/skipped editor completion
is revalidated, including editor-only visits. Before an agent launch, persist ready
after editor completion, then persist a separate launch-running agent intent. Lock/uncertain metadata failures require inspection rather than automatic
retry. Do not detach agents, run concurrent attempts, manage unrelated processes,
merge, publish, compare, pick, or clean up.

Resume guarantees workspace continuation for valid retained identities, not universal
agent conversation restoration. No native resume flags/session IDs are inferred.
Only explicit tool/wrapper support may restore a conversation. Exit zero never proves
quality, integration, or a winning attempt.

## Arena pick (TIM-22)

Status: incomplete beta under active testing, not a finished stable feature.
Display this status in command help and invocation output. Interface and behavior
may change before stable release; the preservation rules below are enforced now.

`timber arena pick <name> [--inspect | --winner <label>] [--keep-branch] [--keep-ignored] [--take-name]`
compares recorded attempts, records an explicit human winner, and removes the
other attempts after archiving their work. `--inspect --json` and
`--result-file <path>` give apps the comparison and each attempt's outcome; see
the [arena machine interface](ide-contract.md#arenas-for-app-consumers-experimental-v1).

### Comparison

One line per attempt: label, recorded tool/preset, recorded model and requested
effort when known (never inferred), lifecycle/exit state, and its work: commits
since the pinned base with a diff stat, uncommitted tracked changes (staged and
unstaged together) against HEAD, and the untracked file count. Committed and
uncommitted work are shown separately, so a clean net diff never reads as an
empty attempt. Paths follow on the next line. `--inspect` changes nothing, adds a
safely quoted `git diff <base>` command per attempt and a reopen command, and
cannot be combined with `--winner`. Comparison failures (missing or replaced
identity, unknown status) are shown with their reason. Git runs with argument
arrays, `--no-ext-diff --no-textconv`, and no task or argv output.

### Selection

Without `--winner` an interactive chooser is required; it offers only attempts
whose worktree still exists, keyed by UUID. A second confirmation lists the
winner, the attempts to remove, and the ignored-file and branch policy, with
Cancel as the default. Cancellation changes no files, refs, or records and takes
no lock. `--winner <exact-label>` authorizes selection and cleanup without
prompts; an unknown label is rejected with the valid labels. The winner must be
inactive and pass reciprocal Git/UUID identity validation. Its branch and
workspace are never modified, including local edits, unless `--take-name` is
given (see below). Nothing is merged or pushed.

The winner may be changed by a later pick while it still has a worktree. The
previous winner is then an ordinary loser and is archived before removal.

### Archive before removal

Choosing a winner is not evidence that other attempts are published, so pick
preserves them itself. Before removing a loser, Timber writes a ref
`refs/timber/arena/<name>/<label>` (suffix `-2`, `-3`, ... when taken; existing
refs are never overwritten) pointing at:

- the loser's HEAD when it has no uncommitted or untracked files, or
- a snapshot commit whose parent is HEAD and whose tree holds all tracked and
  untracked, non-ignored files, built with a private temporary index under a
  fixed `Timber` identity. The attempt's own index, files, and refs are untouched.

Ignored files are not archived. They are deleted with the worktree by default;
`--keep-ignored` keeps any attempt that contains them. Local changes inside
submodules cannot be archived and keep the attempt. The archive is recorded in
`pick.json` before removal. Restore with
`git worktree add -b <branch> <path> refs/timber/arena/<name>/<label>`.
Archive refs are never deleted by Timber.

Removal uses ordinary `cleanupWorktree` with the archive step as its discard
authorization: the discard fingerprint is captured before archiving and checked
again immediately before `git worktree remove --force`, so files changed after
archiving (including by hooks) keep the attempt. Deleted-upstream auto-discard is
routed through the same archive step. Hooks, identity, operation and base
protections are unchanged, and ordinary `done` behavior is unchanged. Local loser
branches are deleted with the expected-OID guard; `--keep-branch` keeps them.
Remote branches are never deleted.

### Protection and boundaries

Acquire the existing exclusive arena lock, reread the exact manifest, task, and
pick snapshot, and verify them before every write. Revalidate the winner and each
loser's membership, path, branch, reciprocal identity, and inactive lifecycle
before archiving, before removal (after hooks), and before branch deletion.
Primary, winner, running or interrupted attempts, and unrelated or replaced
worktrees are kept with a reason. Never steal locks or recreate arenas.

### Taking the arena's name

With `--take-name`, once every other attempt is removed or already removed, the
winner takes the arena's name: `git branch -m arena/<name>/<label> <name>`, then
`git worktree move` to the folder `timber new <name>` would plan, with the same
path rules. Files, index, ignored files, stash entries, reflog, branch config
and the saved base and issue link stay intact: both records name the worktree's
path, so each is written again at the new folder. Nothing is merged or pushed and
no remote branch is renamed. Archive
refs are unchanged.

- Before anything changes, an existing local branch `<name>`, a known remote
  branch `<remote>/<name>`, or an existing destination folder refuses the pick
  with the reason; nothing is renamed, archived or removed. The check repeats
  right before the rename.
- If any attempt is kept, the winner keeps its branch and folder, the reason is
  printed, and the pick exits nonzero. Rerunning the printed command (which
  includes `--take-name`) finishes the pick and the rename.
- The planned rename is saved in `pick.json` before Git changes anything and
  marked done afterwards. A pick interrupted between the branch rename and the
  move is finished by rerunning (a killed process leaves the arena's invocation
  lock, which is inspected and removed first, as for any arena command); the
  winner is found by its private identity marker, never by name. If the move
  fails cleanly, the branch name is put back and the plan dropped. A winner that
  already took the arena's name is a no-op.
- If the saved base or issue link cannot be written at the new folder, the rename
  stands, the reason is printed for each, and the pick exits nonzero. One failing
  does not stop the other. Rerunning the printed command moves what is left. A
  winner with no saved base or link, from an arena made before attempts saved one
  or with no issue, keeps none.
- After the rename, `--inspect`, `--inspect --json` and `__app-arena list` show the
  winner at its new branch and path. A different winner can no longer be picked.
- Timber cannot see processes running in the winner. It must be inactive: stop
  its terminals and agents before the rename and reopen them in the new folder.
  `arena resume` does not follow a renamed winner; open it like any worktree.

### Outcomes and repeat

Each loser prints `Removed`, `Partly removed` (worktree gone, branch kept), or
`Kept` with a reason. Any kept or partial result exits nonzero and prints the
exact rerun command. A repeat reads live Git state: attempts whose worktree is
gone are shown as removed and skipped, and recreated branches or paths are never
adopted or deleted. Original V1/V2 manifests and lifecycle records are never
rewritten; private versioned `pick.json` holds only the winner UUID, archives,
and the winner's rename when `--take-name` was used.

Never kill processes, manage background agents, merge, publish, stash, or reset.
Removal frees disk; RAM is released when agent processes exit, and lifecycle
metadata cannot detect every external process. Concurrent writers to targets
remain outside the guarantee.
