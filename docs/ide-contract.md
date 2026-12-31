# Experimental IDE machine interface (v1)

This additive interface is experimental. It supports repository inventory,
ordinary New/Open outcomes, Rebase, Merge, Publish and PR outcomes, reading, saving and
checking settings for app consumers, reading each worktree's pull request,
reading when a pull request was opened and merged and how its first checks
ended, reading the end of a failing check's log, listing who can review a
worktree's pull request, reading a worktree's linked
issue, listing recovery backups, creating, restoring or
deleting one recovery backup, and listing, launching, creating and picking arenas.
It does not change the existing
human CLI, release version, setup/provider/workflow behavior, or platform promises.
No IDE consumer is included. Rebase, Merge, Publish and PR records, native cleanup approval,
[settings for app consumers](#settings-for-app-consumers-experimental-v1),
[pull requests for app consumers](#pull-requests-for-app-consumers-experimental-v1),
[pull request history for app consumers](#pull-request-history-for-app-consumers-experimental-v1),
[check logs for app consumers](#check-logs-for-app-consumers-experimental-v1),
[reviewers for app consumers](#reviewers-for-app-consumers-experimental-v1),
[linked issues for app consumers](#linked-issues-for-app-consumers-experimental-v1),
[issue updates for app consumers](#issue-updates-for-app-consumers-experimental-v1),
[backups for app consumers](#backups-for-app-consumers-experimental-v1),
[arenas for app consumers](#arenas-for-app-consumers-experimental-v1), and the
[backup create](#backup-create-outcome), [backup restore](#backup-restore-outcome) and [backup delete](#backup-delete-outcome) outcomes are described below. Linux x86_64 is the tested
initial target. Consumers must check `schemaVersion` and reject unsupported versions.
Within v1, ignore additional object fields; incompatible changes require a new version.

## Invocations and channels

Run the Timber executable with literal argument arrays and a captured repository
cwd. Never parse the human table, derive a worktree path from a ticket, or duplicate
provider/branch resolution.

```sh
timber ls --json
timber backup list --json
timber new 'feature name' --result-file /private/temp/new.json --no-editor --no-agent
timber new 'jira:ENG-42' --branch 'ENG-42-short' --result-file /private/temp/new.json --no-editor --no-agent
timber open 'GH-123' --result-file /private/temp/open.json --no-editor --no-agent
timber open --setup --result-file /private/temp/retry.json --no-editor --no-agent -- '/absolute/worktree path'
timber rebase --result-file /private/temp/rebase.json -- '/absolute/worktree path'
timber merge --result-file /private/temp/merge.json -- '/absolute/worktree path'
timber base --set origin/main --result-file /private/temp/base.json -- '/absolute/worktree path'
timber publish --result-file /private/temp/publish.json -- '/absolute/worktree path'
timber pr --title 'Add login' --result-file /private/temp/pr.json -- '/absolute/worktree path'
timber backup create --paused-rebase --result-file /private/temp/create.json -- '/absolute/worktree path'
timber backup restore --result-file /private/temp/restore.json -- '<id>' '/absolute/new directory'
timber __app-backup delete --id '<id>' --record-sha256 '<digest>' --result-file /private/temp/delete.json
timber __app-backup delete --name '.incomplete-<id>' --result-file /private/temp/delete.json
timber __app-arena tools
timber __app-arena models '<tool>'
timber __app-arena list
timber __app-arena launch '<arena>' --attempt '<label>'
timber __app-bot list [--with-answer-bots] [--with-watch-bots]
timber __app-bot new -- '<template>' '<name>'
timber __app-bot verify -- '<name>' '/absolute/worktree path'
timber __app-bot check --skip '<key>' -- '<name>'
timber __app-bot take --digest '<hex>' --workflow-digest '<hex>' -- '<name>' '<key>'
timber __app-bot take --slack --digest '<hex>' --workflow-digest '<hex>' -- '<name>' '<key>'
timber arena new '<name>' --prompt-file /private/temp/task.txt --tool codex --runs 2 --no-editor --no-agent --result-file /private/temp/arena.json
timber arena pick '<arena>' --inspect --json
timber arena pick '<arena>' --winner '<label>' --result-file /private/temp/pick.json
timber arena pick '<arena>' --winner '<label>' --take-name --result-file /private/temp/pick.json
```

`ls --json` writes exactly one UTF-8 JSON object plus newline to stdout after
command execution, including discovery/configuration/listing failures. Diagnostics
and metadata warnings go to stderr. It suppresses first-use installation guidance
and its marker write. Inventory remains offline, validates ordinary configuration,
and includes manual Git worktrees. Sort primary first, then by registered path.
Unknown status or invalid saved metadata never hides a Git worktree row. Each row
carries its saved `base`; the matching stderr warning for invalid metadata remains.
`ls --json` does not read ignored files: every `ls` row's `status.ignored` is `[]`,
which means "not inspected", not "none". Its `modified` and `untracked` lists are
complete. Statuses and saved base and issue reads run a few worktrees at a time.
Records from `new`, `open` and `__ide-done preview` still list ignored files.

`new` and `open` accept `--result-file <path>`. Both explicit `--no-editor` and
`--no-agent` are required, even when configuration has no launchers. Positive and
negative launch flags conflict as usual. This prevents configured ordinary,
workflow, and Orca launches. Required setup still runs: ordinary hooks precede
workflow hooks; existing opens rerun them only with `--setup`. Provider resolution,
workflow selection, saved bases and preflight checks retain their ordinary behavior.
A workflow applies only to the invocation that names it with `--workflow`; Timber
does not save it, so it is not part of any `--result-file` record. Only the
[app handoff](#handing-off-from-app-terminals-experimental-v1) names it.

To create an issue worktree under a name other than the generated one, pass
`new <issue> --branch <name>`. The name must start with the issue ID and `-`
(`GH-<number>-` for GitHub), keeps the issue link, and is never shortened or
prompted for. A failed check writes a failed record and creates nothing. See
[explicit branch for an issue](cli-contract.md#explicit-branch-for-an-issue-214).

`rebase` accepts `--result-file <path>` with the same reservation, write and
failure rules. Rebase launches no editor or agent, so it has no launch flags to
require. See [Rebase outcome](#rebase-outcome).

`merge` accepts `--result-file <path>` under the same rules and also launches
nothing. See [Merge outcome](#merge-outcome).

`base` accepts `--result-file <path>` under the same rules and launches nothing.
See [Base change outcome](#base-change-outcome).

`publish` accepts `--result-file <path>` under the same rules and also launches
nothing. See [Publish outcome](#publish-outcome).

`pr` accepts `--result-file <path>` under the same rules and launches nothing.
A missing `--title` is reported in the record, not by option parsing. See
[Pull request outcome](#pull-request-outcome).

`backup create` and `backup restore` accept `--result-file <path>` under the same
rules and launch nothing. The hidden `__app-backup delete` requires it. See
[Backup create outcome](#backup-create-outcome),
[Backup restore outcome](#backup-restore-outcome) and
[Backup delete outcome](#backup-delete-outcome).

Result-file mode keeps human stdout/stderr and chooser output unchanged. Hook
stdout/stderr keep their ordinary channels and cannot become machine records.
Do not parse either stream as JSON. Hook stdin stays closed as in the ordinary CLI;
this flag does not enable interactive setup scripts. For interactive branch/Jira
selection, invoke through a visible PTY. Without an available chooser, ambiguous
selectors fail with existing exact-selection guidance. No implicit confirmation,
new force flag, or automatic prompt response is introduced.

The destination resolves relative to invoking cwd. Its parent must already exist.
Use a fresh filename in a caller-owned private temporary directory outside the
repository. Before command work, Timber exclusively reserves a new file with mode
0600 on Linux. Existing files, symlinks and unavailable parents fail without
command work. Timber retains the owned descriptor rather than reopening the path;
ordinary hook processes do not inherit it. The result is written and synced after
the handler finishes, then the descriptor closes. Timber detects pathname replacement
before/after writing, refuses a reserved file whose content was modified, preserves
replacements, and fails with reconciliation guidance.
This is a completion record, not a progress stream or crash-atomic transaction.
Do not read until process exit. Do not use an existing output file for a retry.

Help, argument/option parse failures, conflicting launch/workflow flags, missing
explicit suppression, and reservation failure happen before this transport starts:
there is no new result record. `ls --json --help` still prints ordinary help.
A process kill or transport failure can leave an empty/incomplete result file.
Missing, malformed or incomplete JSON is never success, even if the last human line
looks successful. A valid record alone is insufficient: require the matching process
exit code too. Preserve bounded diagnostic output; hooks can print arbitrary private
content, so do not publish raw streams or result files as public logs.

## Version 1 schema

The following TypeScript notation defines the JSON values, not an importable SDK.
All fields are required except the `worktrees` array, which exists only on `ls`,
the `rebase` object, which exists only on `rebase`, the `merge` object, which
exists only on `merge`, the `publish` object, which
exists only on `publish`, the `pr` object, which exists only on `pr`, the `config` object, which exists only on a
[settings apply](#saving-settings), the `backupRestore` object, which exists only on `backup-restore`, and the
`backupDelete` object, which exists only on `backup-delete`, and the `arenaNew` and
`arenaPick` objects, described under [arenas](#arenas-for-app-consumers-experimental-v1),
and the `assignment` object, which exists only on `new` with `--assign` or `--reassign`.
There are no `undefined` values.

```ts
type RepositoryIdentity = {
  commonGitDir: string;       // canonical absolute common Git directory
  primaryWorktreeRoot: string; // absolute Git-discovered primary root
  currentWorktreeRoot: string; // absolute Git-discovered invoking root
};

type WorktreeRecord = {
  path: string;               // actual absolute Git-registered path, preserved verbatim
  canonicalPath: string | null; // realpath after verified status, otherwise null
  branch: string | null;     // exact local branch name; null for detached HEAD
  head: string | null;       // Git HEAD object ID; null for unborn HEAD
  isPrimary: boolean;
  detached: boolean;         // branch === null
  pathExists: boolean;       // snapshot, not a future existence guarantee
  locked: { reason: string | null } | null;
  prunable: { reason: string | null } | null;
  status:
    | { kind: "known"; modified: string[]; untracked: string[]; ignored: string[] } // ignored is [] in ls --json
    | { kind: "unknown"; reason: string };
  base:                      // saved base this worktree rebases onto and is cleaned up against
    | { kind: "assigned"; ref: string } // canonical refs/remotes/... or refs/heads/...
    | { kind: "commit"; commit: string } // full lowercase commit hash
    | { kind: "unassigned" }
    | { kind: "invalid"; reason: "malformed" | "stale" | "unreadable" };
  issue:                     // tracker issue this worktree was created from or linked to
    | { kind: "linked"; tracker: "github" | "jira" | "linear"; key: string; url: string }
    | { kind: "none" }
    | { kind: "invalid"; reason: "malformed" | "stale" | "unreadable" };
};

type RebaseRecord = {
  result: "rebased" | "up-to-date" | "conflicts" | "refused" | "failed";
  base: string | null;        // canonical base ref, or full commit hash, that was selected
  baseCommit: string | null;  // pinned commit that was rebased onto
  originalTip: string | null; // branch tip before the rebase
  conflicts: string[];        // worktree-relative unmerged paths; empty unless result is "conflicts"
  baseSaved: boolean;         // this run wrote the saved base association
};

type MergeRecord = Omit<RebaseRecord, "result"> & {
  result: "merged" | "up-to-date" | "conflicts" | "refused" | "failed";
};

type BaseChangeRecord = {
  action: "set" | "clear";
  result: "set" | "cleared" | "refused" | "failed";
  previous: WorktreeRecord["base"] | null; // saved base before; null when the run stopped before reading it
  current: WorktreeRecord["base"] | null;  // saved base read back after; equals previous unless changed
};

type PublishRecord = {
  result: "published" | "up-to-date" | "refused" | "failed";
  remote: string | null;       // remote the branch is published to
  upstream: string | null;     // upstream as refs/remotes/<remote>/<branch>
  pushedCommit: string | null; // commit now on the remote; null unless published or up-to-date
  forced: boolean;             // this run replaced commits on the remote; absent before Timber had --force-with-lease
  replacedCommit: string | null; // commit the remote branch was at before; null unless forced
};

type PullRequestRecord = {
  result: "created" | "exists" | "refused" | "failed";
  number: number | null;   // pull request number on GitHub, or id on Bitbucket
  url: string | null;      // https://github.com/<owner>/<repo>/pull/<number>
                           // or https://bitbucket.org/<workspace>/<repo>/pull-requests/<id>
  base: string | null;     // base branch as the host names it, such as "main"
  published: boolean;      // this run pushed commits to the remote
  reviewers: ReviewerRequestRecord[]; // one per --reviewer; empty unless created or exists
};

type ReviewerRequestRecord = {
  name: string;                 // login, or org/team for a team, as given
  kind: "user" | "team";
  result: "requested" | "failed";
  diagnostic: string | null;    // fixed wording when failed; never GitHub's text
};

type BackupRestoreRecord = {
  result: "restored" | "refused" | "partial";
  id: string | null;          // requested ID once well formed; raw input is never echoed
  worktree: string | null;    // recovery worktree path; null unless restored
  branch: string | null;      // recovery/<id>; null unless restored
  commit: string | null;      // commit the recovery branch points at; null unless restored
  remaining: { worktree: string | null; branch: string | null } | null; // partial only
  cleanup: string[];          // manual commands for what remains; empty unless partial
};

type BackupCreateRecord = {
  result: "created" | "refused" | "cancelled";
  id: string | null;          // the published backup ID; null unless created
  pausedRebase: boolean;      // --paused-rebase was given
  worktree: string | null;    // registered path backed up; null unless created
  branch: string | null;      // recorded branch, the paused rebase's with --paused-rebase; null unless created or detached
  commit: string | null;      // commit the backup keeps; null unless created
};

type BackupDeleteRecord = {
  result: "deleted" | "refused" | "partial";
  id: string | null;          // requested ID once well formed; raw input is never echoed
  remaining: {                // partial only, observed after the failure
    directory: string;        // the .deleting-<id> directory
    directoryState: "present" | "removed" | "unknown";
    files: number | null;     // entries left; null unless present and readable
    ref: string;              // refs/timber/backups/<id>
    refState: "present" | "removed" | "unknown";
  } | null;
  cleanup: string[];          // manual commands; empty unless partial
};

type RecordV1 = {
  schemaVersion: 1;
  command: "ls" | "new" | "open" | "done" | "branch-delete" | "rebase" | "merge" | "base" | "publish" | "pr" | "config" | "backup-create" | "backup-restore" | "backup-delete" | "arena-new" | "arena-pick";
  outcome: "succeeded" | "cancelled" | "failed";
  exitCode: number;
  repository: RepositoryIdentity | null;
  worktree: WorktreeRecord | null;
  materialized: boolean;
  diagnostic: string | null;
  worktrees?: WorktreeRecord[]; // always present for ls, including failed ls
  rebase?: RebaseRecord;        // always present for rebase, including refusals
  merge?: MergeRecord;          // always present for merge, including refusals
  baseChange?: BaseChangeRecord; // always present for base, including refusals
  publish?: PublishRecord;      // always present for publish, including refusals
  pr?: PullRequestRecord;       // always present for pr, including refusals
  config?: ConfigApplyRecord;   // always present for a settings apply
  backupCreate?: BackupCreateRecord;   // always present for backup-create, including refusals
  backupRestore?: BackupRestoreRecord; // always present for backup-restore, including refusals
  backupDelete?: BackupDeleteRecord;   // always present for backup-delete, including refusals
  arenaNew?: ArenaNewReport;    // arena-new, once the arena was reserved
  arenaPick?: ArenaPickReport;  // arena-pick, once a winner was chosen
  setupSkipped?: true;          // new/open: --no-setup skipped configured post_create hooks
  assignment?: AssignmentRecord; // new with --assign or --reassign, once the issue and account were read
  branchDelete?: {             // branch-delete, once the branch is gone
    branch: string;
    commit: string;            // the commit it held
    preservation: "integrated" | "published" | "contained" | "none";
    restore: string;           // command that recreates the branch
  };
  reviewCleanup?: ReviewCleanupRecord; // done and branch-delete, once the local branch was deleted
};

type ReviewCleanupRecord = {
  branch: string;
  deletedRefs: { ref: string; commit: string }[]; // local review refs deleted, with the commit each held
  retainedRefs: { ref: string; diagnostic: string }[]; // local review refs that could not be deleted
  remote: {
    name: string;             // the review remote; "" when none could be selected
    ref: string;              // refs/timber/reviews/<branch>
    outcome: "deleted-merged-author" // deleted by default: your merged pull request
      | "deleted-requested"   // deleted by --delete-review
      | "kept" | "absent" | "failed";
    reason: "not-author" | "not-merged" | "different-commit" | "no-pull-request"
      | "offline" | "sign-in-needed" | "not-github" | "lookup-failed"
      | "keep-review" | "setting" | null; // non-null only when kept
    pullRequest: { number: number; url: string; state: "open" | "draft" | "merged" | "closed" } | null;
                              // the pull request the decision was read from, when one was found
    diagnostic: string | null; // terminal-safe text; set when failed, and when kept for a network or lookup reason
  } | null;                   // null when no review is known to exist and --delete-review was not given
  failed: boolean;            // a review ref was left behind; the record outcome is then failed
};

type AssignmentRecord = {
  tracker: "github" | "jira" | "linear";
  key: string;                // the GitHub number or the Jira/Linear key
  result: "not-attempted" | "assigned" | "reassigned" | "already-mine" | "failed";
  me: string;                 // the signed-in account's display name (the login for GitHub)
  previous: string[];         // display names of the assignees before Timber wrote anything
  diagnostic: string | null;  // terminal-safe reason; non-null only when result is failed
};
```

Use `commonGitDir` plus the verified canonical worktree path as identity. Labels and
branches are not identities. Keep `path` for exact CLI selectors. Spaces, newlines
and control characters are JSON-escaped on the wire and decode to literal path
characters. Missing/stale registrations retain the registered absolute path and
have unknown status and null `canonicalPath`; never canonicalize a replacement
symlink into another workspace. `pathExists` can be true even if access/identity
cannot be verified. Status arrays contain worktree-relative Git paths, not rendered
terminal text. Status may become stale immediately. A locked existing worktree can
still open under ordinary Open rules; a missing/unverifiable one fails without
recreation. Listing never implies permission for mutation.

## Handing off from app terminals (experimental v1)

The app sets `TIMBER_APP_HANDOFF` in its own terminal sessions only, never in
the environment of the Timber commands it runs itself with `--result-file`. A
setup session the app opens in a terminal (`timber open --setup` of an existing
worktree) has it, and never hands off, since it creates nothing. When to hand off is in the
[CLI contract](cli-contract.md#timber-app-terminals). Each handoff is one JSON
file in that folder:

```json
{
  "schemaVersion": 1,
  "command": "new",
  "repository": { "primaryWorktreeRoot": "/abs/repo" },
  "worktree": { "path": "/abs/repo-worktrees/feature", "branch": "feature" },
  "agent": true,
  "workflow": "web"
}
```

`command` is `new` or `open`, the handler that created the worktree (a `new`
that opens an existing remote branch reports `open`). `branch` is null only for
a detached worktree. The top-level `workflow` string names the workflow selected
with `--workflow` regardless of where setup runs. Timber omits it when no
workflow was selected, so that record is unchanged. `schemaVersion` stays 1,
since the field is optional; an app ignores fields it does not know.

`agent` says whether Timber would have started an agent. Besides when no agent
is enabled, it is also false with `--no-agent` or when the workflow disables
the agent without an explicit `--agent` override. When `agent` is true, an app
that knows how may start the agent Timber would have started: the workflow's
own agent from its configuration when it has one, else the ordinary `[agent]`
(a workflow without an agent setting, or one that disables it overridden by
`--agent`). The record never carries commands or arguments.

Read only `*.json` regular files, once, and delete them; dot-files are still
being written. Treat every field as untrusted: open a session only in a
worktree the app already lists.

### Leaving setup to the app

An app that runs setup in its own session sets `TIMBER_APP_HANDOFF_SETUP=1`
beside `TIMBER_APP_HANDOFF`. Only the exact value `1` opts in; anything else,
or an older app that does not set it, keeps setup in the invoking terminal, so
setup is never lost. With both set, a handoff that creates a worktree skips the
configured setup scripts as `--no-setup` would, still starts the editor, and
then writes the record with a `setup` field:

```json
{
  "schemaVersion": 1,
  "command": "new",
  "repository": { "primaryWorktreeRoot": "/abs/repo" },
  "worktree": { "path": "/abs/repo-worktrees/feature", "branch": "feature" },
  "agent": true,
  "setup": { "skipped": true, "workflow": null }
}
```

`setup` is present only when configured scripts (repository `post_create` hooks
or the picked workflow's) were skipped for the app. `setup.workflow` is the
`--workflow` name of the invocation, or null. Run them with
`timber open --setup --no-editor --no-agent [--workflow <name>] -- <path>` in
the new worktree's setup session, so the editor and agent do not start twice. Without the field there is nothing to run: no scripts are configured,
the user passed `--no-setup`, or setup already ran in the terminal.
`schemaVersion` stays 1, since the field is optional. Editor-owned terminals,
opening an existing worktree, and runs without an interactive terminal are
unaffected.

## Crew commands (experimental v1)

`timber crew` lets an agent in a Timber app terminal talk to the app: propose a
plan, hand out work, wait for a result, ask a question, ask to add an issue to
the plan. It needs no terminal, so it works from an agent's shell tool.

Which agents can use it, and what the app must do for them, is in
[crew agent tests](crew-agents.md).

| Command | Who | Does |
| --- | --- | --- |
| `timber crew propose <file>` | orchestrator | Sends a plan and prints the person's decision. |
| `timber crew delegate <worker> <file> [--role <name> \| --agent <name> [--model <name>]]` | orchestrator | Gives a task and its brief to a role, or to a named agent and model. With neither, the app chooses. |
| `timber crew wait` | orchestrator | Returns when a worker opens a pull request, is ready or stuck, finishes, fails or asks something. |
| `timber crew send <worker> <file> [--question <id>]` | orchestrator | Sends a follow-up to a running worker, or answers its question. |
| `timber crew status --json` | orchestrator | Prints workers, queue, pull requests, checks and plan limits. |
| `timber crew land <worker>...` | orchestrator | Lands the branches of 1 to 20 workers as one tested stack and prints how it ended. |
| `timber crew ask <file>` | any session | Asks a question and prints the answer. |
| `timber crew add <worker> [file]` | any session | Asks the person to add a task to the plan and prints the decision. |

`<worker>` is an issue selector (`GH-12`, `ENG-42`, `github:12`, `linear:ENG-42`,
`jira:ENG-42`) or, for a worker with no issue, `worker:<name>`, whose name is up
to 64 letters, digits, `.`, `_` and `-`, starting with a letter or digit. Timber
records one form however the issue is typed: keys in capitals and `github:12` as
`GH-12`. `linear:` and `jira:` stay, since they name the tracker; the app treats
`ENG-42` and `linear:ENG-42` as one worker when it knows the tracker. Every
`worker` the app returns must be one `send` accepts. A role, agent or model name
is not blank, has no control characters and is at most 128 characters.
`--question` takes a `questionId` as `wait` printed it.

`<file>` is a regular file of UTF-8 text, not empty and at most 16 KiB. It is
optional for `add` only. The app decides which session is the orchestrator, and
whether it does what a command asks. No crew command can merge, force-push,
remove a worktree or answer a permission prompt.

### The session folder

The app sets `TIMBER_APP_CREW` in its own terminal sessions only, never passing
on one it inherited. It names a folder made for that one session with
`mkdtemp`:

- Except on Windows, under `/tmp`, owned by the user with mode 0700. It must be
  under `/tmp`: Codex's sandbox mounts `$XDG_RUNTIME_DIR` read-only and Antigravity
  hides it, so the app cannot put it beside the handoff folder.
- On Windows, `%LOCALAPPDATA%\timber-app\crew\timber-app-crew-<random>`. The
  app removes inheritance from the `crew` folder and grants full control, passed
  on to everything in it, only to the user, SYSTEM and Administrators. The
  session folder inherits that and must be owned by the user. An elevated
  process gives new folders to Administrators, so an app that runs elevated
  sets the owner itself. It cannot be under `%TEMP%`, where other accounts, such
  as an agent's sandbox users, can have access.

On Windows Timber reads the session folder's owner and access list and refuses
the folder unless the user owns it and every entry that allows access, inherited
or not, names the user, SYSTEM or Administrators. It does not check the
location. File modes such as 0600 below have no effect on Windows: the files
inherit the folder's access list. This check applies to the crew folder only,
not to the handoff folder.

The agents' sandboxes have been tested on Linux only. When the app starts Codex
it also passes `-c shell_environment_policy.set.TIMBER_APP_CREW="<folder>"`, so
a user policy that trims the environment does not hide the app.

The app keeps a file named `app` there, written atomically:

```json
{ "schemaVersion": 1, "session": "0b7c1c52-2f4e-4c8a-9a50-6d9e0a3f6a11", "commands": ["ask"] }
```

`session` is the app's id for the session (letters, digits and `-`, at most 64).
It stays the same for as long as the session lives, across restarts of the app.
`commands` lists the crew commands this app can answer. While it can answer them,
the app sets the file's modification time to now every 2 seconds. A process that
only holds sessions for the app, and cannot show a question, must not.

Before writing anything Timber checks the app, in this order, and only then the
command's arguments and file (exit 1):

| Found | Meaning | Exit |
| --- | --- | --- |
| No `TIMBER_APP_CREW`, `TIMBER_APP_HANDOFF` or `TIMBER_APP_STATUS` | Outside the Timber app, or an agent that does not pass these variables on | 4 |
| No `TIMBER_APP_CREW`, but one of the other two | The app is too old | 4 |
| The folder or its `app` file is missing | The app is not running | 4 |
| `schemaVersion` above 1 | The app is newer: update Timber | 4 |
| `schemaVersion` below 1, or `commands` without this command | The app is too old for this command | 4 |
| A folder that is a link, not private, or not the user's, or an `app` file that cannot be read | Broken or unsafe | 1 |

### Records

Each command leaves one request file, `<command>-<hash>.request.json`, mode
0600, written to a dot-file and linked into place:

```json
{
  "schemaVersion": 1,
  "id": "9f1c2a44d8e0b3a17c5f0e6b2d4a8c10",
  "command": "ask",
  "session": "0b7c1c52-2f4e-4c8a-9a50-6d9e0a3f6a11",
  "text": "Which port should the server use?\n"
}
```

`id` is 32 random hex digits, new for each request. `session` is copied from the
`app` file. `text` is the file's content; its path is not recorded. `<hash>` is
the first 32 hex digits of the SHA-256 of a JSON array of the command and all its
arguments, with the file's content in place of its path and `null` for an option
not given:

| Command | Hashed array | Record fields besides the five above |
| --- | --- | --- |
| `ask` | `["ask", text]` | none |
| `propose` | `["propose", text]` | none |
| `delegate` | `["delegate", worker, role, agent, model, text]` | `worker`, and `role`, `agent`, `model` when given |
| `wait` | `["wait"]` | `reads`; no `text` |
| `send` | `["send", worker, question, text]` | `worker`, and `questionId` when given |
| `status` | `["status"]` | `reads`; no `text` |
| `land` | `["land", ...workers]` | `workers`; no `text` |
| `add` | `["add", worker, text]` | `worker`; `text` only when a file was given |

The `workers` of `land` are names in their recorded form, without duplicates,
sorted by code unit (not by locale). `"land"` stays first in the array. The same
set of workers therefore finds the same request, however it is typed. The limit
of 20 counts different workers.

The same command run again therefore finds its own request and keeps waiting on
it, instead of asking, delegating or sending twice. Changed text or arguments
make a new request; the old one stays until the session ends. Timber replaces a
request whose `session` is not the one in the `app` file.

The app answers with `<id>.reply.json`, at most 128 KiB, written atomically:

```json
{ "schemaVersion": 1, "id": "9f1c2a44d8e0b3a17c5f0e6b2d4a8c10", "outcome": "answered", "from": "person", "text": "8080." }
```

or `{ "schemaVersion": 1, "id": "...", "outcome": "refused", "reason": "..." }`,
whose reason Timber prints. `from` is `person` or `orchestrator`. An `answered`
reply to another command carries these fields in place of `from` and `text`,
and Timber prints them:

| Command | Reply fields | Standard output |
| --- | --- | --- |
| `ask` | `from`, `text` | the text; who answered goes to stderr |
| `propose` | `decision` (`approved`, `changed`, `rejected`), `text` (the edited plan or a note, possibly empty) | one JSON object with both |
| `add` | `decision` (`approved`, `changed`, `rejected`), `text` (see [Adding to the plan](#adding-to-the-plan)) | one JSON object with both |
| `delegate`, `send` | none | one line saying the app accepted it |
| `wait` | `event` | the event as one JSON object |
| `status` | `status` | the status as one JSON object |
| `land` | `result`, `branch`, `landed`, `setAside`, `text` (see [Landing](#landing)) | one JSON object with them |

Timber reads the reply, prints it, and only then removes the request, then the
reply, then any [note](#waiting-notes). A reply that cannot be read, including
one without its command's fields, is removed with its request and the command
fails, so the next run asks anew.
The error says what may already have happened: the app may have accepted a
`delegate` or `send`, and a `wait` event counts as delivered, so check `status`.
For `add`, the person may already have decided. For `land`, the landing may have
run: check the app before running it again.
When two runs of one command wait at once, one prints the reply and the other may
fail saying another run received it, so run one `wait` at a time.

`status` shares this: after exit 3 or an interrupted run, the next `status` may
print the older snapshot. Run it once more for a current one.

The app:

- reads only regular `*.request.json` files of at most 128 KiB, and treats every
  field as untrusted;
- answers `refused` to any record with a readable `id` that it will not take,
  such as one whose `session` is not the one it made that folder for, or a
  command it does not know. It never leaves such a record unanswered, since the
  command would wait on it for ever;
- never changes or removes a request: a request gone means its reply was
  received, unless it named another session, which Timber replaces;
- writes at most one reply for an `id` and never overwrites one, so the first
  answer wins;
- stores the reply even when no command is waiting for it;
- may leave a [note](#waiting-notes) on a `send` or `delegate` it holds.

Any process of the same user can write in the folder, so a record is a request
from a session, never proof or authority. Timber puts nothing from its
environment in a record except the session id. Do not put secrets in a question,
brief or message.

### Waiting notes

While the app holds a `send` or `delegate` for the person, it may say why in
`<id>.note.json`, at most 4 KiB, written atomically:

```json
{ "schemaVersion": 1, "id": "9f1c2a44d8e0b3a17c5f0e6b2d4a8c10", "reason": "it waits for the person to press Send now on the worker's card. This worker is not in the approved plan." }
```

`id` is the request's. `reason` continues the words `Not accepted yet: `, so it
starts in lower case, and says what the person must press and then why. It is
one line: Timber prints control characters, line breaks included, escaped, and
adds a final period when the reason ends without `.`, `!` or `?`.

A run of `send` or `delegate` that gets no reply in time then prints this on
standard error and exits 3:

```
Not accepted yet: it waits for the person to press Send now on the worker's card. This worker is not in the approved plan. Run the same command again to keep waiting.
```

A note is not a reply: the request stays open and the exit status stays 3.
Without one Timber prints `Not accepted yet.` as before. It ignores a note that
it cannot read, that is a link, not a regular file, too large, not UTF-8 or not
this JSON, whose `id` is another request's, or whose `reason` is blank. No other
command reads notes.

The app replaces or removes a note when the reason changes, writes none after
its reply, and removes one whose request is gone. Timber removes the note with
the reply. An older Timber never reads or removes notes, so one can stay until
the app removes it or the session ends.

### Questions

The app shows every `ask` to the person at once. With an orchestrator running,
its `wait` also returns the question:

```json
{ "type": "question", "worker": "GH-12", "questionId": "9f1c2a44d8e0b3a17c5f0e6b2d4a8c10", "text": "Which port?" }
```

`questionId` is the request's `id`. The orchestrator answers with
`timber crew send GH-12 <file> --question <id>`. The first answer wins: a later
`send` for that question is refused, saying it was already answered. With no
orchestrator running, and for an `ask` from the orchestrator's own session, the
question goes to the person only.

The other events are about a worker: `{ "type": "opened" | "ready" | "stuck" |
"finished" | "failed", "worker": "...", "text": "..." }`.

| `type` | Meaning |
| --- | --- |
| `opened` | Its pull request is open. |
| `ready` | Every check passed, and the app's review passed or is off. A pull request with no checks counts as passed. Told once for a commit. |
| `stuck` | Nothing moves it on by itself. `text` says why, and `reason` is `checks`, `review` or `pending`. `ready` can still follow. |
| `finished` | Its agent ended without a pull request. |
| `failed` | It did not start. |

A `wait` or `status` record carries `"reads": "pull-states"`, which says that
this Timber reads `opened`, `ready` and `stuck` events, and the worker states of
the same names with `merged` and `closed`. To a record without it the app sends
`finished` for an opened pull request, no `ready` or `stuck`, and only the older
worker states.

`wait` returns one event, printed as the app sent it. The app
queues events while nobody waits, and counts one delivered only when the request
of the `wait` that got it is gone, so running `wait` again never loses one. An
older Timber cannot read, and so discards, an event type it does not know: the
app sends a new type only to a Timber known to support it.

`propose` prints `{ "decision": "approved", "text": "" }`. `delegate` and `send`
print `The Timber app accepted it.`

`delegate` and `send` run at once inside an approved plan and wait for the
person's approval outside one. The app refuses a `delegate` for a worker that is
already running.

`timber crew status --json` prints the app's status as one JSON object on one
line, here spread out:

```json
{
  "schemaVersion": 1,
  "workers": [{ "worker": "GH-12", "state": "running", "role": "web", "agent": "codex", "model": null, "questionId": null }],
  "queue": [{ "worker": "worker:docs" }],
  "pullRequests": [{ "worker": "GH-12", "number": 34, "url": "https://github.com/o/r/pull/34", "state": "open" }],
  "checks": [{ "worker": "GH-12", "state": "pending" }],
  "limits": [{ "agent": "codex", "usedPercent": 41.5, "resetsAt": "2026-12-27T00:00:00Z" }]
}
```

`--json` is required. All five lists are always present, empty when there is
nothing. A reader checks `schemaVersion` and ignores fields it does not know;
Timber passes such fields through.

| List | Entry fields |
| --- | --- |
| `workers` | `worker`, `state` (`queued`, `running`, `waiting`, `opened`, `ready`, `stuck`, `merged`, `closed`, `finished`, `failed`), `role`, `agent`, `model`, `questionId` (the last four may be null) |
| `queue` | `worker` |
| `pullRequests` | `worker`, `number`, `url`, `state` (`open`, `draft`, `merged`, `closed`) |
| `checks` | `worker`, `state` (`pending`, `passed`, `failed`) |
| `limits` | `agent`, `usedPercent`, `resetsAt` (ISO 8601, or null) |

### Adding to the plan

`timber crew add <worker> [file]` lets any session ask to put a task into the
orchestrator's plan. Nothing joins the plan or starts before a person approves
it in the app.

The file is the task's proposed brief, which the person can edit. Without one
the record has no `text`, which the app must accept: it is not an empty brief.
The person writes the brief then, or, for a worker that is already running,
none is needed, since nothing is typed into its session.

| Outcome | Meaning | `text` | Exit |
| --- | --- | --- | --- |
| `answered`, `decision` `approved` | Added as asked | a note, possibly empty | 0 |
| `answered`, `decision` `changed` | Added after the person edited it | what changed, in words | 0 |
| `answered`, `decision` `rejected` | The person said no | their reason, possibly empty | 0 |
| `refused` | The app cannot take the request | the `reason` | 5 |

The app refuses, for example, with orchestration off, with no orchestrator
running, or for a worker already in the plan or queued, and says which and what
to do. A person's "no" is `rejected`, never `refused`. An app that does not
list `add` in `commands` is sent nothing.

The plan file `propose` takes is the app's format. The example in Timber's agent
guide (`timber skills get timber`) is one the app must keep accepting.

### Landing

`timber crew land <worker>...` asks the app to land the workers' branches as one
tested stack. The request has no file, check command or order: those belong to
the person and the app. The reply comes when the landing passed its check,
failed or was stopped. Until then a run exits 3.

```json
{
  "schemaVersion": 1,
  "id": "9f1c2a44d8e0b3a17c5f0e6b2d4a8c10",
  "outcome": "answered",
  "result": "ready",
  "branch": "landing/2026-12-29",
  "landed": ["GH-12", "GH-14"],
  "setAside": [
    { "worker": "GH-15", "reason": "breaks-together", "with": ["GH-12"], "text": "The check passes with this branch alone, and fails once it lands with GH-12" }
  ],
  "text": "The stack passed its check. It waits for the person's approval."
}
```

Timber prints the reply as one JSON object on one line, without `schemaVersion`,
`id` and `outcome`, and passes through fields it does not know.

| Field | Value |
| --- | --- |
| `result` | `ready`, `failed` or `stopped` |
| `branch` | the landing's branch, or null |
| `landed` | the workers in the stack |
| `setAside` | the workers left out: `worker`, `reason`, `with` (the workers it breaks with; may be left out) and `text` |
| `text` | how it ended, in words |

All five are present for every `result`; a list may be empty. Each `setAside`
entry has `worker`, `reason` and `text`. `reason` is text, not a fixed list, so a
new one never makes a reply unreadable.

`ready` means tested, not approved, pushed or merged: the person still approves
the stack in the app. Exit 0 means the reply was printed, whatever its `result`.
An app that does not list `land` in `commands` is sent nothing.

### Exit status and time limits

| Exit | Meaning |
| --- | --- |
| 0 | Done. The reply is on standard output. |
| 1 | Failed: a bad argument or file, a folder the agent's sandbox blocks or that cannot be used, an unreadable reply, or another run of the command received the answer. |
| 3 | Nothing yet. Run the same command again. A [note](#waiting-notes) may say why a `send` or `delegate` waits. |
| 4 | No app to talk to: outside the app, too old, newer, or not running. |
| 5 | The app refused. The reason is on stderr. |

An interrupted command ends by its signal (130 for Ctrl+C) and leaves its
request, as exit 3 does.

One run waits 100 seconds for a reply, then exits 3. That is under the 120
seconds after which Claude Code and OpenCode move a command to the background;
Codex, Antigravity and Grok Build background it sooner and keep it running.

While it waits:

- The app quits: it removes `app`, and the command exits 4 at once. If the app
  crashes, `app` stops being touched and the command exits 4 after 15 seconds of
  polling. Time the machine sleeps does not count.
- The app quits and keeps the session: it keeps the folder and its requests. The
  next run of the app takes up the same folder, writes `app` again and reads the
  requests there, so running the command again resumes it.
- The session ends, also because the app quits without keeping it: the app
  removes the folder, and its questions with it.

## Review mode for agent sessions

The app may set `TIMBER_AGENT_REVIEWS` (`on` or `off`) and
`TIMBER_REVIEW_PUBLISH` (`auto` or `ask`) in the agent sessions it starts, from
its own settings. `timber skills get review` reads them and tells the agent
whether to write every review as a Timber review and whether to publish without
asking. Only those exact values count; anything else counts as unset, which
keeps the guide's default of asking. No other command reads them. Values and
wording are in the [CLI contract](cli-contract.md#review-mode-311).

## Saved base

An app can show which base each worktree rebases onto and is cleaned up against
from `base` on every `WorktreeRecord`. Read it from this field; do not parse the
human table.

- `assigned`: `base.ref` is the saved canonical ref exactly as stored, either
  `refs/remotes/<remote>/<branch>` or `refs/heads/<branch>`, not the shortened
  form the human table prints. Timber reads it offline and does not check that
  the ref still exists, so the app should treat it as a saved choice, not as
  proof of a current ref.
- `commit`: `base.commit` is a full lowercase commit hash (40 hex characters, or
  64 in a SHA-256 repository). The base is pinned to that commit and never moves.
  Like `assigned`, it is read offline and its existence is not checked. This
  kind was added within schema version 1; a reader that does not know it should
  show the base as unknown, not as unassigned.
- `unassigned`: nothing is saved, as for the primary worktree, worktrees added
  with plain Git, worktrees that existed before a Timber release that saved a
  base on `open`, and worktrees `open` created when no default base could be
  resolved (it prints a warning). Timber does not infer a
  parent, and the app should not guess one.
- `invalid`: saved metadata exists but cannot be used. `malformed` means the
  record or its storage is not in the expected form, `stale` means it does not
  match this worktree's identity (or that identity could not be verified), and
  `unreadable` means it could not be read. The row stays listed and the matching
  warning still goes to stderr. Show the value as unknown, not as unassigned.

Reading this field never fetches, writes files, or changes refs. To add, replace
or remove a saved base without rebasing, use
[`timber base`](#base-change-outcome). Ahead or
behind counts against the base and upstream sync state are not part of this
interface; read them from Git.

New, Open and Done records carry the same field on `worktree`. New reports the
base it saved, read before setup hooks run; if saving failed, it reports what was
readable when the worktree was captured. Open never changes a base and reports
the one already saved. Done reports the base of the captured worktree before
deletion.

## Issue link

`issue` on every `WorktreeRecord` names the tracker issue the worktree belongs to.
It was added within schema version 1; a reader that does not know the field can
ignore it.

- `linked`: `tracker` is `github`, `jira` or `linear`. `key` is the GitHub issue
  number as a decimal string, such as `"153"`, or the Jira or Linear key, such as
  `"ENG-12"`. `url` is the `https` issue URL the tracker lookup returned when the
  link was saved. `tracker:key` is a valid `timber open --issue` selector.
- `none`: nothing is saved, as for the primary worktree, worktrees made from a
  branch name or sentence, and worktrees added with plain Git.
- `invalid`: saved metadata exists but cannot be used, with the same reasons as
  `base`. The row stays listed and a warning goes to stderr. Show the link as
  unknown, not as none.

Timber reads this field offline. It never contacts a tracker, so the issue's
current title and state are not part of this field. `new` saves the link when it
creates a worktree from an issue, `arena new` saves it on each attempt of an arena
made from an issue, `arena pick --take-name` writes it again at the winner's new
folder, `open --issue` attaches or replaces it, and `done` removes it with the
worktree. New and Open records report the link read
after the command saved it; Done reports the link of the captured worktree before
deletion.

## Outcomes, exit status and recovery

| Outcome | Process exit | Meaning |
| --- | --- | --- |
| `succeeded` | 0 | Required command work completed. For New/Open, use the actual `worktree.path`. |
| `cancelled` | 0 | Existing interactive chooser cancelled before materialization, without command mutation. |
| `failed` | 1 | Command failed. `diagnostic` contains terminal-safe failure text, not a stable error code. |

Rebase and merge are the exceptions to the `failed` row: a failed one exits with Git's own
status or a signal status (for example 130 or 143), not always 1. `exitCode`
always equals the real process exit code.

`ls` always has `worktree: null`, `materialized: false`, and `worktrees` (empty on
failure before inventory completes). `repository` stays null until discovery and
canonical common-directory identification succeed. New/Open have no `worktrees`.

New/Open capture a worktree when the creation service returns, or when Open selects
an existing worktree, before later metadata/setup. `materialized: true` means this
invocation's creation service returned a verified worktree. `false` means creation
was not confirmed by that service; it does not prove nothing was created. Git can
succeed before verification fails. A null target never licenses automatic retry.
The record contains observed state, not a guess from user input or a hook output line.

An existing Open returns `materialized: false`. Failed base metadata or
setup after verified creation returns `failed`, exit 1, `materialized: true` and the
actual target. Existing-worktree setup failure returns the existing target with
`materialized: false`. Completed files, refs and hook side effects remain. Timber
never rolls them back. The worktree snapshot precedes hooks, so a hook/external
writer may change or remove it later; the record is not proof of present existence.
Successful/cancelled records have null `diagnostic`; warnings remain on stderr.

With `--no-setup`, New/Open run no hook. When ordinary or selected workflow hooks
were configured, the record has `setupSkipped: true`, and the caller runs them with
`timber open --setup -- <path>`, repeating `--workflow <name>` when one was given.
Without configured hooks the field is absent.

With `--assign` or `--reassign`, New adds `assignment` once it has read the
issue's assignees and the signed-in account, before anything is created; see
[Assign the issue](cli-contract.md#assign-the-issue-on-new-215). A refusal
because someone else is assigned returns `failed` with `assignment.result:
"not-attempted"` and `previous` naming them; nothing was created, so the app can
ask and rerun with `--reassign`. `not-attempted` also remains when a later step
failed or was cancelled before the write, and when New opened an existing remote
branch instead of creating one (an issue already assigned to the account then
reports `already-mine`). A failed write is not a failed command: the outcome stays
`succeeded`, exit 0, `diagnostic` stays null, and the reason is in
`assignment.diagnostic` (and as a warning on stderr). Without either option, or
when New refused before reading the account, the field is absent. It is an
additive v1 field: `schemaVersion` stays 1.

Publication/close failures return nonzero even if Git/setup completed, and may leave
no usable result. Signal termination follows existing process behavior and need not
produce a record; there is no new cancellation signal protocol or process management.
Chooser cancellation is the only `cancelled` outcome. Never equate an interrupted
process with mutation-free cancellation. Every failed/interrupted/uncertain operation
requires fresh inventory and identity reconciliation before activation or a deliberate
retry. Do not automatically rerun setup or creation. Deliberate recovery uses ordinary
`open` on the exact retained path, adding `--setup` only when the user chooses to
rerun all required steps. The IDE remains responsible for serializing its mutations
and retaining user state; this interface adds no daemon or global registry.

## Rebase outcome

`timber rebase <branch-or-worktree> [--base <ref>] --result-file <path>` lets an
app learn how a rebase ended without reading human output. Target selection, base
selection, fetching, safety checks, human stdout/stderr and exit codes are the
same as without the flag; see the [CLI contract](cli-contract.md). Git hook
output keeps its ordinary handling and never enters the record.

The record has `command: "rebase"`, `materialized: false`, no `worktrees`, and a
`rebase` object whose `result` is the value to branch on:

| `result` | `outcome` | Exit | Meaning |
| --- | --- | --- | --- |
| `rebased` | `succeeded` | 0 | Git replayed the branch onto `baseCommit`. Commit IDs changed. |
| `up-to-date` | `succeeded` | 0 | The branch already contained `baseCommit`. Nothing was rewritten. |
| `conflicts` | `failed` | nonzero | Git paused with unmerged paths, listed in `conflicts`. The paused state is left for the user. |
| `refused` | `failed` | 1 | Timber declined before starting Git's rebase. The branch, files and saved base are unchanged. |
| `failed` | `failed` | nonzero | An operation broke: remote discovery or fetch, Git itself, a Git hook, an interruption, or saving the base. |

- `refused` covers selection and safety stops: no matching, an ambiguous, or an
  unregistered target; a detached, missing, locked or unverifiable worktree;
  modified or untracked files; an operation already in progress; an unusable
  base; and ignored files the rebase could overwrite. `diagnostic` says which.
- `failed` before Git's rebase starts (discovery or fetch) leaves the branch and
  files as they were; fetch metadata may have changed. A hook rejection or an
  interruption normally leaves the branch at `originalTip`, but the app should
  confirm that with Git instead of assuming it.
- `failed` with a non-null `baseCommit` and `baseSaved: false` can also mean the
  rebase itself finished and only saving the base failed. `diagnostic` says so,
  and the branch was rewritten. Timber never resets or aborts in response.

`base`, `baseCommit` and `originalTip` hold what this run verified before it
stopped, so each is null when the run ended first: a refusal over modified files
has all three null, and a fetch failure has `base` but a null `baseCommit`.
`base` is the canonical ref (`refs/remotes/<remote>/<branch>` or
`refs/heads/<branch>`), not the shortened form in human output.

`conflicts` lists every unmerged path as a worktree-relative Git path, including
binary and add/delete conflicts, with unusual characters JSON-escaped. To finish,
the user resolves and stages them and runs `git rebase --continue` in the
worktree, which can stop again at a later commit, or runs `git rebase --abort`.
Timber has no continue or abort flags, resolves nothing itself, and refuses a new
rebase while one is paused. Later pauses are Git's to report, not this record's.

`baseSaved` is true only when this run wrote the saved base association: after
`rebased`, `up-to-date`, and a verified pause with conflicts. It is false for
every refusal and failure, and for a pause or completion whose save failed. A
later `git rebase --abort` does not restore the previous saved base.

`worktree` is the selected worktree as it was before the rebase, so its `head`
is the old tip and its file status predates Git's work; its `base` is read again
after the rebase and reflects the saved association at exit. `worktree` is null
when no single target was selected. An ambiguous target fails with the existing
exact-selection guidance, even in a terminal: result-file mode never opens a
chooser, so `cancelled` does not occur. Select by exact branch or absolute path.

After any outcome, refresh `ls --json` and read Git state before acting on the
worktree. Never retry automatically after `conflicts` or `failed`. Progress
streaming and automatic conflict resolution are not part of this interface.

## Merge outcome

`timber merge <branch-or-worktree> [--base <ref>] --result-file <path>` works as
[rebase](#rebase-outcome) does, with `command: "merge"` and a `merge` object in
place of `rebase`. The object's fields, when each is null, `baseSaved`,
`worktree`, the chooser rule and the refusal cases are the same; `originalTip` is
the branch tip before the merge and `baseCommit` the commit merged in. See
[merge](cli-contract.md#merge-a-base-into-a-worktree-381).

| `result` | `outcome` | Exit | Meaning |
| --- | --- | --- | --- |
| `merged` | `succeeded` | 0 | The branch fast-forwarded to `baseCommit`, or gained one merge commit. Existing commit IDs are unchanged. |
| `up-to-date` | `succeeded` | 0 | The branch already contained `baseCommit`. Nothing changed. |
| `conflicts` | `failed` | nonzero | Git paused with unmerged paths, listed in `conflicts`. The paused merge is left for the user. |
| `refused` | `failed` | 1 | Timber declined before starting Git's merge. The branch, files and saved base are unchanged. |
| `failed` | `failed` | nonzero | An operation broke: remote discovery or fetch, Git itself, a Git hook, an interruption, or saving the base. |

A branch with no history in common with the base is also `refused`. A rejecting
merge hook is `failed` and normally leaves the branch at `originalTip` with the
merge still in progress; check Git state, then `git merge --continue` or
`--abort`. After `conflicts`, the user resolves and stages the files and runs
`git merge --continue`, or runs `git merge --abort`. A later abort does not
restore the previous saved base. After any outcome, refresh `ls --json` and read
Git state before acting on the worktree.

## Base change outcome

`timber base <branch-or-worktree> (--set <ref> | --clear) --result-file <path>`
changes only the saved base. Selection, base checks, human output and exit codes
are the same as without the flag; see the [CLI contract](cli-contract.md#set-or-clear-a-saved-base-186).
It never touches the branch, the index or files, and never fetches.

The record has `command: "base"`, `materialized: false`, no `worktrees`, and a
`baseChange` object. `worktree.base` holds the saved base after the command, the
same value `ls --json` reports from then on.

| `result` | `outcome` | Exit | Meaning |
| --- | --- | --- | --- |
| `set` | `succeeded` | 0 | `--set` saved the base in `current`. |
| `cleared` | `succeeded` | 0 | `--clear` removed the saved base, or none was saved. |
| `refused` | `failed` | 1 | Timber declined: no single matching worktree, an unknown or invalid base, the worktree's own branch, or malformed or unreadable saved metadata. Nothing changed. |
| `failed` | `failed` | 1 | The remote could not be checked, or the metadata could not be written or removed. |

`previous` and `current` use the `WorktreeRecord.base` shape. Both are null when
the run stopped before the worktree was selected. On `refused` and `failed`,
`current` is read back from disk, so it shows what is saved now.


`timber publish <branch-or-worktree> [--force-with-lease=<commit>] --result-file <path>` pushes a worktree's
branch, so an app never pushes on its own. Target selection, the push, human
stdout/stderr and exit codes are the same as without the flag; see the
[CLI contract](cli-contract.md#publish-a-worktrees-branch-154). Git's own output
and remote messages stay on stderr and never enter the record.

The record has `command: "publish"`, `materialized: false`, no `worktrees`, and a
`publish` object whose `result` is the value to branch on:

| `result` | `outcome` | Exit | Meaning |
| --- | --- | --- | --- |
| `published` | `succeeded` | 0 | The remote branch was created or fast-forwarded to `pushedCommit`, or replaced by it when `forced` is true. |
| `up-to-date` | `succeeded` | 0 | The remote branch already was at `pushedCommit`. No commit was pushed. |
| `refused` | `failed` | 1 | Timber declined, or the remote branch has moved on. Nothing was pushed and no local ref changed. |
| `failed` | `failed` | 1 | An operation broke: a missing sign-in, the network, the remote, a Git hook, or Git itself. |

- The branch is pushed under its own name. A branch with an upstream is pushed
  to that upstream's remote. A branch without one is pushed to the configured
  `remote`, or to the only remote, and that becomes its upstream. `up-to-date`
  can therefore still set a missing upstream; it never transfers a commit.
- `refused` covers selection and safety stops: no matching, an ambiguous, or an
  unregistered target; a detached HEAD, an unborn branch, or a missing or
  unverifiable worktree; no usable remote; an upstream that is a local branch or
  has a different name; and a remote branch that has moved on. `diagnostic`
  says which.
- A remote branch has moved on when it holds commits the local branch does not
  contain. That includes a branch that was rebased or amended after it was
  published. Timber never force-pushes without `--force-with-lease`, so the
  user has to integrate the commits or choose to replace them. Pushing tags and creating pull requests are not part of
  this command.
- `--force-with-lease=<commit>` [replaces a rewritten branch](cli-contract.md#replace-a-rewritten-branch-367)
  only if the remote branch is still at `<commit>`, a full commit ID. Pass the
  commit whose replacement the user confirmed, never one read again afterwards.
  `forced` is then true and `replacedCommit` is that commit. Both stay false and
  null when nothing was replaced: `up-to-date`, a push that only fast-forwarded,
  and every stop. `refused` also covers a remote branch at another commit, even
  one already fetched, or deleted; a branch with no upstream; the remote's
  default branch, or one that cannot be determined; a remote with several push
  URLs; and a commit that is not a full ID. A Timber without the option exits 1
  with an unknown option error and writes no result file.
- Timber never waits for a password, passphrase or credential prompt, with or
  without a terminal. A remote that needs a sign-in ends as `failed`, and
  `diagnostic` says a sign-in is needed. The user signs in outside Timber (a
  Git credential helper, an SSH agent, or the GitHub CLI) and the app retries
  deliberately.
- `remote` and `upstream` hold what this run selected before it stopped, so
  both are null when the run ended first, as for a detached HEAD. `upstream` is
  the remote-tracking ref name, not the shortened form in human output.
  `pushedCommit` is null for `refused` and `failed`; after `failed`, read the
  remote with Git instead of assuming nothing arrived.

`worktree` is the selected worktree as it was before the push. It is null when
no single target was selected. An ambiguous target fails with the existing
exact-selection guidance, even in a terminal: result-file mode never opens a
chooser, so `cancelled` does not occur. Select by exact branch or absolute path.
Modified and untracked files do not block a publish and are not pushed. Git's
pre-push hook keeps its ordinary behavior, with closed stdin.

## Pull request outcome

`timber pr <branch-or-worktree> --title <text> [--body <text>] [--base <ref>]
[--draft] [--reviewer <login|org/team|account-id>]... --result-file <path>` publishes a worktree's branch and opens a GitHub
or Bitbucket Cloud pull request for it, so an app never calls GitHub or
Bitbucket or pushes on its own. Each result means the same on both hosts. Target
selection, publishing, human stdout/stderr and exit codes are the same as without
the flag; see the [CLI contract](cli-contract.md#open-a-pull-request-157).

The record has `command: "pr"`, `materialized: false`, no `worktrees`, no
`publish` object, and a `pr` object whose `result` is the value to branch on:

| `result` | `outcome` | Exit | Meaning |
| --- | --- | --- | --- |
| `created` | `succeeded` | 0 | This run created pull request `number`. |
| `exists` | `succeeded` | 0 | A pull request from the branch into the same base was already open. Nothing was created. |
| `refused` | `failed` | 1 | Timber declined, or publish refused because the remote branch moved on. Nothing was pushed and no local ref changed. |
| `failed` | `failed` | 1 | An operation broke: a missing GitHub or Bitbucket login, a failed publish, the host rejecting the creation, the network, or a timeout. |

- The branch is published first with the rules of
  [Publish outcome](#publish-outcome), including when a pull request is already
  open. `published` is true only when this run pushed commits; it is false for
  an up-to-date branch and for every stop before the push.
- `refused` covers selection and safety stops (as for publish), a missing or
  invalid title, an unassigned, invalid or local-branch saved base, an unusable
  `--base`, a base equal to the branch, a remote that is not on github.com or
  bitbucket.org, base and publish remotes on different hosts, and a remote
  branch that has moved on. Timber's own refusals happen before the
  login is read; a remote that moved on is refused by the push, which pushes
  nothing.
- A missing login is `failed` and stops before the push. On GitHub the user
  signs in with `gh auth login` or sets `GH_TOKEN`; on Bitbucket the user saves
  a login with `timber setup` or sets `BITBUCKET_EMAIL` and `BITBUCKET_API_TOKEN`
  ([Bitbucket Cloud](cli-contract.md#bitbucket-cloud-175)). An app can save
  and check that login through
  [settings for app consumers](#settings-for-app-consumers-experimental-v1).
  The app retries deliberately.
- `failed` after the push leaves the branch published: `published` says whether
  this run moved it. A rejected creation (for example no commits between the
  base and the branch, a base branch missing on the host, or drafts unsupported)
  has a fixed `diagnostic` and never the host's own text. A creation timeout may
  have created the pull request; running `pr` again reports it as `exists`.
- `reviewers` lists each `--reviewer` once, in the order given, after the
  pull request is created or found, including on `exists`
  ([Reviewers](cli-contract.md#reviewers-174)). A `failed` entry never turns
  `created` or `exists` into a failed outcome; request that reviewer again or
  on the host. An unusable value, more than 15 reviewers, or a team outside the
  base repository's owner is `refused` before the login or the push. On a
  Bitbucket base each value is an Atlassian account ID, `kind` is `user` and `name`
  is that ID; take it from
  [`__app-reviewers`](#reviewers-for-app-consumers-experimental-v1). The list is
  empty when no pull request was created or found.
- `number` and `url` are null unless `result` is `created` or `exists`. `url`
  is built from the validated repository and number. `base` holds the base
  branch this run resolved; it is null when the run ended before a base was
  resolved.

The body mentions the worktree's [issue link](#issue-link), or, when none is
saved, a ticket key at the start of the branch name: `Refs #123` (or
`Refs owner/repo#123` for an issue in another repository) and `Refs ENG-42` for
Jira and Linear, unless the body already mentions it. On Bitbucket a GitHub
issue is mentioned by its `https://github.com/.../issues/<n>` link instead. An
`invalid` link adds no mention. Timber never adds a closing keyword.

`worktree` is the selected worktree as it was before the push. It is null when
no single target was selected. Result-file mode never opens a chooser, so
`cancelled` does not occur. Select by exact branch or absolute path.

## Backup create outcome

`timber backup create <branch-or-worktree> --result-file <path>` creates a
backup with the rules of the [CLI contract](cli-contract.md#worktree-recovery-backups-119).
Human stdout/stderr and exit codes are unchanged. The record has
`command: "backup-create"`, `worktree: null`, `materialized: false`, no
`worktrees`, and a `backupCreate` object whose `result` is the value to branch on:

| `result` | `outcome` | Exit | Meaning |
| --- | --- | --- | --- |
| `created` | `succeeded` | 0 | Backup `id` of `worktree` on `branch` at `commit` is published and listed. |
| `created` | `failed` | 1 | As above, but expiry cleanup before it did not delete every expired backup (stderr says which). The new backup is usable. |
| `refused` | `failed` | 1 | Nothing was created. `diagnostic` says why. |
| `cancelled` | `cancelled` | 0 | The person declined the storage warning in a terminal. Nothing was created. |

- With `--paused-rebase`, the worktree must hold a paused merge-backend rebase
  (as `timber rebase` starts one), and Timber makes the backup
  `timber rebase --resolve` makes before its assistant starts: the paused
  branch is recorded, and retention starts only once that rebase is seen to
  finish or be aborted. It refuses, creating nothing, without a paused rebase,
  for a rebase paused by Git's apply backend, and for a rebase started from a
  detached HEAD. Without the flag, a paused rebase is refused as before.
- The `--paused-rebase` backup is a
  [Git snapshot](cli-contract.md#paused-rebase-snapshot-342) of tracked and
  untracked files. Ignored files are not included; say so if the app describes
  what was backed up.
- An app backing up before it hands conflicts to an agent should show the
  command first and send nothing unless `result` is `created`.
- Without a terminal, a storage warning refuses (`refused`); the human stderr
  shows the warning. Select by exact branch or absolute path: result-file mode
  never opens a chooser.
- The backup appears in [`timber backup list --json`](#backups-for-app-consumers-experimental-v1);
  the top-level `worktree` stays null.

## Backup restore outcome

`timber backup restore <id> <destination> --result-file <path>` restores a
backup with the rules of the [CLI contract](cli-contract.md#worktree-recovery-backups-119).
Human stdout/stderr and exit codes are unchanged. The record has
`command: "backup-restore"`, `worktree: null`, `materialized: false`, no
`worktrees`, and a `backupRestore` object whose `result` is the value to branch on:

| `result` | `outcome` | Exit | Meaning |
| --- | --- | --- | --- |
| `restored` | `succeeded` | 0 | The recovery worktree `worktree` on `branch` at `commit` is complete. |
| `refused` | `failed` | 1 | Nothing was created: an invalid or unusable backup, an existing destination or recovery branch, or Git failing before it left anything. |
| `partial` | `failed` | 1 | The restore stopped after Git created something. `remaining` and `cleanup` say what was left. |

- `remaining` is observed after the failure. A path or branch whose existence
  cannot be checked counts as remaining. A remaining recovery worktree is
  incomplete and must not be used. The backup and the source worktree are never
  changed, so after running the `cleanup` commands the same restore can be retried.
  `cleanup` lists commands only for what was observed to remain, to run with the
  repository as working directory; the human text always prints both.
- The recovery worktree is only in `backupRestore.worktree`; the top-level
  `worktree` stays null. Reconcile with `ls --json`.

## Backup delete outcome

`timber __app-backup delete --id <id> --record-sha256 <digest> --result-file <path>`
deletes one backup the person confirmed in the app, with the rules of the
[CLI contract](cli-contract.md#backups-for-app-consumers-168). Show the backup's ID,
branch, creation time, size and the exact command, and pass the `recordSha256`
from the same entry of [`timber backup list --json`](#backups-for-app-consumers-experimental-v1).

`timber __app-backup delete --name <name> --result-file <path>` removes the
leftover of an interrupted backup instead, for a `notUsable` entry with
`removable: true`. Show its name, that it cannot be restored, that it can hold
copies of ignored files, and the exact command.

Either form's record has `command: "backup-delete"`,
`worktree: null`, `materialized: false`, no `worktrees`, and a `backupDelete`
object:

| `result` | `outcome` | Exit | Meaning |
| --- | --- | --- | --- |
| `deleted` | `succeeded` | 0 | The snapshot directory, private ref and record are gone, or the leftover and its ref. |
| `refused` | `failed` | 1 | Timber kept the backup and changed nothing. `diagnostic` says why. |
| `partial` | `failed` | 1 | Deletion started and did not finish. The backup is no longer listed as usable or restorable with `backup restore`. |

- With `--name`, `backupDelete.id` is the leftover's ID. `refused` covers any
  other name, a backup that is still being made or may be, and a leftover that
  is [not removable](cli-contract.md#leftovers-of-interrupted-backups-350).
  After `partial`, run the same command again once the cause is fixed.
- `refused` covers an unknown ID, an unusable, linked or substituted entry, a
  protected backup, a record that differs from the digest, more than one entry
  with that ID, and every change found by the rechecks during deletion. After a
  refusal read the backup list again before offering the action.
- After `partial`, `remaining` holds the observed state and `cleanup` the
  manual commands: `git update-ref -d <ref>` while the private ref remains and
  `rm -r` while the directory remains. Running the same `__app-backup delete`
  again finishes the unfinished deletion, as `backup done` does, when its
  contents are a state Timber's deletion order can leave. Prefer that rerun: it
  repeats the protection and ref checks, while the `cleanup` commands are a
  manual fallback that delete whatever remains without them. Missing options and an unknown action fail before a result
  file is created.

## Native cleanup approval (experimental v1)

`timber __ide-done preview [--keep-branch] [--keep-ignored] [--delete-review | --keep-review] [--base <ref>] -- <absolute-registered-path>` writes one JSON preview to stdout without hooks or deletion. It includes `schemaVersion: 1`, `repository`, `worktree`, normalized `options`, `review`, `snapshot` and `expiresAt` (Unix milliseconds, ten minutes). The consumer must show the exact target, loss of modified/untracked and ignored content, local branch effect, and remote refs before its single Remove confirmation. `review` is `{remote, ref, when}` for the branch's review on the review remote that apply may delete, or null when it is kept whatever happens (with `--keep-branch`, `--keep-review`, `delete_review_after_merge = false`, a detached worktree, or no review remote); the snapshot binds it and the options. With `when: "always"` (from `--delete-review`, refused with `--keep-branch`, `--keep-review`, on a detached worktree, or without a review remote) the consumer must show that the review and every reviewer's decisions are deleted for everyone. With `when: "merged-author"` (the default) apply deletes them for everyone only if the branch's GitHub or Bitbucket pull request merged, was opened by the signed-in login or account, and merged the branch's last commit; the consumer must show that condition, and offer `--keep-review`. A consumer must never pass `--delete-review` for a user who is not the pull request's author; `viewerIsAuthor` from `timber review list --json` or `__app-pr` tells it on both hosts (`__app-pr` gives null on Bitbucket when the signed-in account cannot be read). All other remote refs are unchanged. `preview` does not fetch, so it binds the base as last fetched. A saved base branch that no longer exists is handled as `done` handles it ([CLI contract](cli-contract.md) rule 7). Unsaved editors and live sessions require independent IDE handling. `--keep-ignored` refuses while ignored content exists; it does not copy files.

After that confirmation, save the unchanged preview into a private temporary file and invoke `timber __ide-done apply --approval-file <path> --result-file <new-path> -- <same-absolute-path>`. Apply never asks a terminal question. It validates preview expiry, repository, reciprocal target identity, root inode, HEAD/branch, base, options, hooks and changed-file/index content before entering cleanup, and again before pre-deletion hooks when any are configured. The native snapshot is checked unconditionally again immediately before Git removal, including after cleanup hooks. [Cleanup checks](cleanup-checks.md) lists every step. When discarding ignored files, approval covers all ignored paths and bytes, including ignored runtime files changed by cleanup hooks; those bytes are deliberately excluded from the changed-file fingerprint, matching ordinary Done semantics. The UI must explicitly describe this scope. Existing post-hook checks and primary, operation, ignored-file and ref protections remain. Apply refreshes a remote base as `done` does. It accepts one difference from the preview: the refresh moved the same remote base forward, meaning the previewed commit is an ancestor of the new one. All cleanup checks run against the refreshed base. A rewritten base or a different base selection is refused. So is a base that moved between preview and apply, such as through a background fetch. Any other changed snapshot is an error requiring an updated preview; apply never silently broadens approval or retries. Approval is scoped to one target state, not a general noninteractive force flag.

Result files use the existing v1 mutation envelope with `command: "done"`, the captured pre-deletion worktree, and `materialized: false`. Once the local branch is deleted, `reviewCleanup` reports the [review refs](cli-contract.md#review-refs-and-done-285) deleted and the remote outcome: `deleted-merged-author`, `deleted-requested`, `kept` with its `reason`, `absent`, or `failed`. A review ref left behind, or a remote that refuses the deletion, makes the outcome `failed` with exit 1 after the worktree and branch are already gone; an offline remote, a sign-in it needs, or a pull request that cannot be read keeps the review and succeeds. With `--keep-branch` there is no `reviewCleanup`. Failures may occur after folder removal but before branch removal; consumers must reconcile `ls --json` after every outcome and must never infer current availability from the captured result. Hooks retain normal IO; no prompt parser or automatic terminal answer is involved. Existing interactive `done` behavior is unchanged.

## Delete a branch without a worktree (experimental v1)

`timber __app-branch-delete preview [--delete-review | --keep-review] [--base <ref>] -- <branch>`
writes one JSON preview to stdout and deletes nothing. It may refresh the selected
remote base's tracking ref. A branch that
[`branch delete`](cli-contract.md#delete-a-branch-without-a-worktree-377) refuses
exits 1 with the reason on stderr.

```ts
type BranchDeletePreview = {
  schemaVersion: 1;
  snapshot: string;            // SHA-256 of what was inspected
  expiresAt: number;           // Unix milliseconds, ten minutes
  repository: RepositoryIdentity;
  branch: { name: string; ref: string; commit: string; subject: string };
  base: { ref: string; commit: string; source: string } | null;
  preservation: "integrated" | "published" | "contained" | "none";
  keptIn: string | null;       // where the commits are kept
  confirmationRequired: boolean; // preservation === "none"
  reason: string | null;       // why confirmation is needed
  unpreservedCommits: { commit: string; subject: string }[]; // at most 200, newest first
  unpreservedCount: number;
  options: { base?: string; keepReview?: true; deleteReview?: true };
  review: { remote: string; ref: string; when: "always" | "merged-author" } | null;
};
```

The consumer must show the branch and commit. When `confirmationRequired` is true
it must show the unpreserved commits and their count, and get an explicit
confirmation to discard them: applying the preview is that consent. `review`
means what it does for [`__ide-done preview`](#native-cleanup-approval-experimental-v1),
with the same duties for the consumer. Commit subjects and `reason` are raw text.

Save the unchanged preview into a private temporary file and invoke
`timber __app-branch-delete apply --approval-file <path> --result-file <new-path> -- <branch>`.
Apply asks no question. It inspects again and refuses when the preview expired or
the branch, base, proof, listed commits, options or repository changed. The result
uses the v1 mutation envelope with `command: "branch-delete"`, `worktree: null`,
`materialized: false`, the `branchDelete` object, and `reviewCleanup` as `done`
reports it. `branchDelete` is present even when review cleanup then fails.

## Settings for app consumers (experimental v1)

An app's settings screen can read, save and check Timber settings through three
hidden commands, without a terminal and with `CI` set. They use the same
validation, publication, Git exclusion handling and private credential stores as
`timber setup`, so the app does not parse or write TOML itself. None of them
launches a tool, runs a hook, creates a worktree, fetches, or changes a ref.

```sh
timber __app-config read --scope repository
timber __app-config apply --scope repository --input-file /private/temp/draft.json --result-file /private/temp/saved.json
timber __app-config check jira --input-file /private/temp/draft.json
```

`--scope` is `repository` (the `.timber.toml` in the primary checkout of the
repository containing the captured cwd) or `global` (machine defaults, which
need no repository). Unknown actions, scopes, integrations and option
combinations fail before any work with a plain diagnostic on stderr and exit 1.
Settings keep their TOML names and shapes, as in the [guide](guide.md); this
interface adds no setting and does not change the file format.

### Reading settings

`read` prints one JSON object plus newline to stdout and exits 0. On failure
(not a repository, unreadable or invalid file) stdout stays empty, the
diagnostic goes to stderr, and the exit code is 1. Reading is offline and writes
nothing.

```ts
type SettingsRead = {
  schemaVersion: 1;
  scope: "repository" | "global";
  path: string;            // absolute file an apply to this scope writes
  exists: boolean;
  tracked: boolean;        // repository file is tracked by Git; see --edit-tracked
  revision: string | null; // opaque token for the content read; null when absent
  values: Settings;        // what this scope's file sets, with defaults filled in
  effective: Settings;     // what applies after inheritance
  credentials: {
    jira: { configured: boolean; state: CredentialState; environmentOverride: boolean };
    linear: { state: CredentialState; environmentOverride: boolean };
    bitbucket: { state: CredentialState; environmentOverride: boolean };
  };
};
type CredentialState = "saved" | "none" | "unreadable";
```

- `values` can contain `false`, which switches an inherited table off for this
  repository. `effective` never does: repository keys replace machine defaults,
  workflow and arena tables merge by name, and everything switched off is
  left out. For the global scope, `effective` is the machine defaults alone.
  A relative `worktree_dir` is reported as written.
- `credentials` says only whether something is saved. `jira.state` refers to the
  pair saved for the effective Jira site and token mode; `configured` is false
  when no Jira site applies. `unreadable` means the private store exists but
  failed its ownership, permission or format checks. `environmentOverride` is
  true when `JIRA_EMAIL`/`JIRA_API_TOKEN`, `LINEAR_API_KEY` or
  `BITBUCKET_EMAIL`/`BITBUCKET_API_TOKEN` is set for the process, because those
  replace saved credentials at run time. No email, token or key is ever part of
  this object. Timber stores no GitHub token.

### Saving settings

`apply` reads a draft from `--input-file` and writes its outcome to a new
`--result-file`, with the same reservation, write and failure rules as the other
result files. Human stdout and stderr stay human text; do not parse them.

```ts
type SettingsInput = {
  schemaVersion: 1;
  revision: string | null;   // from the read this draft is based on
  values: Settings;          // the complete draft for this scope
  credentials?: {            // omit a provider to leave its saved login alone
    jira?: { email: string; token: string } | null;   // null removes the saved pair
    linear?: { token: string } | null;                // null removes the saved key
    bitbucket?: { email: string; token: string } | null; // null removes the saved login
  };
};

type ConfigApplyRecord = {
  result: "saved" | "invalid" | "conflict" | "refused" | "failed";
  scope: "repository" | "global";
  path: string | null;       // destination; null when the run stopped before finding it
  revision: string | null;   // revision of the saved content; null unless "saved"
  invalidFields: string[];   // for example "editor.command is invalid"
  credentials: { jira: CredentialChange; linear: CredentialChange; bitbucket: CredentialChange };
};
type CredentialChange = "saved" | "removed" | "unchanged";
```

The record is the v1 envelope with `command: "config"`, `worktree: null`,
`materialized: false`, and `repository` set for the repository scope once
discovery succeeds. Branch on `config.result`:

| `result` | `outcome` | Exit | Meaning |
| --- | --- | --- | --- |
| `saved` | `succeeded` | 0 | The file holds exactly what `timber setup` would write for these values. |
| `invalid` | `failed` | 1 | The input or a value was rejected. `invalidFields` names each field. |
| `conflict` | `failed` | 1 | The file, its Git state or a credential store changed since the read. |
| `refused` | `failed` | 1 | A question setup would ask was not answered by an option. |
| `failed` | `failed` | 1 | Something else stopped the save, such as a held lock or a write error. |

- `values` is the whole scope: a setting left out is removed from this file and
  inherits again. The exceptions are `arena`, `backup_retention_days` and
  `backup_storage_warning`, which this interface does not edit (backup settings
  are changed with `timber setup`). They are carried over from the saved file; a
  draft may omit them or repeat them unchanged, and a draft that changes them is
  `invalid`. Comments in a hand-written file are not kept, as with setup.
- `workflows` can be edited for both scopes, and is validated exactly as the
  TOML is ([named workflows](cli-contract.md#named-worktree-workflows-tim-25)).
  A draft that sets it replaces this scope's workflows whole. A draft that
  omits it keeps the saved workflows unchanged, so app builds that do not know
  workflows never drop them; this and `copy_ignored` are the only editable keys
  where leaving one out does not remove it. To remove the last workflow, send `workflows: {}`, which
  saves an empty `[workflows]` table that stays in the file; an app that drops
  empty objects when it serializes the draft would delete nothing. In the
  repository scope, `<name>: false` hides one inherited workflow and `workflows: false` hides all
  of them; both read back as written, and the global scope accepts them as its
  TOML does. A rejected workflow names its field, such as
  `workflows.review.agent.command is invalid`,
  `workflows.review.post_create.1 is invalid`, or the literal
  `workflows.<name> is invalid` when a name does not match
  `^[a-z][a-z0-9_-]*$`; the name itself is never repeated, so the app checks
  its own names against that pattern to mark the row. Editing a workflow's
  `agent` or `post_create` changes the `workflowDigest` of the bots that name
  it, and removing one makes those bots fail, as described for bots below.
  Timber releases before this change answer a draft that changes
  `workflows` with `invalid` and `workflows cannot be changed here`, and save
  nothing, so an app can fall back to asking the user to edit the TOML.
- `copy_ignored` (`{ enabled, files }` or `false`,
  [copied files](cli-contract.md#copied-ignored-files-380)) is kept like
  `workflows`: a draft that omits it keeps the saved table, so app builds that
  do not know it never drop it. Send `copy_ignored: null` to remove it from
  this scope so it inherits again. A rejected entry is reported as
  `copy_ignored.files.<index> is invalid`. Older Timber releases answer a draft
  that sets it with `invalid`.
- `invalidFields` and `diagnostic` name fields and never repeat a value. With
  any result other than `saved`, the settings file, the Git exclusion file and
  the credential stores are as they were, unless `diagnostic` reports an
  incomplete rollback.
- Pass the `revision` from `read`. Timber refuses with `conflict` when the file
  no longer matches it, and checks again under its lock immediately before
  publishing. After `conflict`, read again and let the user reapply. After
  `saved`, `config.revision` is the next revision, so the app can keep editing.
- A tracked `.timber.toml` is `refused` unless `--edit-tracked` is passed, which
  edits the working file and leaves the index alone. A repository whose ignore
  rules cannot hide `.timber.toml` is `refused`; offer the global scope instead.
  There is no option that answers every question at once.
- Publication is atomic per file. Credentials are published first and rolled
  back if the settings file cannot be published.

### Credentials

Credentials travel only inside the input file, never in arguments. Create that
file in a caller-owned private directory outside the repository, and delete it
after the process exits; Timber reads it once and never modifies or removes it. On Linux
and macOS a file carrying `credentials` must be owned by the invoking user with
mode 0600, or the command fails before using it. Symlinks and files over 1 MiB
are refused.

Saved credentials follow the existing store rules: secrets in the
[system keyring](credentials.md), or in plaintext where there is none; files
private to the user, outside every Git worktree, shared across repositories, and
keyed for Jira by site and token mode. `read` reports `saved` from the files
alone, without asking the keyring. Jira credentials need a Jira site in the draft or
inherited from machine defaults. The Bitbucket login is the single pair
`timber pr` uses for bitbucket.org, saved in `credentials/bitbucket.json` as by
`timber setup`: an Atlassian account email and an API token without whitespace,
otherwise `invalid` with `credentials.bitbucket is invalid`. Credential values
never appear in result files, stdout, stderr or diagnostics, and `read` never
returns them, so an app cannot prefill a saved token.

### Checking a connection

`check <github|linear|jira|bitbucket> [--scope <scope>] [--input-file <path>]`
makes one read-only current-user request (the same one setup makes for GitHub,
Linear and Jira; for Bitbucket, `GET https://api.bitbucket.org/2.0/user`) and
prints one JSON object plus newline to stdout. It exits 0 when `ok` is true and
1 otherwise. It saves no settings, with or without a draft; using a saved login
may afterwards move it into the [system keyring](credentials.md).

```ts
type ConnectionCheck = {
  schemaVersion: 1;
  integration: "github" | "linear" | "jira" | "bitbucket";
  ok: boolean;
  source: "draft" | "saved" | "environment" | "github-cli" | null;
  account: string | null;    // GitHub login on success; otherwise null
  diagnostic: string | null; // terminal-safe failure text, not a stable code
};
```

- With `--input-file`, the draft's `credentials` are checked when it carries
  them (`source: "draft"`), and for Jira the draft's site is used. `revision`
  is not needed for a check.
- Otherwise the check uses what Timber commands would use: the environment
  override when set (`environment`), else the saved credentials (`saved`).
  Sources are never mixed, so a blank or partial override fails as it does at
  run time.
- GitHub uses the GitHub CLI login or `GH_TOKEN`/`GITHUB_TOKEN`; a draft does
  not affect it, and sign-in is not part of this interface.
- For Jira, `--scope` chooses whose settings supply the site. Without it,
  Timber uses the repository containing the cwd, or machine defaults outside one.
- `source` is null when the check stopped before choosing a login, for example
  an unreadable input file, an invalid draft, or no configured Jira site.
- Success means the login was accepted. Project, team, repository and issue
  access are not checked. A failure is a result, not a crash: rejected logins,
  denied access, rate limits, timeouts (10 seconds) and network errors all
  return `ok: false` with a diagnostic that contains no credential.
- For Bitbucket, a token limited to the pull request scopes that `timber pr`
  needs cannot read the account. Bitbucket answers such a recognised login with
  a 403 whose JSON error lists the required scopes, and that answer counts as
  accepted. Any other 403, such as one from a proxy, fails. Scopes are not
  checked, `account` stays null, and a draft login is checked even when
  `BITBUCKET_EMAIL` or `BITBUCKET_API_TOKEN` is set.

## Pull requests for app consumers (experimental v1)

An app can show each worktree's pull request on GitHub or Bitbucket Cloud, its
checks, its review state and its reviewers with one hidden, read-only command
run in any worktree of the repository:

```sh
timber __app-pr
```

Without an action it takes no arguments or options. It prints one JSON object
plus newline to stdout and exits 0, or 1 when the repository could not be read or any lookup failed; the
record is printed in both cases. It never prompts (run it with stdin closed),
never writes files, never fetches or changes a ref, and never acts on a pull
request. One call answers for every worktree, so an app can refresh on an
interval. The network part, reading the login and every request to the host
together, stops after 15 seconds.

```ts
type PullRequestsRecord = {
  schemaVersion: 1;
  repository: RepositoryIdentity | null; // null when discovery failed
  pullRequestRepository: { host: "github" | "bitbucket"; owner: string; name: string } | null;
                              // repository the pull requests were read from; owner is the Bitbucket workspace
  github: { owner: string; name: string } | null; // the same repository when it is on github.com, otherwise null
  diagnostic: string | null;  // set only when the repository or its worktrees could not be read
  worktrees: PullRequestEntry[]; // primary first, then by registered path; empty when diagnostic is set
};

type PullRequestEntry = {
  path: string;               // Git-registered worktree path, as in ls --json
  branch: string | null;      // null for detached HEAD
  isPrimary: boolean;
  outcome: "found" | "none" | "failed";
  pullRequest: PullRequest | null; // non-null only when found
  reason: "offline" | "sign-in-needed" | "not-github" | "failed" | null; // non-null only when failed
  diagnostic: string | null;  // terminal-safe failure text, not a stable code; non-null only when failed
};

type PullRequest = {
  number: number;
  url: string;
  title: string;
  state: "open" | "draft" | "merged" | "closed";
  baseBranch: string;         // branch name on the host, not a local ref
  checks: {
    summary: "passing" | "failing" | "pending" | "none";
    runs: { name: string; status: "passing" | "failing" | "pending" | "skipped"; url: string | null }[];
  };
  review: "approved" | "changes-requested" | "review-required" | "none";
  reviewers: Reviewer[];      // requested reviewers first, then people who reviewed, in the host's order
  reviewersComplete: boolean; // false when some reviewers could not be read
  description: string;        // the pull request body as written; may be empty
  author: string | null;      // GitHub login, or Bitbucket account ID, that opened it; null when the account is gone
  viewerIsAuthor: boolean | null; // the signed-in login or account opened it; null when the Bitbucket account cannot be read
  headCommit: string | null;  // the head commit the host holds; on Bitbucket often abbreviated to 12 hex characters, so compare by prefix
  mergeable: "mergeable" | "conflicting" | "unknown" | null;
                              // merges into baseBranch without conflicts; null when merged or closed, or from a Timber before 0.5.5
};

type Reviewer = {
  kind: "user" | "team" | "bot";
  name: string;               // GitHub login or "org/team-slug"; Bitbucket display name
  state: "requested" | "approved" | "changes-requested" | "commented" | "dismissed";
  url: string | null;         // https link to the profile or team, when the host gives one
};
```

- The pull requests are read from the github.com or bitbucket.org repository
  of the configured `remote`, or `origin` when none is configured.
  `pullRequestRepository` names the host and repository. `github` is kept for
  existing consumers: it is set only for a github.com repository and is null
  for Bitbucket, so read `pullRequestRepository` to cover both hosts. When the
  remote is missing or on any other host, every entry with a branch is
  `failed` with `not-github`, which now means "not on github.com or
  bitbucket.org", and Timber reads no login and contacts nothing.
- A branch's pull request is one whose head is that branch on the host: the
  branch's upstream when it tracks a remote on the same host (so a branch
  pushed to a fork is found under the fork and the upstream branch name),
  otherwise the same branch name in the selected repository. An open pull
  request wins; otherwise the newest is reported. On GitHub this is among the
  ten most recently created pull requests for that branch name. A pull request
  from another owner's branch of the same name is not matched.
- `author` is GitHub's `author.login`, or the Bitbucket author's account ID.
  `viewerIsAuthor` is GitHub's `viewerDidAuthor` for the login Timber read.
  Bitbucket does not report it, so once any pull request is found Timber reads
  the signed-in account once and compares its account ID with `author`; a pull
  request whose author account is gone gives false. When the account cannot be
  read for any reason (the token lacks `read:user:bitbucket`, Bitbucket refused
  or did not answer, or too little of the time limit is left), it is null and
  the rest of the entry is unchanged. The account read waits at most three
  seconds, within the same time limit. An app uses it to decide
  whether to offer deleting the branch's review: `timber done` deletes the review
  of a merged pull request only for its author, and `timber review delete`
  ([CLI contract](cli-contract.md#delete-a-merged-authors-review-289)) refuses
  anyone else.
- `mergeable` says whether an open or draft pull request merges into its base
  branch without conflicts: `mergeable`, `conflicting`, or `unknown` when the
  host cannot say yet. It is null for a merged or closed pull request. It is
  an additive v1 field, first reported by Timber 0.5.5: `schemaVersion` stays
  1, and a consumer must treat a record without it, from an older Timber, like
  `null`. On GitHub it is the pull request's `mergeable` field, read in the
  same query, so it costs no extra request. GitHub works it out in the
  background after a push to either branch and says `unknown` meanwhile, so
  the refresh after a push often reports `unknown` and a later one settles;
  any value GitHub adds later is `unknown` too.
- `none` means no pull request was found, and is always the outcome for a
  detached worktree. It does not mean the branch was pushed.
- On GitHub, `checks.summary` is GitHub's combined state for the head commit;
  `none` means no checks or statuses were reported. `runs` lists at most 100
  check runs and commit statuses. A neutral conclusion counts as passing;
  cancelled, timed out and other unsuccessful conclusions count as failing.
- On GitHub, `review` is GitHub's review decision; `none` means the repository
  requires no review decision for this pull request.
- `reviewers` lists each reviewer once. On GitHub, `requested` means a review
  was requested and the reviewer has not submitted one since, including a
  reviewer asked again after reviewing; a team can only be `requested`. For
  everyone else `state` is their latest submitted review, except that a later
  comment never hides an earlier approval or request for changes, which is how
  GitHub works out the decision. Draft reviews and reviews by deleted accounts
  are not listed. Bots that review, such as Copilot or Dependabot, have `kind:
  "bot"`. With no requests and no reviews the list is empty and
  `reviewersComplete` is true.
- On GitHub, `reviewersComplete` is false when GitHub did not let the login
  read some reviewers, such as a requested team it cannot see or a login
  without `read:org`, or when a pull request has more than 100 review requests
  or reviews. The reviewers Timber could read are still listed and the lookup
  does not fail. If GitHub refuses the whole query for naming team fields,
  Timber asks once more without them, within the same time limit.
- A failure applies to every entry with a branch, since one lookup answers for
  all of them. `sign-in-needed` means no usable login or a rejected one;
  `offline` means the host could not be reached or did not answer within the
  time limit; `failed` covers denied access, rate limits, a missing or
  inaccessible repository and invalid responses. Retry on the next refresh;
  Timber never retries on its own.
- The GitHub login is the one `timber new github:<n>` uses: `GH_TOKEN` or
  `GITHUB_TOKEN` when set, otherwise the GitHub CLI login for github.com. The
  Bitbucket login is the one `timber pr` uses: `BITBUCKET_EMAIL` and
  `BITBUCKET_API_TOKEN` when either is set (they must form a complete pair),
  otherwise the login saved by `timber setup` or by
  [settings for app consumers](#settings-for-app-consumers-experimental-v1).
  The token needs only pull request read access; on Bitbucket,
  `read:user:bitbucket` also lets Timber fill `viewerIsAuthor`. The app needs no separate
  sign-in, and sign-in is not part of this interface. Tokens never appear in
  stdout, stderr or diagnostics, and neither does the text of a host's error
  response.
- Titles, descriptions and reviewer names are text from the host. Display them
  as untrusted text; do not render them as trusted markup or pass them to a
  shell.

On Bitbucket Cloud the fields are filled as follows:

- `state`: `OPEN` is `open`, or `draft` for a draft pull request; `MERGED` is
  `merged`; `DECLINED` and `SUPERSEDED` are `closed`.
- Per 20 branches, Timber asks once for open pull requests, then once for
  merged, declined and superseded ones from the branches with none open, so an
  open pull request always wins. The state is part of the query and checked
  again in the answer. When one busy branch fills the page of 50 and Bitbucket
  has more, the branches still unanswered are asked again together.
- `checks` are the build statuses Bitbucket lists for the pull request's head
  commit, at most 100. `SUCCESSFUL` is passing, `INPROGRESS` is pending,
  `FAILED` and `STOPPED` are failing, and any other state is pending;
  Bitbucket has no skipped status. To save
  requests, checks are read only for open and draft pull requests; merged and
  closed ones always report `none` with no runs.
- `reviewers` come from the pull request's participants. A reviewer who has
  neither approved nor requested changes is `requested`; anyone who approved
  or requested changes has that state; anyone else who took part, such as by
  commenting, is `commented`. The author is not listed. Bitbucket reviewers
  are users only: `team` and `dismissed` never occur, and an app account is
  `kind: "bot"`. `name` is the display name, which is not unique, and `url` is
  the account's Bitbucket page. `reviewersComplete` is false when Bitbucket
  left out the participants or one of them could not be read.
- `review` is worked out by Timber, since Bitbucket has no review decision:
  any request for changes gives `changes-requested`, otherwise any approval
  (including one from a participant who was not asked) gives `approved`,
  otherwise any reviewer gives `review-required`, and otherwise `none`. It
  does not reflect the repository's merge checks.
- `description` is the pull request description in Bitbucket's raw markup.
- `mergeable` comes from the Git check in the pull request's mergeability
  checks (`/pullrequests/{id}/mergeability/checks`), read for each open or
  draft pull request, four at a time, without the costly
  `maximum_commits_behind` check. A passed check with reason `clean` is
  `mergeable` and a failed one with reason `conflicts` is `conflicting`;
  anything else is `unknown`, including `merge_impossible`, a check Bitbucket
  could not evaluate in time, a pull request in a merge queue, and a read that
  failed for any reason. Like the account read, these reads together get half
  the time left, at most three seconds, so a slow answer leaves the rest of the
  entry standing. Bitbucket also rate limits these reads on their own; after a
  rate-limited answer the remaining ones are not asked, so `unknown` on every
  open pull request can mean that limit rather than a pending check. The same
  pull request read scope is enough. This was built against
  Bitbucket's published API description, not tested against a real Bitbucket
  workspace.
- Each refresh costs up to two requests per 20 branch worktrees, one more
  for each busy branch that fills a page, two per open or draft pull request
  found (build statuses and mergeability), and one read of the signed-in
  account when any pull request is found. Bitbucket allows a user about 1,000
  API requests an hour, shared with `timber pr` and anything else using the
  token, and a rate-limited refresh fails every entry. Keep a refresh interval
  of at least one minute, and stretch it so requests per refresh times
  refreshes per hour stays well under that limit: with ten open pull requests a
  refresh costs about 23 requests, so refresh no more than once every two
  minutes.

Other hosts, Bitbucket Data Center and pull request actions are not part of
this interface. Review comments are read with
[`__app-pr comments`](#pull-request-comments-for-app-consumers-experimental-v1).

## Pull request comments for app consumers (experimental v1)

An app can show the review comments on a branch's open pull request on GitHub
or Bitbucket Cloud, placed on their lines in the diff, with one hidden,
read-only command run in the repository's primary checkout (any worktree of
the repository works):

```sh
timber __app-pr comments --branch <branch> --json
```

`<branch>` is the local branch name. Both options are required. A missing
option, an unknown action, or options without an action are usage errors:
exit 1, a message on stderr, and no record. A Timber older than this command
rejects it the same way, so an app should treat a missing record as "not
available". Otherwise Timber prints one JSON object plus newline to stdout and
exits 0 when the outcome is `found` or `none`, or 1 when it is `failed`; the
record is printed in all three cases and `outcome` with `reason` tells them
apart. It never prompts (run it with stdin closed), never writes files, never
fetches or changes a ref, and never acts on the pull request. The network
part, reading the login and every request to the host together, stops after
15 seconds.

```ts
type PullRequestCommentsRecord = {
  schemaVersion: 1;
  branch: string;             // as passed with --branch
  pullRequestRepository: { host: "github" | "bitbucket"; owner: string; name: string } | null;
                              // as in __app-pr; null when the repository or its remote could not be used
  outcome: "found" | "none" | "failed";
  reason: "offline" | "sign-in-needed" | "not-github" | "failed" | null; // non-null only when failed
  diagnostic: string | null;  // terminal-safe failure text, not a stable code; non-null only when failed
  pullRequest: {              // non-null only when found
    number: number;
    url: string;
    state: "open" | "draft";
    headCommit: string | null; // as in __app-pr; on Bitbucket often 12 hex characters
  } | null;
  complete: boolean;          // false when the host had more comments than Timber reads in one call,
                              // or GitHub answered with errors; true for none and failed
  comments: Comment[];        // oldest first; empty unless found
};

type Comment = {
  id: string;                 // opaque, unique within the pull request
  replyTo: string | null;     // id of the comment this answers, which may itself be a reply; null for a thread's first comment
  author: string | null;      // GitHub login or Bitbucket display name; null when the account is gone
  createdAt: string;          // ISO 8601, as the host gives it
  updatedAt: string;
  body: string;               // the text as the host stores it: GitHub Markdown or Bitbucket raw markup; empty when deleted
  deleted: boolean;           // Bitbucket keeps deleted comments that have replies; GitHub drops them
  path: string | null;        // null: a general comment on the pull request
  newLine: number | null;     // line in the pull request's current diff, new side (added and context lines)
  oldLine: number | null;     // line in the pull request's current diff, old side (removed lines)
  originalNewLine: number | null; // the same, in the diff of `commit`
  originalOldLine: number | null;
  commit: string | null;      // the commit the original lines refer to (see each host); null for a general comment
  outdated: boolean;          // the host marks it outdated: the code it was written on has changed
  resolved: boolean | null;   // the thread is resolved; null where the host has no resolution for it
};
```

- `none` means the branch has no open or draft pull request, including when
  its only pull requests are merged or closed. The pull request is found as
  `__app-pr` finds it: the branch's upstream when it tracks a remote on the
  same host, otherwise the same branch name in the selected repository.
- A comment with no `path` is a general comment. A comment with a `path` but
  no line in either pair is a comment on the whole file.
- Place a comment in the diff by `newLine` or `oldLine` only. At most one of
  them is set. When both are null and the comment has a path, the host does
  not place it in the current diff, usually because it is `outdated`: show it
  with its file, and use `originalNewLine`, `originalOldLine` and `commit` to
  say where it was.
- `resolved` covers a whole thread: every comment in it, replies included, has
  the value of the thread.
- Failures use the reasons of `__app-pr`: `sign-in-needed` means no usable
  login or a rejected one; `offline` means the host could not be reached or
  did not answer in time; `not-github` means the selected remote is on neither
  github.com nor bitbucket.org, and Timber read no login and contacted
  nothing; `failed` covers denied access, rate limits, a missing or
  inaccessible repository or pull request, invalid responses, and a
  repository Timber could not read. A failure after the pull request was
  found still reports no comments. Timber never retries on its own.
- Tokens, the Bitbucket email and the text of a host's error response never
  appear in stdout, stderr or diagnostics. The logins are those of `__app-pr`.
- Bodies, author names and paths are text from the host. Display them as
  untrusted text; do not render them as trusted markup or pass them to a shell.

On GitHub:

- `comments` lists the pull request's general comments, each submitted review
  with a non-empty summary (as a general comment with `resolved: null`), and
  each submitted review comment. Pending reviews and their comments are left
  out. `id` and `replyTo` are GraphQL node IDs.
- `author` is the login rather than the profile name, which is often empty.
- `newLine` or `oldLine` is GitHub's current `line` on the thread's side:
  `RIGHT` (added and context lines) fills `newLine`, `LEFT` (removed lines,
  or a context line commented on its old side) fills `oldLine`. GitHub gives no current line for an outdated comment. The
  original pair is GitHub's `originalLine` on the same side, and `commit` is
  the comment's original commit. A multi-line comment reports its last line.
- `outdated` and `resolved` are GitHub's own flags; general comments and
  review summaries are never outdated and have `resolved: null`.
- Timber reads up to 100 items per page and at most 10 pages of general
  comments, reviews and review threads, and 100 comments per thread.
  `complete` is false past either limit, and when GitHub answers with errors
  beside the data, since some comments may then be missing.

On Bitbucket Cloud:

- `comments` lists every comment on the pull request, including deleted ones
  so their replies keep a parent. Drafts (`pending`) are left out. `id` and
  `replyTo` are Bitbucket comment IDs as strings, and replies may answer
  replies.
- `author` is the display name, which is not unique.
- `inline.to` is the new-side line and `inline.from` the old-side line; a
  comment with neither is on the whole file, and one with both is placed on
  the new side. They fill the original pair, and `commit` is Bitbucket's
  `src_rev`, abbreviated to 12 hex characters: the source commit the lines
  refer to. Bitbucket does not report the commit a comment was written on. In
  recorded answers it moves a live comment to the latest source commit and
  leaves an outdated one on the commit it was written on, but it does not
  document when it moves them. So Timber fills `newLine` or `oldLine` only
  when the comment is not outdated and `commit` is the pull request's
  `headCommit` (compared by prefix); otherwise only the original pair is set.
- A line Bitbucket reports as zero or negative is treated as absent.
- `outdated` is Bitbucket's `inline.outdated`, which it returns only when asked
  for by name; Timber asks for it.
- `resolved` is true when the thread's first comment carries a resolution.
  Bitbucket can resolve general comments too, so it is never null there.
- Timber reads pages of 100 comments by number, at most 10, and never follows
  a URL from Bitbucket. `complete` is false when more remain. Each call costs
  the requests of `__app-pr` for one branch plus one per page; see the rate
  limit note above.

## Pull request history for app consumers (experimental v1)

An app can show how long a branch's pull request took to merge and whether its
checks passed the first time, with one hidden, read-only command run in any
worktree of the repository. It is first in Timber 0.5.8:

```sh
timber __app-pr history --branch <branch> --json
```

It is a separate action because it needs several requests for each pull
request, which `__app-pr` cannot afford on every read. Usage errors, the exit
status, the channels, the 15 second limit and the logins are those of
[`__app-pr comments`](#pull-request-comments-for-app-consumers-experimental-v1),
and so is everything it promises about not prompting, writing, fetching or
changing a ref.

```ts
type PullRequestHistoryRecord = {
  schemaVersion: 1;
  branch: string;             // as passed with --branch
  pullRequestRepository: { host: "github" | "bitbucket"; owner: string; name: string } | null;
  outcome: "found" | "none" | "failed";
  reason: "offline" | "sign-in-needed" | "not-github" | "failed" | null; // non-null only when failed
  diagnostic: string | null;  // non-null only when failed
  pullRequest: {              // non-null only when found
    number: number;
    url: string;
    state: "open" | "draft" | "merged" | "closed";
    createdAt: string;        // ISO 8601, as the host gives it
    mergedAt: string | null;  // ISO 8601; null unless merged
    firstChecks: "passing" | "failing" | "pending" | "none" | null;
  } | null;
};
```

- The pull request is the one `__app-pr` shows for the branch: an open one,
  otherwise the newest, merged or closed.
- `firstChecks` is the combined result of the checks on the earliest head of
  the pull request that has any, including heads a force push has since
  replaced. A head is a commit the branch pointed at when the pull request was
  opened or after it was pushed to; other commits in the pull request are not
  looked at.
- `none` means every head could be read and none has checks. `null` means the
  host does not say, and is never filled in from a later head, except as noted
  for GitHub retention below.
- The result is what the host holds now. A check run again on the same commit
  replaces its first result, on both hosts.
- A failed request fails the whole record, so retry later. Where a host refuses
  or lacks only what `firstChecks` needs, as listed below, the record is
  `found` with `firstChecks: null` and the dates stand.

On GitHub, `createdAt` and `mergedAt` are the pull request's fields, and the
requests are:

1. The pull request lookup of `__app-pr` for the one branch.
2. One GraphQL query for the pull request's dates, head branch and head
   repository.
3. `GET /repos/{owner}/{repo}/activity` of the head repository for the head
   branch, 100 entries a page, at most 10 pages. This log names every commit
   pushed to the branch, replaced ones included.
4. One GraphQL query per 20 heads for their `statusCheckRollup` in the base
   repository, stopping at the first head with a result, at most 100 heads.

`firstChecks` is `null` on GitHub when the head repository was deleted, when
GitHub answers 404 or 403 (not a rate limit) for the activity log, when the log
does not reach from the pull request's opening to its current head (such as
after a branch rename), when a commit is gone, or past either limit. GitHub
documents no token permission or retention for the activity log.

GitHub deletes checks and commit statuses by the repository's Actions retention
setting, at most 90 days on a public repository, and then answers as for a
commit that never had any. So a head without checks that was pushed more than 90
days ago gives `null`. Checks GitHub still holds are used however old. A
repository with a shorter retention can still be misread: Timber cannot see that
setting, and reports a later head's checks or `none` once an earlier head's
checks are deleted.

On Bitbucket Cloud, `createdAt` is `created_on`, and `mergedAt` is `closed_on`
of a merged pull request. The requests are:

1. The pull request lists of `__app-pr` for the one branch, without statuses.
2. `GET pullrequests/{id}` for the dates and the current head.
3. `GET pullrequests/{id}/activity`, 50 entries a page, at most 10 pages. Each
   update names the source commit at that time, in the source repository, so
   heads of a fork and replaced heads are included.
4. `GET commit/{hash}/statuses` for each head, oldest first, stopping at the
   first with statuses, at most 20 heads.

Reading a commit's statuses needs the `read:repository:bitbucket` scope, which
`__app-pr` does not. Without it, `firstChecks` is reported only when the
current head is the only one: Timber then reads
`GET pullrequests/{id}/statuses` and counts the entries that name that commit.
Otherwise it is `null`. A history costs about 4 requests plus one per head
read, against the limit of about 1,000 an hour that `__app-pr` shares.

`firstChecks` is also `null` on Bitbucket when a commit answers 404, when an
activity entry does not have the expected shape (Atlassian's API description
does not define it), when a status list has another page or an unreadable entry
and no failure, when no head has statuses and the activity does not name the
current head, or past either limit.

Atlassian documents no retention for build statuses. On the public repository
`atlassian/aws-s3-deploy`, two heads replaced by force pushes on 2025-01-31
still answered with their statuses on 2026-12-26, 23 months later. A head with no
statuses is believed for one year from its push; older than that it gives
`null`.

## Check logs for app consumers (experimental v1)

An app can send a failing check back to whoever opened the pull request with
the end of its log, using one hidden, read-only command run in any worktree of
the repository:

```sh
timber __app-pr log --url <check url> --json
```

`<check url>` is a `runs[].url` from `__app-pr`. Both options are required. A
missing or blank option, `--branch`, or `--url` with another action or none is a
usage error: exit 1, a message on stderr, and no record. A Timber older than
this command rejects it the same way, so an app should treat a missing record as
"not available". Otherwise Timber prints one JSON object plus newline to stdout
and exits 0 when the outcome is `found` or `none`, or 1 when it is `failed`. It
never prompts (run it with stdin closed), never writes files, never fetches or
changes a ref, and never acts on the pull request. Reading the login, every
request and the whole log download together stop after 15 seconds.

```ts
type CheckLogRecord = {
  schemaVersion: 1;
  url: string;                // as passed with --url
  outcome: "found" | "none" | "failed";
  reason: "offline" | "sign-in-needed" | "not-github" | "failed" | null; // non-null only when failed
  diagnostic: string | null;  // terminal-safe failure text, not a stable code; non-null only when failed
  log: string | null;         // non-null only when found; may be empty
  truncated: boolean;         // true when earlier lines were left out
};
```

- A log is read only for a GitHub Actions job link of the selected github.com
  repository: `https://github.com/<owner>/<repo>/actions/runs/<run>/job/<job>`.
  Owner and repository are compared without case; a query or fragment is
  ignored. The link must name the repository as the selected remote does, so a
  remote URL from before a rename gives `none`.
- `none` covers any other link (another repository, another app's check, a
  commit status), a job with no log yet or any more, and Bitbucket for now.
  Timber reads no login and contacts nothing for another link or on Bitbucket.
- `log` is whole lines joined with `\n`, at most 16 KiB of UTF-8. It ends at the
  last line that is an `##[error]` command, or at the end of the log when there
  is none. Timestamps are kept. Escape sequences and control characters are
  removed, and each tab becomes one space. A line is never cut: when the line
  the log has to end with is longer than 16 KiB, `log` is empty and `truncated`
  is true. Later lines, such as cleanup steps after the error, do not set
  `truncated`.
- Timber reads the job log endpoint and follows its one redirect to the download
  over `https`, without the token. The whole log is read to find the last error,
  so a very large log can run past the time limit and report `offline`.
- Failures use the reasons of `__app-pr`, as for comments. A repository that is
  missing or inaccessible is `failed`, not `none`; a refused download is
  `failed`, never `sign-in-needed`. Timber never retries on its own.
- The log is untrusted text from the host, and it may hold secrets. The only
  value Timber hides, as `[hidden]`, is the GitHub token it used for the call.
  Timber does not try to remove other secrets; the consumer must, before showing
  or sending the text. Do not render it as trusted markup or pass it to a shell.

## Reviewers for app consumers (experimental v1)

An app can suggest who to ask for a review of a worktree's pull request with one
hidden, read-only command run in any worktree of the repository:

```sh
timber __app-reviewers -- '/absolute/worktree path'
timber __app-reviewers feature/login
```

The argument is an absolute registered worktree path or an exact branch name
checked out in a worktree; there is no fuzzy matching and no chooser. Timber prints
one JSON object plus newline to stdout and exits 0 when the outcome is `found`, even
when lists are incomplete, or 1 when it is `failed`; the record is printed in both
cases. It never prompts (run it with stdin closed), never writes files, never fetches
or changes a ref, and never requests a reviewer. The network part, reading the login
and every request to the host together, stops after 10 seconds; lists read by then are
kept. Reading code owners from local Git is limited to 10 seconds of its own and is
not cut short by the network.

```ts
type ReviewersRecord = {
  schemaVersion: 1;
  repository: RepositoryIdentity | null; // null when discovery failed
  worktree: { path: string; branch: string | null; isPrimary: boolean } | null; // null when nothing matched
  pullRequestRepository: { host: "github" | "bitbucket"; owner: string; name: string } | null;
  outcome: "found" | "failed";
  reviewers: ReviewerCandidate[]; // marked ones first, then by name; empty when failed
  incomplete: IncompleteList[]; // empty when every list was read whole
  reason: "not-supported" | "failed" | null; // non-null only when failed
  diagnostic: string | null;  // terminal-safe failure text, not a stable code; non-null only when failed
};

type ReviewerCandidate = {
  kind: "user" | "team";      // always user on Bitbucket
  id: string;                 // exactly what timber pr --reviewer takes: GitHub login or "org/team-slug", Bitbucket account ID
  name: string;               // the id on GitHub; the display name, which is not unique, on Bitbucket
  codeOwner: boolean;         // GitHub: owns a file the branch changes; always false on Bitbucket
  defaultReviewer: boolean;   // Bitbucket: an effective default reviewer; always false on GitHub
};

type IncompleteList = {
  list: "collaborators" | "teams" | "code-owners" // GitHub
    | "members" | "default-reviewers"             // Bitbucket
    | "account";                                  // both: the signed-in user is unknown and may be listed
  reason: "offline" | "sign-in-needed" | "not-found" | "forbidden" | "no-base" | "failed";
  diagnostic: string;         // terminal-safe text, not a stable code
};
```

- When the worktree's saved base is a remote branch, the pull request repository is
  that remote's, which is the one `timber pr` opens against. With forks it can differ
  from the one `__app-pr` reads. Otherwise `timber pr` needs `--base`, and the
  repository is that of the configured `remote`, `origin`, or the only remote; pass a
  `--base <remote>/<branch>` on it. When no remote is selected, the saved base's remote
  is gone, or the remote is on neither github.com nor bitbucket.org, the outcome is
  `failed` with `not-supported`, and Timber reads no login and contacts nothing.
- GitHub lists every collaborator with write access, the repository's teams as
  `org/team-slug`, and code owners. Collaborators need a login with write access.
  Entries `--reviewer` cannot take, such as bots, are left out.
- Code owners come from local Git, so they are listed offline and without a login.
  Timber reads the first of `.github/CODEOWNERS`, `CODEOWNERS` and `docs/CODEOWNERS`
  in the saved base as last fetched, which is the file GitHub uses, and matches it
  against the files committed in the worktree since it left that base; a renamed file
  counts under both paths, and uncommitted changes do not count. The last matching line
  decides, lines GitHub considers invalid are skipped, and owners named by email or
  teams of another organization are left out, since neither can be requested. A code
  owner is listed whether or not they appear among the collaborators. Without a saved
  base the list is incomplete with `no-base`; with more than 3,000 changed files, a
  missing base branch, or a CODEOWNERS file over 3 MB or too large to match in time, it
  is incomplete with `failed`.
- Bitbucket lists the workspace members and the repository's effective default
  reviewers, including those from its project. Members need the token scope
  `read:workspace:bitbucket`; default reviewers need `read:pullrequest:bitbucket`.
  App accounts and inactive accounts are left out, and an account without an ID makes its list incomplete.
  CODEOWNERS is not read.
- The signed-in user is left out, also as a code owner or default reviewer. When the
  account cannot be read (on Bitbucket it needs `read:user:bitbucket`), `incomplete`
  has an `account` entry and the user may be listed. Teams the user belongs to stay.
- Each list is read on its own, at most 1,000 entries. One that cannot be read, or not
  whole, is named in `incomplete` with what was read of it kept, and the others stay
  listed. Reasons are as for linked issues; `forbidden` covers a login or token without
  the needed access. Timber never retries on its own.
- The login is the one `timber pr` uses. Tokens never appear in stdout, stderr or
  diagnostics, and neither does the text of a host's response.
- Names are text from the host. Display them as untrusted text; do not render them as
  trusted markup or pass them to a shell.

Requesting the reviewers is `timber pr --reviewer`. Suggestions from file history or
blame are not part of this interface.

## Reviews for app consumers (experimental v1)

An app can show a worktree's review, record the user's decisions and share them with
one hidden command run in any worktree of the repository. The storage, document and
merge rules are those of [`timber review`](cli-contract.md#review-reports-on-a-hidden-ref-277).

```sh
timber __app-review read -- '/absolute/worktree path'
timber __app-review sync -- feature/login
timber __app-review decide --finding push-moves-ref --pick retry --note 'Cheaper for now.' -- '/absolute/worktree path'
timber __app-review decide --question offline-mode --answer 'Keep it.' -- '/absolute/worktree path'
```

The operand is an absolute registered worktree path or an exact branch name checked
out in a worktree, as for `__app-reviewers`. Timber prints one JSON object plus
newline to stdout and exits 0 unless the outcome is `failed`, which exits 1; the
record is printed in both cases. An unknown action or option is a Commander usage
error: exit 1, a message on stderr, and no record. It never prompts (run it with
stdin closed).

- `read` uses no network and writes no ref: local decisions merged over the remote
  copy as last fetched. Call `sync` first to see what others published or decided.
- `decide` reads the login from the GitHub or Bitbucket API, fetches, records the
  decision on the local ref, then pushes. When the Git remote cannot be reached it
  is still `saved`, with `shared: false` and a warning; call `sync` later. Without
  the API nothing is saved.
- Read a shot's bytes with `git cat-file blob <commit>:rounds/<round>/shots/<name>`.
  `commit` may exist only as an object, not under any ref, when local and remote
  decisions differ.
- `sync` fetches, merges and pushes. A review deleted on the remote that this
  machine had fetched has its local refs deleted, with a warning, and nothing is
  pushed ([CLI contract](cli-contract.md#deciding-and-syncing)); `read` shows the
  last fetched copy until the next `sync`, and `decide` refuses.

```ts
type ReviewRecord = {
  schemaVersion: 1;
  action: "read" | "decide" | "sync";
  repository: RepositoryIdentity | null; // null when discovery failed
  worktree: { path: string; branch: string | null; isPrimary: boolean } | null;
  remote: string | null;        // the review remote; null until known
  ref: string | null;           // "refs/timber/reviews/<branch>"; null until known
  commit: string | null;        // the commit shown: local decisions merged over the remote copy; null when none
  outcome: "found" | "none" | "saved" | "synced" | "failed"; // read: found or none
  shared: boolean;              // the remote, as last fetched, holds every local decision
  round: number | null;         // the latest round; null when none is published
  rounds: number[];             // every round, ascending
  review: Review | null;        // the latest round's document; null when none or unreadable
  shots: string[];              // file names under rounds/<round>/shots/ of commit
  problem: string | null;       // why the latest round cannot be read
  decisions: DecisionsFile[];   // one per person, by login
  me: { login: string; name?: string } | null; // decide only
  warnings: string[];           // skipped files, offline notes; control characters escaped
  reason: "refused" | "offline" | "sign-in-needed" | "failed" | null; // non-null only when failed
  diagnostic: string | null;    // terminal-safe failure text, not a stable code
};

type DecisionsFile = {
  version: 1;
  login: string;                // GitHub login or Bitbucket account ID
  name?: string;                // Bitbucket display name
  picks: Record<string, string>;   // slug: "fix" | "leave" | "other" | alternative key
  notes: Record<string, string>;   // slug: note on the pick
  answers: Record<string, string>; // question slug: answer
  updated: Record<string, string>; // slug: when it last changed (ISO 8601, UTC)
  updatedAt: string;
  orphaned: string[];           // decided slugs the latest round no longer has
};
```

`Review` is the version 1 document, described by
[review-v1.schema.json](review/review-v1.schema.json). Fixtures, with paths and times
replaced by stand-ins: [read](review/app-review-read.json),
[decide](review/app-review-decide.json), [sync](review/app-review-sync.json) and a
[failure](review/app-review-failed.json). Tests check the records against them.

- `review.score.deductions[].finding` is optional: the slug of the finding in the same
  document that the deduction is for. Several deductions may name one finding. Without
  it, the deduction is for something else or was written before the field existed, so
  do not guess a finding. Deductions are not guaranteed to add up to 100 minus `value`.
- Timber 0.5.5 and older cannot read a round that has `finding`. `read` still answers
  `found` and exits 0, with `review: null`, a `problem` naming the unrecognized key and
  the same text in `warnings`; `decide` fails with `refused`
  ([CLI contract](cli-contract.md#the-document)).

- `refused`: nothing matched the operand, a detached HEAD, no review remote, no
  published review, a decision the latest round does not offer, or a round that
  cannot be read, or a remote on neither github.com nor bitbucket.org for
  `decide`. `offline`: the remote could not be reached, did not answer in time, or
  refused the push. `sign-in-needed`: Git needs a sign-in for the remote, or
  `decide` could not read the GitHub or Bitbucket login, which includes the API
  not answering. `failed`: anything else.
- Tokens never appear in stdout, stderr or diagnostics.
- Review and decision text is untrusted: anyone who can push to the remote can write
  it, and decisions files are not authenticated. Display it as text; never render it
  as trusted markup or pass it to a shell.

## Linked issues for app consumers (experimental v1)

An app can show the current state of the issue a worktree belongs to with one
hidden, read-only command run in any worktree of the repository:

```sh
timber __app-issue -- '/absolute/worktree path'
timber __app-issue feature/login
```

The argument is an absolute registered worktree path or an exact branch name
checked out in a worktree; there is no fuzzy matching and no chooser. The issue is
the [saved issue link](#issue-link) (`issue` in `ls --json`). Timber prints one
JSON object plus newline to stdout and exits 0 when the outcome is `found` or
`none`, or 1 when it is `failed`; the record is printed in both cases. It never
prompts (run it with stdin closed), never writes files, never fetches or changes
a ref, and never changes the issue. The network part, reading the login and the
tracker request together, stops after 15 seconds.

```ts
type IssueRecord = {
  schemaVersion: 1;
  repository: RepositoryIdentity | null; // null when discovery failed
  worktree: { path: string; branch: string | null; isPrimary: boolean } | null; // null when nothing matched
  outcome: "found" | "none" | "failed";
  issue: Issue | null;        // non-null only when found
  reason: "offline" | "sign-in-needed" | "not-found" | "forbidden" | "failed" | null; // non-null only when failed
  diagnostic: string | null;  // terminal-safe failure text, not a stable code; non-null only when failed
};

type Issue = {
  tracker: "github" | "jira" | "linear";
  key: string;                // as saved in the link: the GitHub number or the Jira/Linear key
  url: string;                // as saved in the link
  title: string;
  status: {
    name: string;             // the tracker's own name, such as "In Review"; GitHub reports "Open" or "Closed"
    category: "open" | "in-progress" | "closed";
  };
  assignee: string | null;    // display name; the login for GitHub; null when unassigned
};
```

- `none` means the worktree has no saved link, which is always so for the
  primary worktree. Timber then reads no login and contacts nothing.
- `category` comes from the tracker's own grouping. Jira: To Do is `open`, In
  Progress is `in-progress`, Done is `closed`. Linear: triage, backlog and
  unstarted are `open`, started is `in-progress`, completed, canceled and
  duplicate are `closed`. GitHub issues are only `open` or `closed`.
- A GitHub issue is read from the repository in its saved URL, not from the
  current remote. A Jira issue is read from the configured `[jira]` site, and
  only when the saved URL is on that same site. A Linear issue is read by key.
- `sign-in-needed` means no usable login, a rejected one, or, for Jira, no
  configured site. `offline` means the tracker could not be reached or did not
  answer within the time limit. `not-found` means the tracker has no such issue
  or hides it from this login, including a deleted Linear issue. `forbidden`
  means the login is known but may not read the issue. `failed` covers rate
  limits, redirects, invalid responses, an unreadable repository, a target that
  names no registered worktree, damaged link metadata (as `invalid` in
  `ls --json`), and a Jira link on a site other than the configured one.
  Retry on the next refresh; Timber never retries on its own.
- The login is the one `timber new` uses for that tracker: for GitHub,
  `GH_TOKEN` or `GITHUB_TOKEN` when set, otherwise the GitHub CLI login for
  github.com; for Jira, `JIRA_EMAIL` and `JIRA_API_TOKEN` when set, otherwise the
  saved pair for the site; for Linear, `LINEAR_API_KEY` when set, otherwise the
  saved key. The app never reads a login itself, and sign-in is not part of this
  interface. Tokens never appear in stdout, stderr or diagnostics.
- Titles, status names and assignee names are text from the tracker. Display
  them as untrusted text; do not render them as trusted markup or pass them to a
  shell.

Editing issues, transitions and comments are not part of this interface. To
list issues that are not linked, use [`__app-issues`](#issue-lists-for-app-consumers-experimental-v1).

### Issue details

An issue's details panel reads one issue by key, with its description, latest
comments, priority and the statuses it can move to:

```sh
timber __app-issue <key> --details [--tracker github|jira|linear]
```

`<key>` and `--tracker` are read as for
[`__app-issue-update`](#issue-updates-for-app-consumers-experimental-v1): a
GitHub issue number in the selected remote's repository (`12` or `#12`), or a
Jira or Linear key (any case); without `--tracker`, the repository's
`default_tracker`. Without `--details` the argument is a worktree, as above,
and `--tracker` is a usage error (exit 1, no record). Timber prints one JSON
object plus newline to stdout and exits 0 when the outcome is `found`, or 1
when it is `failed`; the record is printed in both cases. It never prompts
(run it with stdin closed), never writes files, never fetches or changes a
ref, and never writes to the tracker: every request is a read. The network
part, reading the login and every tracker request together, stops after 20
seconds.

```ts
type IssueDetailsRecord = {
  schemaVersion: 1;
  key: string;                 // the key as checked: a GitHub number without #, a Jira or Linear key in upper case
  tracker: "github" | "jira" | "linear" | null; // null when none was named or configured, or the name is unknown
  outcome: "found" | "failed";
  issue: IssueDetails | null;  // non-null only when found
  reason: "offline" | "sign-in-needed" | "not-configured" | "not-found" | "forbidden" | "failed" | null;
  diagnostic: string | null;   // terminal-safe failure text, not a stable code; non-null only when failed
};

type IssueDetails = Issue & {  // Issue as above; url is the tracker's address for the issue
  description: string | null;  // Markdown; null when empty
  projectStatus: string | null; // GitHub: the Status option of the issue's item on [github].project; else null
  priority: { name: string } | null;
  milestone: null;             // always null for now
  allowedStatuses: { name: string; category: "open" | "in-progress" | "closed" }[];
  comments: {
    id: string;
    author: { id: string; name: string } | null; // null for a deleted account or an integration
    createdAt: string | null;  // ISO 8601 in UTC; null when unreadable
    body: string;              // Markdown
  }[];                         // the latest 50, oldest first
  moreComments: boolean;       // true when the issue has older comments than those listed
};
```

- **Description and comments.** GitHub and Linear text is their own
  Markdown. Jira rich text (ADF) is converted to Markdown: paragraphs (a single
  line break is a hard break), headings, bullet, numbered and task lists, code
  blocks, quotes and panels (as quotes), rules, tables, bold, italic,
  strikethrough, inline code and http or https links. Mentions, emoji, cards,
  dates and statuses become their text, and an attachment becomes
  `(attachment)` or `(attachment: <name>)`. A node Timber does not know keeps
  the text inside it. Jira text that looks like Markdown is escaped with a
  backslash, which the [Markdown to ADF](#issue-updates-for-app-consumers-experimental-v1)
  conversion reads back as plain text. Authors are the GitHub login with the
  profile name (or the login again), the Jira account ID and display name, or
  the Linear user ID and display name.
- **Priority.** Jira's priority name; Linear's priority label (none for "No
  priority"); on GitHub the value of a single select or text field named
  Priority on `[github].project` for the issue's item there. Null without a
  value, a field, or a project.
- **Allowed statuses.** Each name once. Jira: the target status of each
  workflow transition the issue offers now, in Jira's order, which can include
  the current status when the workflow allows it; the category comes from the
  status category. Linear: every workflow state of the issue's team in board
  order (triage, backlog, unstarted, started, completed, canceled, duplicate,
  then position), with the categories of [`__app-issue`](#linked-issues-for-app-consumers-experimental-v1).
  GitHub with `[github].project`: the options of its Status field in board
  order. GitHub has no categories for them, so the first option is `open`, the
  last `closed` and any between `in-progress`. GitHub without a project: `Open`
  (`open`) and `Closed` (`closed`). Names are spelled as
  `__app-issue-update --status` matches them. That command moves backward only
  with `--any-direction`, and on GitHub only through a project's Status: `Open`
  and `Closed` there are for display.
- `not-configured` means no tracker was named or configured, or the project
  at `[github].project` has no single select field named Status. A Jira
  repository without `[jira]` is `sign-in-needed`, as for `__app-issue`.
  Reading the board needs the `read:project` scope; without it the reason is
  `forbidden`. A GitHub number that names a pull request is `not-found`. Other
  reasons mean what they mean for `__app-issue`, and `failed` also covers an
  unknown tracker and a key that is not one for the tracker, which are refused
  before any login is read or tracker contacted.
- Titles, descriptions, comments, names and statuses are text from the
  tracker. Display them as untrusted text: render the Markdown without raw
  HTML, and never pass any of it to a shell.
- Tested by hand against real GitHub (with and without a Projects board),
  Jira and Linear issues. No real issue had more than 50 comments, and the
  Linear issues read had none. Linear does not document which way its comment
  order runs, so Timber reads both ends of the list and keeps the latest.

## Issue lists for app consumers (experimental v1)

`timber __app-issues` lists issues from one tracker for an issues board or for
suggestions while typing a worktree name. It uses Timber's own tracker login,
so the app never holds a token.

```sh
timber __app-issues sprint   [--tracker github|jira|linear] [--assigned] [--board-filter <id>]... [--filter <id>]... [--milestone <id>|none]
timber __app-issues assigned [--tracker github|jira|linear] [--limit <1-100>] [--board-filter <id>]... [--filter <id>]... [--milestone <id>|none]
timber __app-issues open     [--tracker github|jira|linear] [--limit <1-100>] [--label <name>] [--status <name>] [--board-filter <id>]... [--filter <id>]... [--milestone <id>|none]
timber __app-issues search    --tracker github|jira|linear  [--limit <1-100>] -- '<text>'
timber __app-issues board-filters [--tracker jira]
timber __app-issues filters  [--tracker jira]
timber __app-issues people   [--tracker github|jira|linear]
timber __app-issues milestones [--tracker github|jira|linear]
```

Every query that lists issues also takes `--person-field <name>`, up to five
times; see [Person fields](#person-fields). Every query that lists issues also
takes `--unblocked`, which leaves out blocked issues; see
[Blocked issues](#blocked-issues). `board-filters` lists the custom filters of
`[jira].board`, not issues, and takes neither; `--board-filter` narrows
`sprint`, `assigned` and `open` with them. See
[Board custom filters](#board-custom-filters). `filters` lists the saved Jira
filters the login can see, not issues, and takes none of those options either;
`--filter` narrows `sprint`, `assigned` and `open` with them. See
[Saved Jira filters](#saved-jira-filters). `people` lists the people an
issue can be assigned to, not issues, and takes none of those options; see
[Assignable people](#assignable-people). `milestones` lists the open
milestones, not issues, and takes none of them either; `--milestone` narrows
`sprint`, `assigned` and `open` to one of them. See [Milestones](#milestones).

Without `--tracker`, `sprint`, `assigned`, `open`, `board-filters`, `filters`, `people` and `milestones` use
the repository's `default_tracker`. `search` always names its tracker, so it does not depend on
the default. The search text is one argument of at most 200 characters, after
`--`. `--limit` defaults to 50, or 10 for `search`; a sprint is listed whole, up to
500 issues, and the `board-filters` list is whole too. `people` reads up to
the limit each tracker allows and sets `truncated` when the list is cut off. `--assigned` limits `sprint`
to the issues assigned to the signed-in account; see
[My issues in the sprint](#my-issues-in-the-sprint).
`--label` limits `open` to the issues carrying one label; see
[Open issues with a label](#open-issues-with-a-label). `--status` limits `open`
to the issues in one status or board column; see
[Open issues in a status](#open-issues-in-a-status).
Timber prints one JSON object plus newline to stdout and exits 0 when the outcome is `found` or `none`, or 1 when it is `failed`; the record is
printed in both cases. It never prompts (run it with stdin closed), never writes
files, never fetches or changes a ref, and never changes an issue. The network
part, reading the login and every tracker request together, stops after 15
seconds.

```ts
type IssueListRecord = {
  schemaVersion: 1;
  repository: RepositoryIdentity | null; // null when discovery failed
  query: "sprint" | "assigned" | "open" | "search" | "board-filters" | "filters" | "people" | "milestones" | null; // null for an unknown query
  tracker: "github" | "jira" | "linear" | null; // null when none was named or configured
  outcome: "found" | "none" | "failed";
  sprint: {                    // non-null only for a found sprint
    name: string | null;       // the sprint, iteration, milestone or cycle; null for sprint_jql
    source: "jira-board" | "jira-jql" | "github-iteration" | "github-milestone" | "linear-cycle";
  } | null;
  boardFilters: BoardFilter[]; // a found board-filters list: every one; a found list with --board-filter: those applied; else []
  filters: SavedFilter[] | AppliedFilter[]; // a found filters list: SavedFilter[]; a found list with --filter: AppliedFilter[], those applied; else []
  people: Person[];            // a found people list: who an issue can be assigned to; else []
  milestones: Milestone[];     // a found milestones list: the open milestones; else []
  issues: ListedIssue[];       // empty unless found
  truncated: boolean;          // the tracker had more matching issues, people or saved filters than the record holds
  unblockedPartial: boolean;   // --unblocked kept issues whose blocked is null; false without --unblocked
  reason: "offline" | "sign-in-needed" | "not-configured" | "not-found" | "forbidden" | "failed" | null;
  diagnostic: string | null;   // terminal-safe failure text, not a stable code; non-null only when failed
};

type ListedIssue = Issue & {   // Issue as in __app-issue
  worktree: { path: string; branch: string | null } | null; // the worktree linked to this issue, if any
  pullRequests: LinkedPullRequest[] | null; // open pull requests the tracker links to it; null when they could not be read
  assignedToMe: boolean | null; // assigned to the signed-in account; false when unassigned; null when unknown
  branch: string | null;       // the branch timber new would generate for it; null when it cannot say
  labels: string[] | null;     // the tracker's label names; [] when it has none; null when they could not be read
  projectStatus: string | null; // GitHub: the Status option of the issue's [github].project item; null when none, unreadable or without a project
  personFields: Record<string, PersonField | null>; // one entry per --person-field name; {} without the option
  blockedBy: Blocker[] | null; // open issues the tracker links as blocking it; [] when none; null when the links could not be read
  blocked: boolean | null;     // an open blocker or a "blocked" label; null when that cannot be told
  milestone: IssueMilestone | null; // GitHub milestone, Jira fix version or Linear project; null when none or unreadable
  priority: { name: string } | null; // as in __app-issue --details; null when none, unreadable, or GitHub without a project
};

type IssueMilestone = {
  id: string;                  // a GitHub milestone number, a Jira version ID or a Linear project ID; pass it to --milestone
  name: string;
};

type Milestone = IssueMilestone & {
  dueOn: string | null;        // YYYY-MM-DD; null when no due date is set
  openIssues: number | null;   // the tracker's count of open issues in it; null when it could not be read
};

type BoardFilter = {
  id: string;                  // Jira's custom filter ID, a whole number as text; pass it to --board-filter
  name: string;
  description: string | null;  // null when the filter has none or it is blank
};

type AppliedFilter = {
  id: string;                  // Jira's saved filter ID, a whole number as text; pass it to --filter
  name: string;
};

type SavedFilter = AppliedFilter & {
  owner: string | null;        // the owner's display name, or account ID where the name is blank; null when Jira did not say
  mine: boolean;               // the signed-in login owns it
  starred: boolean;            // the signed-in login starred it
};

type Person = {
  id: string;                  // a GitHub login, a Jira account ID or a Linear user ID: what the tracker assigns by
  name: string;                // the display name; the login on GitHub; the ID where the tracker gives a blank name
  me: boolean | null;          // the signed-in account; null when that account could not be read
};

type Blocker = {
  key: string;                 // a GitHub number without #, or a Jira or Linear key
  title: string;
  url: string;                 // on GitHub, says which repository holds the blocker
};

type PersonField = {
  me: boolean | null;          // the signed-in account is among names; false when empty; null when unknown
  names: string[];             // display names, or account IDs where a name is blank; [] when the field is empty
};

type LinkedPullRequest = {
  number: number;
  url: string;
  branch: string;              // the pull request's head branch
  fromFork: boolean | null;    // head is in another repository; null when the tracker cannot tell
  draft: boolean | null;       // null when the tracker cannot tell
};
```

`pullRequests` is an additive v1 field: `schemaVersion` stays 1, and a
consumer written before it ignores it like any other additional field. A
consumer that reads it must accept a record without it from an older Timber
and treat that like `null`. `assignedToMe`, `branch`, `labels`, `projectStatus`,
`personFields`, `blockedBy`, `blocked`, `milestone`, `priority` and the record's `unblockedPartial`,
`boardFilters`, `filters`, `people` and `milestones` are additive in the same way; a newer Timber always sets
`projectStatus`, `personFields`, `unblockedPartial`, `boardFilters`, `filters`, `people`, `milestone`, `priority` and
`milestones`, as `null`, `{}`, `false`, `[]`, `[]`, `[]`, `null`, `null` and `[]` when they do not apply. A consumer must
treat a missing `blocked` as unknown (`null`), and a missing `milestone` or
`priority` as unknown too, not as "no milestone" or "no priority".

The saved filter lists `filters` and `filter <id>`, with `filter --sprint` and
the record's `filter` and `filters` fields, were removed in favour of
[Board custom filters](#board-custom-filters). That is a breaking change inside
experimental v1, and `schemaVersion` stays 1: `filter <id>` gets the
unknown-query record (`query: null`, `reason: "failed"`), and `--sprint` is
rejected as an unknown option, with no record. `filters` came back later with a
new shape; see [Saved Jira filters](#saved-jira-filters) for what each Timber
answers.

`labels` holds the issue's label names as the tracker spells them, in the
tracker's order, for every list. It is `null` when Timber could not read them:
the tracker left them out or sent them in a shape Timber does not know, or the
issue has more labels than Timber reads (20 on a GitHub project item and on
Linear; GitHub REST lists and Jira return them all). That never fails the list.

`branch` is the name `timber new <tracker>:<key>` would generate for the issue
with the repository's current settings and the listed title:
`<canonical-ID>-<title-slug>`, such as `GH-12-fix-login` or `ENG-42-fix-login`,
cut to `max_generated_branch_name_length` (120 when unset). Timber computes it
with the same code `new` uses, offline, so it adds no tracker request. A title
with no ASCII letters or digits, even after accents are removed, gives `<canonical-ID>-issue`, as in `new`. It is
`null` when `new` could not use a generated name without asking:

- a configured `max_generated_branch_name_length` shortened the name, so `new`
  offers to confirm it (a run without a terminal would take the shortened
  name; the record does not depend on how the app runs `new`). The default
  120 character cut never asks, so that name is reported;
- `new` would refuse to generate one, for example for a blank title, or a key
  too long for the configured length;
- on GitHub, the issue's `url` names another repository than the selected
  remote, or the selected remote cannot be read as a github.com repository.
  A project iteration can hold issues from other repositories, and a renamed
  repository's issues carry the new name while the remote may keep the old
  one. The name predicts `timber new github:<n>` without `--remote`, which
  looks the number up in the selected remote's repository.

`branch` is a prediction, not a promise. The title or settings may change
before `new` runs, and `new` still applies its checks when it creates the
branch: an existing local or remote branch of that name (also when `worktree`
is set), and a closed or done issue, which `new` refuses without `-c` although
sprint and search lists can hold one. To keep the shown name, pass it to `new`
with `--branch`; to let Timber generate it again, leave `--branch` out.

`assignedToMe` tells the app whether `timber new --assign` would write nothing
(`true`), assign (`false` with `assignee` null) or need `--reassign` (`false`
with an `assignee`). Every issue in an `assigned` list or a `sprint --assigned`
list is `true`, and the account is not read again after the list. Otherwise
Timber compares the issue's assignees with the signed-in account: the GitHub
login without case, read with `GET /user`; the Jira account ID, read with
`GET /rest/api/3/myself`; Linear's own `isMe`. The account is read once, after
the list, and only when some listed issue has an assignee. It is `null` when the
account or an issue's assignees cannot be read, for example a Jira scoped token
that may not read `/myself`; that never fails the list. On GitHub, `assignee` is
the first assignee only, and an issue whose list GitHub did not return is `null`.

`priority` has the meaning of [Issue details](#issue-details): Jira's priority
name; Linear's priority label, `null` for "No priority"; on GitHub the value of
a single select or text field named Priority on the issue's item on
`[github].project`, `null` without a project, off the project, or without a
value. It never costs a request per issue. Jira and Linear read it with the
list's own search. GitHub lists read from the project (`sprint` with an
iteration, `open --status`) read it with each item; other GitHub lists read it
in the same query as `pullRequests` and `blockedBy`, so like them it is `null`
when that query fails or runs out of time. A GitHub login that cannot read
Projects (no `read:project` scope) gets `null` priorities while
`pullRequests` and `blockedBy` are still read, at the cost of one more query
per batch of issues. `priority` is `null` too when the value is unreadable.

`projectStatus` has the meaning it has in [Issue details](#issue-details): on
GitHub the `Status` option of the issue's item on `[github].project`, on every
list that holds issues. It is `null` without a project, off the project, without
a Status, on a project with no single select field named `Status`, and always
on Jira and Linear, where `status.name` is the column. A milestone `sprint` is
read only without `[github].project`, so its `projectStatus` is always `null`.
GitHub lists read it where they read `priority`, so it costs no request of its
own, and the rules above for `priority` apply: `null` when the `pullRequests`
query fails or runs out of time, and for a login that cannot read Projects. An
older Timber fills it only on lists read from the project (`sprint` with an
iteration, `open --status`), so `null` does not prove an issue has no Status.

Each list reads:

| Query | GitHub | Jira | Linear |
| --- | --- | --- | --- |
| `sprint` | The current iteration of `[github].project`, or open issues in the open milestone `[github].milestone` | The active sprints of `[jira].board`, or the issues `[jira].sprint_jql` matches | The active cycle of `[linear].team` |
| `sprint --assigned` | The same iteration or milestone, keeping only issues the login is assigned to | The same sprint query with `assignee = currentUser()` added | The same cycle, keeping only issues assigned to the viewer |
| `assigned` | Open issues in the selected remote's repository assigned to the login, recently updated first | Issues assigned to the login and not done, in `[jira].project` when set, recently updated first | Issues assigned to the login and not closed, in `[linear].team` when set, recently updated first |
| `open` | Open issues in the selected remote's repository, newest first | Issues in `[jira].project` that are not done, newest first | Issues in `[linear].team` that are not closed, newest first |
| `open --label` | The same, keeping issues GitHub's `labels` filter matches | The same query with `labels = "<name>"` added | The same, keeping issues with a label of that name |
| `open --status` | Open issues of the selected remote's repository whose `[github].project` item has that Status, newest first | The same query with `status = "<name>"` added | The same, keeping issues whose workflow state has that name |
| `board-filters` | `not-configured` | The custom filters of `[jira].board`, in board order | `not-configured` |
| `filters` | `not-configured` | The saved filters the login can see: starred, owned, then shared | `not-configured` |
| `people` | The selected remote repository's assignees | The users Jira allows as assignees in `[jira].project` | The members of `[linear].team` |
| `milestones` | The selected remote repository's open milestones | The unreleased versions of `[jira].project` | The open projects of `[linear].team` |
| `sprint`, `assigned` or `open` with `--milestone` | The same list, keeping issues in that milestone, or without one for `none` | The same query with `fixVersion = <id>` or `fixVersion is EMPTY` added | The same list, keeping issues in that project, or without one |
| `sprint`, `assigned` or `open` with `--board-filter` | `not-configured` | The issues of `[jira].board` matching every ticked filter and the list's own part | `not-configured` |
| `sprint`, `assigned` or `open` with `--filter` | `not-configured` | The same query with `(filter = <id>)` added for each saved filter | `not-configured` |
| `search` | Issue `12` in any state for `12` or `#12`, then open issues whose number starts with `12`, then open issues whose titles contain every word, also as part of a word | Jira's issue picker, which matches key prefixes such as `ENG-4` and title words; an exact key comes first | The exact key, then Linear's issue search |

Settings live in the repository's `.timber.toml`, beside the existing `[jira]`
site:

```toml
[jira]
site_url = "https://example.atlassian.net"
board = 12          # a Scrum board; or sprint_jql = "...", not both
project = "ENG"     # needed for open; narrows assigned and search

[github]
project = "my-org/5"   # "<owner>/<number>" of a Projects board with an iteration field
milestone = "v1.2"     # used for sprint only when project is unset

[linear]
team = "ENG"           # needed for sprint and open; narrows assigned and search
```

- `none` means the sprint is configured but nothing is current: no active Jira
  sprint, no GitHub iteration whose dates include today, or no active Linear
  cycle. Show it as "no current sprint". For `open --label`, `none` instead
  means no open issue carries the label; see
  [Open issues with a label](#open-issues-with-a-label).
- `not-configured` means a setting the list needs is missing, there is no
  tracker to use, a Jira board does not use sprints, a GitHub project has
  no iteration field, or, for `open --status` on GitHub, `[github].project` is
  unset or its project has no single select field named `Status`. It also means
  `board-filters` or `--board-filter` on GitHub or Linear, which have no board
  custom filters Timber reads, or without `[jira].board`, `filters` or
  `--filter` on GitHub or Linear, which have no saved filters Timber reads,
  and `people` and
  `milestones` on Jira without `[jira].project` or on Linear without
  `[linear].team`. Timber reads no login and contacts nothing when a
  setting is missing. Hide the list or show a quiet reason.
- `not-found` means the configured board, project, milestone or team does not
  exist or is hidden from this login, that the tracker does not know the
  `--status` name, see [Open issues in a status](#open-issues-in-a-status),
  that `[jira].board` has no custom filter with a `--board-filter` ID, that
  Jira has no saved filter with a `--filter` ID or does not share it with the
  login, or that
  the tracker refused a `--milestone` ID it does not know; see
  [Milestones](#milestones).
- `sign-in-needed`, `offline`, `forbidden` and `failed` mean what they mean for
  `__app-issue`, with the same logins. A GitHub project also needs
  the `read:project` scope; without it the reason is `forbidden`. `failed`
  also covers invalid input, such as an unknown query or tracker, a bad
  `--limit`, text for a list other than `search`, `--assigned`
  with a list other than `sprint`, `--label` with a list other
  than `open`, an empty
  `--label`, one of only spaces, one longer than 100 characters or holding a
  control character or line break, a GitHub `--label` holding a comma, the
  same checks on `--status` and each `--person-field`, `--status` with a list
  other than `open`, more than five `--person-field` options, and a GitHub
  list whose selected remote is not on github.com. For board custom filters it
  covers a `--board-filter` ID that is not a whole number from 1 to 18 digits,
  more than 20 `--board-filter` options, `--board-filter` with `search` or
  `board-filters`, and any of `--limit`, `--assigned`, `--label`, `--status`,
  `--person-field` and `--unblocked` with `board-filters`. For saved filters it
  covers a `--filter` ID of the wrong shape, more than 20 `--filter` options,
  `--filter` with `search`, `board-filters`, `filters`, `people` or
  `milestones`, and any issue list option with `filters`. For `people` it
  covers text and any of `--limit`, `--assigned`, `--label`, `--status`,
  `--person-field`, `--unblocked`, `--board-filter` and `--milestone`, and
  `milestones` refuses the same. For milestones it also covers `--milestone`
  with `search`, and an ID in the wrong shape for the tracker.
- `worktree` is set when a registered worktree's saved issue link names the
  same issue: the same repository and number for GitHub, the same site and key
  for Jira, the same key for Linear. Invalid or stale links count as no link.
- `pullRequests` lists only open pull requests, and only those the tracker
  itself links to the issue. Timber never guesses a link from a branch name.
  - GitHub: pull requests that close the issue or were linked in its
    Development section, from any repository. One query per 100 issues.
  - Jira: pull requests in the issue's development panel with status `OPEN`,
    from every source connected to the site. A search finds the issues Jira
    says have an open pull request; only their panels are read, ten at a
    time. The panel has no draft flag, so `draft` is null. `fromFork`
    compares the source and destination repositories and is null when either
    is missing. This uses Jira's development information API, which Atlassian
    does not document for public use. It has been tested with Bitbucket
    Cloud; other sources such as GitHub for Jira are untested.
  - Linear: GitHub pull requests that Linear's GitHub integration attached
    to the issue and that are not merged or closed. One query per 100
    issues. Linear does not record the head repository, so `fromFork` is
    null. GitLab merge requests are not listed. Without the integration,
    every issue has `[]`.
- Reading links never fails the list and never sets `reason` or `diagnostic`.
  `pullRequests` is null for an issue whose links could not be read: its own
  read failed, the whole read failed, or the 15 second limit ran out before
  its links were read. Links read before a failure or the limit are kept.
  `[]` means the tracker answered and links no open pull request.
- Pull request branches and addresses are untrusted text from the tracker.
  Pass a branch to Timber or Git as one argument, never through a shell.
- GitHub lists skip pull requests. A GitHub project can hold issues from
  several repositories; each issue's `url` says which.
- A GitHub search reads the 300 most recently updated open issues of the
  selected remote's repository and matches them locally, so it never uses the
  rate-limited Search API. `truncated` is true when the repository has more
  open issues than that, since older ones were not searched.
- Typed search text is matched as text, never as tracker query syntax. Quotes,
  colons, brackets and `#` are ignored when matching words.
- Linear lists are implemented against Linear's published schema but have not
  yet been tested against a real Linear workspace; treat them as unverified.
- Titles, status names, assignee names, label names, and custom filter names
  and descriptions are untrusted text from the tracker, as in `__app-issue`.

### My issues in the sprint

`timber __app-issues sprint --assigned` lists the current sprint's issues that
are assigned to the signed-in account. Issues in every status the sprint lists
are kept, and other people's issues never count toward the 500 issue cap:

- Jira: `assignee = currentUser()` is added to the active-sprint query of
  `[jira].board`, or to `[jira].sprint_jql`. A saved query is wrapped in
  parentheses and keeps its own `ORDER BY` clause last.
- GitHub: an iteration keeps the items whose assignees include the login,
  compared without case. Timber filters the project's items itself, so on a
  project of more than 2000 items `truncated` can be true, as for `sprint`. A milestone asks GitHub for the login's issues in it.
  Like `sprint`, a milestone lists open issues only, so `--assigned` is
  always a subset of `sprint`.
- Linear: the active cycle is filtered to issues assigned to the viewer.

The record has the same shape as for `sprint`: `query` is `"sprint"`,
`sprint` names the sprint as before, and `issues` holds only the assigned
issues. `none`, `not-configured` and the failure reasons mean the same as for
`sprint`; on GitHub the login is read only after a current iteration or the
milestone is found. When GitHub cannot say who the login is, the list fails
rather than listing everyone's issues. A Timber older than this option rejects
`--assigned` as an unknown option: it exits 1 and prints no record, so an app
should treat a missing record as "not supported" and fall back.

### Open issues with a label

`timber __app-issues open --label <name>` lists the open issues that carry one
label, for example the issues someone tagged for a bot. One label per call;
when `--label` is given more than once, the last one counts, as for `--tracker`
and `--limit`. The name is one argument of 1 to 100 characters (Unicode code
points), not only spaces, with no control characters (Unicode `Cc`) or line
and paragraph separators. It is passed as given, never trimmed, and checked
before any login is read or tracker contacted. `--label` with
`sprint`, `assigned` or `search` is a usage error (`failed`, as above).

The list is the `open` list with the label added, with the same settings,
`--limit` (default 50), order (newest first) and `truncated` rule:

- GitHub: the issues API's `labels` filter on the selected remote's repository.
  GitHub matches the name without case. It reads a comma as a list of labels
  that must all be present, so a name holding a comma is refused (`failed`)
  instead of being split.
- Jira: `labels = "<name>"` added to the open query of `[jira].project`, as one
  JQL string with `\` and `"` escaped by a backslash, so a name holding quotes
  or JQL syntax cannot change the query. Jira's JQL matches labels without
  case, although it stores labels that differ only in case as different
  labels, so both are listed (Atlassian's issue JRACLOUD-41181). This has not
  been tested against a real Jira site. When Jira rejects the query and its
  error names the `labels` field, as for a label value it does not know, the
  outcome is `none`; Jira's text is only matched, never shown. Any other
  rejection fails as `open` does.
- Linear: issues in `[linear].team` that are not closed and have a label whose
  name equals the given one without case (`eqIgnoreCase`). The name is sent as
  a GraphQL variable. Like the other Linear lists, this is unverified against
  a real workspace.

When no open issue carries the label, the outcome is `none` with no issues:
a label the tracker does not know and a known label no open issue carries look
the same, since Jira labels exist only on issues. A labelled list never returns
`found` with no issues, except when `truncated` is true: GitHub pages can hold
only pull requests, so Timber cannot tell that no issue has the label. Other
reasons mean what they mean for `open`. Each issue's `labels` shows the
tracker's own spelling, which can differ in case from the name asked for.

A Timber older than this option rejects `--label` as an unknown option: it
exits 1 and prints no record, so an app should treat a missing record as "not
supported" and fall back, as for `--assigned`.

### Open issues in a status

`timber __app-issues open --status <name>` lists the open issues in one status,
the board column a bot can watch, such as `Ready for dev`. The name follows the
rules for `--label`: one argument of 1 to 100 characters, not only spaces, no
control characters or line breaks, never trimmed, checked before any login is
read or tracker contacted; the last one counts when given twice. `--status`
with `sprint`, `assigned` or `search` is a usage error (`failed`). It combines
with `--label`: both must match.

The list is the `open` list with the status added, with the same settings,
`--limit` (default 50) and `truncated` rule. Since `open` lists issues that are
not done, a status in Jira's done category or a closed Linear state lists
nothing.

- Jira: `status = "<name>"` added to the open query of `[jira].project`, escaped
  as for `--label`, so a name holding quotes or JQL syntax cannot change the
  query. Jira is expected to match status names without case; this has not
  been tested against a real Jira site. When Jira rejects the query
  and its error names the `status` field, as for a status the site does not
  have, the reason is `not-found`; this is checked before the label rule, and
  Jira's text is only matched, never shown. Jira words that error in the
  login's language, so outside English it is `failed` instead. A status the
  site has but no open issue of the project is in gives `none`.
- GitHub: the Status column of the project in `[github].project`, the same
  project `sprint` reads. Without `[github].project` the reason is
  `not-configured`, with no login read and nothing contacted. The project must
  have a single select field named `Status` (GitHub's default), or the reason
  is `not-configured`; a name none of its options has, compared without case,
  is `not-found`. Timber does not pass the name into GitHub's item search syntax; it reads
  up to 2000 items (20 pages of 100) and keeps open issues of the selected
  remote's repository whose Status matches without case; `truncated` is true
  when the project has more items. Issues come newest first, by number. With
  `--label`, an issue's labels must hold the name, compared without case; an
  issue with more than 100 labels is left out. Issues from other repositories
  on the project are left out, as for `open`; after a repository rename, the
  project's addresses may name the new repository while the remote keeps the
  old one, which lists nothing.
- Linear: issues in `[linear].team` that are not closed, whose workflow state
  name equals the given one without case (`eqIgnoreCase`), sent as a GraphQL
  variable. The same request asks whether the team has a state of that name;
  when it has none, the reason is `not-found`. Unverified against a real
  workspace, like the other Linear lists.

When no open issue is in the status, the outcome is `none`, with the same
`truncated` exception as for `--label`. On GitHub, each issue's
`projectStatus` holds the option as the project spells it, which can differ in
case from the name asked for. Other GitHub lists set `projectStatus` too; see
[Issue lists](#issue-lists-for-app-consumers-experimental-v1).

A Timber older than this option rejects `--status` as an unknown option, as
for `--label`.

### Board custom filters

A Jira board's custom filters (Jira's quick filters), such as "To Do", "In
Progress" or "Needs my attention", are the toggles above the board.
`timber __app-issues board-filters` lists those of `[jira].board`, so an app can
offer them, and `--board-filter <id>` narrows `sprint`, `assigned` and `open` to
the board's issues that match the ticked ones. Both are Jira only: on GitHub
and Linear, and without `[jira].board`, the reason is `not-configured`, with no
login read and nothing contacted.

`board-filters` reads `GET /rest/agile/1.0/board/<board>/quickfilter` page by
page until Jira says it is done (at most 20 pages), and lists every filter once
in `boardFilters`, in board order (Jira's `position`), as `{ id, name,
description }`. The list is whole, so `truncated` is false; `issues` is empty
and `sprint` is null. A board without custom filters is `found` with
`boardFilters: []`. A login that may not read the board is `sign-in-needed` or
`forbidden`, as Jira answers 401 or 403; a board that does not exist or is
hidden is `not-found`. `board-filters` takes no text, and refuses `--limit`,
`--assigned`, `--label`, `--status`, `--person-field`, `--unblocked` and
`--board-filter`.

`--board-filter <id>` takes an ID from `board-filters`. It can be given up to 20
times, counted as given; a repeated ID is applied once. With one or more,
Timber first reads the board's custom filters, as `board-filters` does, so an
ID the board does not have is `not-found` even when no sprint is active. It
then lists through `GET /rest/agile/1.0/board/<board>/issue`, so only the
board's issues show, paging by offset. Its `jql` is each ticked filter's query
in parentheses, without any `ORDER BY` of its own and in board order, joined
with `AND`, followed by the list's own part:

| Query | The list's own part |
| --- | --- |
| `sprint` | `sprint in (<active sprint IDs of [jira].board>) ORDER BY Rank ASC`, with `AND assignee = currentUser()` before the order for `--assigned` |
| `assigned` | `assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC` |
| `open` | `labels = "<name>"` and `status = "<name>"` for `--label` and `--status`, then `statusCategory != Done ORDER BY created DESC` |

For example `open --board-filter 1 --board-filter 2` reads
`(<filter 1>) AND (<filter 2>) AND statusCategory != Done ORDER BY created
DESC`. A filter with an empty query adds nothing. The board takes the place of
`[jira].project`: it is not added, and `open` with `--board-filter` does not
need it. The record's `boardFilters` names the applied filters, in board order,
on a `found` list; it is `[]` when the outcome is `none` or `failed`. The list
is otherwise read like the same list without the option: a sprint is whole up
to 500 issues, and `none` when the board has no active sprint; `assigned` and
`open` take `--limit`. Without `--board-filter`, every list reads as before and
`boardFilters` is `[]`.

When Jira rejects the combined query (400), the reason is `failed`, and Jira's
text is never shown. As for `open` alone, a rejection Timber reads as naming
the `--status` value is `not-found`, and one naming the `--label` value lists
no issues; a ticked filter whose own query names an unknown status or label
can be read the same way, so the `not-found` diagnostic names both. A board's
issue list leaves out epics on a Scrum board, and issues whose status is not
mapped to a board column, as Jira's board does, so a list with
`--board-filter` can hold fewer issues than the same list without it would
even with a filter that matches everything.

These lists use Jira Cloud's REST API, as every Timber Jira list does; Timber
only accepts an Atlassian Cloud site (`*.atlassian.net`), so Jira Data Center
is not supported. They have been tested against Atlassian's documented
response shapes, not against a real Jira site.

A record with `query: null` and `reason: "failed"` for `board-filters` means
the Timber is older than these lists; an app should hide its custom filter
choice then. A Timber older than `--board-filter` rejects it as an unknown
option, with no record.

### Saved Jira filters

A Jira saved filter, such as "Needs my attention", is a named query kept in
Jira. Unlike a board custom filter it belongs to no board: it is owned by one
person and can be shared with a project, a group or everyone signed in to the
site. A team-managed board has no custom filters Timber can read, so saved
filters are where such a team keeps them.
`timber __app-issues filters` lists those the login can see, so an app can offer
them, and `--filter <id>` narrows `sprint`, `assigned` and `open` to the issues
that match them. Both are Jira only: on GitHub and Linear the reason is
`not-configured`, with no login read and nothing contacted. Neither needs
`[jira].board` or `[jira].project`, except that `sprint` still needs
`[jira].board` or `[jira].sprint_jql` to know the current sprint.

`filters` reads three lists side by side:

- `GET /rest/api/3/filter/favourite`, the login's starred filters, whole;
- `GET /rest/api/3/filter/my`, the filters it owns, whole;
- `GET /rest/api/3/filter/search?expand=owner&orderBy=name`, 50 a page, from
  the offset where the last page ended, for the filters shared with it.

It lists each filter once in `filters`, as `{ id, name, owner, mine, starred }`,
up to 200: starred ones first, then the other filters the login owns, then the
rest, each group by name without case and then by `id`. `mine` and `starred`
come from the first two lists, so every starred and owned filter is listed even
when the site has hundreds of shared ones. The shared ones are read by name
until Jira says it is done, more than 200 are known, or 8 pages were read;
`truncated` is true when Jira had more than the record holds. `issues` is empty
and `sprint` is null. A login with no filter is `found` with `filters: []`. A
login that may not read them is `sign-in-needed` or `forbidden`, as Jira
answers 401 or 403. `filters` takes no text and refuses `--limit`,
`--assigned`, `--label`, `--status`, `--person-field`, `--unblocked`,
`--board-filter`, `--filter` and `--milestone`.

`--filter <id>` takes an ID from `filters`. It can be given up to 20 times,
counted as given; a repeated ID is applied once. With one or more, Timber first
reads each filter with `GET /rest/api/3/filter/<id>`, side by side and before
the sprint, so an ID Jira does not know, or does not share with the login, is
`not-found` even when no sprint is active; Jira answers 400 or 404 for one.
When several are unknown, the first in the order given is named, and an
unknown `--board-filter` ID is named before any of them. Timber then adds
`(filter = <id>)` for each, in the order given, joined with `AND`. Jira
resolves the filter itself, so Timber never reads or quotes its query:

| Query | Jira query |
| --- | --- |
| `sprint`, `[jira].board` | `sprint in (<active sprint IDs>) AND (filter = <id>) ORDER BY Rank ASC`, with `AND assignee = currentUser()` after the filters for `--assigned` |
| `sprint`, `[jira].sprint_jql` | `(<sprint_jql>) AND (filter = <id>)`, keeping the saved query's own `ORDER BY` last |
| `assigned` | `project = "<key>" AND (filter = <id>) AND assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC` |
| `open` | `project = "<key>" AND (filter = <id>) AND` the `--label` and `--status` clauses, then `statusCategory != Done ORDER BY created DESC` |

`project = "<key>"` is there only when `[jira].project` is set; `open` with
`--filter` does not need it, since the filter scopes the list. A `--milestone`
clause comes before `statusCategory != Done`, as without `--filter`. With
`--board-filter` too, the list is read through the board as in
[Board custom filters](#board-custom-filters), and the `(filter = <id>)`
clauses follow the ticked custom filters' queries, before the list's own part;
that list adds no project, as with `--board-filter` alone. Without
`--board-filter`, the list is read through Jira's search, as without
`--filter`.

The record's `filters` names the applied filters as `{ id, name }`, in the
order given, on a `found` list; it is `[]` when the outcome is `none` or
`failed`. A list narrowed by `--filter` with no issue is `found` with
`issues: []`. Otherwise the list reads like the same list without the option.
When Jira rejects the query (400), the reason is `failed`, and Jira's text is
never shown; the diagnostic names the list's own cause, such as
`[jira].project` or `[jira].sprint_jql`, and adds that a ticked saved filter
may be the cause too. A rejection Timber reads as naming a `--status` value is
`not-found` with a diagnostic naming both the status and the saved filters,
since a filter's own query can name it. Without `--filter`, every list reads as
before and `filters` is `[]`.

These lists have been tested against Atlassian's documented response shapes,
not against a real Jira site.

What each Timber answers for `filters`: a Timber before the board custom
filters change answers with entries `{ id, name, owner, starred, ownedByMe }`
and no `mine`; one between that change and this list answers with the
unknown-query record (`query: null`, `reason: "failed"`), and an app should
then hide its saved filter choice. A Timber older than `--filter` rejects it as
an unknown option, with no record.

### Assignable people

`timber __app-issues people` lists the people the tracker allows as an issue's
assignee, so an app can offer them when it assigns or reassigns an issue. Each
is `{ id, name, me }` in `people`, once, sorted by name without case and then
by `id`. `id` is what the tracker assigns by: a GitHub login, a Jira account
ID or a Linear user ID. `me` is true for the signed-in account, and `null` for
everyone when Timber could not read that account; reading it never fails the
list. `issues` is empty and `sprint` is null. A tracker with nobody to list is
`found` with `people: []`.

| Tracker | Reads | Name | Cut off |
| --- | --- | --- | --- |
| GitHub | `GET /repos/<owner>/<repo>/assignees` of the selected remote, 100 a page, up to 5 pages | The login, as GitHub gives no other name there | More than 500 assignees |
| Jira | `GET /rest/api/3/user/assignable/search?project=<[jira].project>`, every range of 100 up to the thousandth user; inactive users are left out | The display name | Anyone in the last range |
| Linear | The `members` of `[linear].team`, 250 a page, up to 4 pages; inactive accounts are left out | The display name, then the full name | More than 1,000 members |

Jira takes each `startAt` and `maxResults` range from the site's users before it
keeps those who can be assigned, and looks no further than the thousandth
user. A short or empty range is therefore not the end, so Timber reads all ten
ranges. When the last one still holds someone, the site may have users Jira
never returns, so `truncated` is true. Jira gives no count of the site's users,
so on a site with more than 1,000 users of whom nobody in the last range can be
assigned, the list can be cut off with `truncated` false. Jira lists app
accounts it allows as assignees, such as its agents, beside people. Timber has
been tested on a real site with fewer than 100 users, so whether Jira honours
`maxResults` of 100 on every site is not known.

`people` needs `[jira].project` on Jira and `[linear].team` on Linear; without
them the reason is `not-configured`, with no login read and nothing contacted.
On GitHub a remote that is not on github.com is `failed`. A login that may not
list them is `sign-in-needed` or `forbidden`; a repository, project or team that
does not exist or is hidden is `not-found`.

A record with `query: null` and `reason: "failed"` for `people` means the
Timber is older than this list; an app should then offer only the signed-in
account.

### Milestones

One idea of a milestone across trackers: a GitHub milestone, a Jira fix
version or a Linear project. Jira epics are not milestones here. Every listed
issue, on every query, carries `milestone: { id, name }`, or `null` when it has
none. It is also `null` when the tracker left it out or sent it in a shape
Timber does not know; that never fails the list. `id` is what `--milestone`
takes:

| Tracker | `milestone` | `id` |
| --- | --- | --- |
| GitHub | The issue's milestone | Its number in the issue's own repository, as text, such as `"3"`; `url` says which repository |
| Jira | One of the issue's fix versions, read with the list itself | The version ID, such as `"10042"` |
| Linear | The issue's project, read with the list itself | The project ID, a lowercase UUID |

A Jira issue can have several fix versions. `milestone` is the unreleased,
unarchived one with the earliest release date; one without a date comes after
dated ones, and Jira's order breaks ties. When every one is released or
archived, it is the first in Jira's order. `--milestone <id>` matches an issue
that has that version among several, so a listed issue's `milestone` can name
another of its versions.

`timber __app-issues milestones` lists the open milestones in `milestones`, as
`{ id, name, dueOn, openIssues }`, each once, sorted by due date with undated
ones last, then by name without case, then by `id`. `issues` is empty and
`sprint` is null. A tracker with none is `found` with `milestones: []`.

| Tracker | Reads | `dueOn` | `openIssues` | Cut off |
| --- | --- | --- | --- | --- |
| GitHub | `GET /repos/<owner>/<repo>/milestones?state=open` of the selected remote, 100 a page, up to 5 pages | The UTC date of `due_on` | GitHub's own `open_issues`, which may also count open pull requests in the milestone; not yet checked on a milestone holding one | More than 500 milestones |
| Jira | `GET /rest/api/3/project/<[jira].project>/version?status=unreleased&expand=issuesstatus`, 50 a page, up to 20 pages; archived versions are left out | `releaseDate` | The version's issues not in the done category (`unmapped`, `toDo` and `inProgress`); null when Jira leaves the counts out | More than 1,000 versions |
| Linear | The projects of `[linear].team` whose status is not completed or canceled, 100 a page, up to 5 pages | `targetDate` | The team's issues in the project that are not closed, counted from up to 1,000 of the team's open issues in any project; null for every project when there are more | More than 500 projects |

`milestones` needs `[jira].project` on Jira and `[linear].team` on Linear;
without them the reason is `not-configured`, with no login read and nothing
contacted. On GitHub a remote that is not on github.com is `failed`. A login
that may not list them is `sign-in-needed` or `forbidden`; a repository,
project or team that does not exist or is hidden is `not-found`. An answer
Timber cannot read is `failed`. `milestones` takes no text and refuses
`--limit`, `--assigned`, `--label`, `--status`, `--person-field`,
`--unblocked`, `--board-filter` and `--milestone`.

`--milestone <id>` narrows `sprint` (also with `--assigned`), `assigned` and
`open` to the issues in one milestone, and `--milestone none` to the issues in
none. When given twice, the last one counts. It combines with every other
option of those lists. `search` refuses it. The ID is checked before any login
is read or tracker contacted: on GitHub a whole number from 1 to 10 digits, on
Jira a whole number from 1 to 18 digits, and on Linear a lowercase UUID;
another shape is `failed`.

- GitHub: `assigned`, `open` and `open --label` pass it as the issues API's
  `milestone` filter. A number the repository does not have makes GitHub
  answer 422, which is `not-found`; GitHub's text is never shown. A sprint
  read from `[github].milestone` keeps its issues only when `--milestone`
  names that milestone, and is `found` with no issues otherwise, with no
  issue request. A project iteration and `open --status` filter the
  project's items themselves: a number matches only issues of the selected
  remote's repository, since numbers belong to a repository, and `none` matches
  issues GitHub says have no milestone, from any repository. An issue whose
  milestone Timber cannot read matches neither.
- Jira: `fixVersion = <id>` or `fixVersion is EMPTY` is added to the list's
  query, before `statusCategory != Done` and the `ORDER BY` clause; a saved
  `[jira].sprint_jql` is wrapped in parentheses and keeps its own `ORDER BY`
  last, and a list with `--board-filter` adds it to the list's own part. When
  Jira rejects the query and its error names the `fixVersion` field, as for a
  version ID it does not know, the reason is `not-found`; Jira's text is only
  matched, never shown, and outside English it is `failed` instead.
- Linear: `project: { id: { eq: <id> } }` or `project: { null: true }` is
  added to the issue filter, sent as a GraphQL variable. A project ID Linear
  does not know lists no issues.

A list narrowed by `--milestone` with no issue is `found` with `issues: []`,
not `none`, since an empty milestone is ordinary; `none` still means no
current sprint. On GitHub, `milestones` and `--milestone` on `open` and
`assigned`, by number, by `none` and with an unknown number, have been tested
against a real repository without due dates; project items and `due_on` only
against GitHub's documented shapes. The Jira and Linear reads have been tested
against their documented shapes, not yet against a real site or workspace.

A record with `query: null` and `reason: "failed"` for `milestones` means the
Timber is older than this list, and a Timber older than `--milestone` rejects
it as an unknown option, with no record; an app should then hide its milestone
filter.

### Person fields

`--person-field <name>` reads a field that holds people, such as Jira's
`Initial Reviewer`, on every listed issue, for every query. It can be given up
to five times, counted as given; each name follows the rules for `--label`, and
a repeated name is read once. Each issue's `personFields` has one entry per
name, keyed by the name as given:

- Jira: the field list `GET /rest/api/3/field` is read once per run and site,
  before the list, and each named field is asked for by its ID in the same
  search, so the option adds one request before the list. A name matches a field of
  exactly that name, or, when none has it, one differing only in case. A
  team-managed project has its own fields, so a name can match several; each
  issue uses its own project's field, else the one field shared across the
  site. Only user and user list fields count, so a text field of the same name
  never hides one. At most 10 such fields are read per name; on a site where
  more team-managed projects share the name, an issue whose project's field
  was not read gets `null`. The entry is `null` when no such
  person field is known for the issue's project, the name is ambiguous there,
  Jira left the field out of the answer, or its value is unreadable. An empty
  field is `{ me: false, names: [] }`. Whether Jira leaves out, or sends empty,
  a field outside an issue's project has not been tested against a real site,
  so an empty entry may also mean the field does not apply. `me` compares account IDs with the
  signed-in account from `GET /rest/api/3/myself`, read once after the list
  when some issue has someone in a field, also on `assigned` and
  `sprint --assigned` lists. It is `null` when that account cannot be read, or
  someone in the field has no account ID; that never fails the list. When the
  field list cannot be read, the list fails with the usual reason.
- GitHub: Projects have no custom person fields (only the built-in assignees
  and reviewers), so every entry is `null`.
- Linear: issues have no custom person fields, so every entry is `null`.

Names are untrusted text from the tracker. A Timber older than this option
rejects `--person-field` as an unknown option, as for `--label`.

### Blocked issues

Every listed issue carries `blockedBy` and `blocked`, on every query and
tracker.

`blockedBy` lists the open issues the tracker itself links as blocking this
one. A closed or done blocker does not count, so an issue whose blockers are
all finished has `[]`. It is `null` when the links could not be read. As for
`pullRequests`, reading links never fails the list, never sets `reason` or
`diagnostic`, and shares the 15 second limit.

- GitHub: the issue's dependencies (`blockedBy` on the GraphQL `Issue`), whose
  state is `OPEN`. They are read in the same query as `pullRequests`, so they
  add no request, and an issue that query does not answer has `null` for both.
  A blocker can sit in another repository; its `key` is then still a bare
  number, and its `url` says where it is. GitHub allows at most 50 blockers per
  issue, and Timber reads 50.
- Jira: the issue's `issuelinks`, read with the list itself, so they add no
  request. A link counts when its type's inward text is `is blocked by`,
  compared without case, which is the inward side of Jira's default `Blocks`
  link type, and its linked issue's status is not in the done category. This
  match is best effort: a site that renames the link type's inward text, or
  shows it in another language, links no blockers. When Jira leaves the links
  out, as with issue linking turned off, or sends one link in a shape Timber
  does not know, `blockedBy` is `null`. This has not been tested against a
  real Jira site.
- Linear: the issue's inverse relations of type `blocks` whose blocking issue
  is not closed (a completed or canceled state). One query per 25 issues, beside
  the pull request read; an issue with more than 50 such relations is `null`.
  Unverified against a real workspace, like the other Linear lists.

`blocked` is `true` when `blockedBy` is not empty or the issue has a label
named `blocked`, compared without case; then `blockedBy` can still be `[]`.
It is `false` when the links were read with no open blocker and the labels
were read without that label. Otherwise it is `null`: the links or the labels
could not be read and nothing read shows a block.

`--unblocked` leaves out the issues whose `blocked` is `true`. It is valid on
every query and combines with `--assigned`, `--label`, `--status` and
`--person-field`. Issues whose `blocked` is `null` are kept, and the record's
`unblockedPartial` is then `true`, so some kept issues may be blocked; it is
`false` otherwise, and always without `--unblocked`. Timber filters after
reading on every tracker, so the rule is the same everywhere:

- GitHub's `-is:blocked -label:blocked` is syntax of the Search API, which
  these lists avoid because of its rate limit; the issues API has no such
  filter.
- Link filters such as Linear's `hasBlockedByRelations` or Jira's
  `issueLinkType` may also count finished blockers, which would leave out
  issues that are not blocked.

So the list is read with `--limit` as usual and then filtered, and can hold
fewer issues than `--limit`; `truncated` still says whether the tracker had
more. `outcome` follows the unfiltered rules: a `sprint`, `assigned`, `open`,
or `search` list whose issues are all blocked is `found` with no
issues. A Timber older than this option rejects `--unblocked` as an unknown
option, as for `--label`.

## Issue updates for app consumers (experimental v1)

`timber __app-issue-update` changes one tracker issue for a bot or an issues
board: it moves the issue to a status, adds and removes labels, sets the
assignee, priority, sprint and milestone, sets fields, and adds a comment.
Unlike the other issue commands, it writes to the tracker. It uses Timber's own
tracker login, so the app never holds a token.

```sh
timber __app-issue-update <key> [--tracker github|jira|linear] [--status <name> [--close] [--any-direction]]
  [--add-label <name>]... [--remove-label <name>]... [--assignee <person-id>|me|none] [--priority <name>]
  [--sprint current|none] [--milestone <id>|none] [--field <name>=<value>]... [--comment <text>]
```

`<key>` is a GitHub issue number in the selected remote's repository (`12` or
`#12`), or a Jira or Linear key such as `ENG-12` (any case). Without
`--tracker`, the repository's `default_tracker` is used. At least one change is
needed. Timber prints one JSON object plus newline to stdout and exits 0 when
the outcome is `updated`, or 1 when it is `failed`; the record is printed in
both cases. It never prompts (run it with stdin closed), never writes files, and
never fetches or changes a ref. The network part, reading the login and every
tracker request together, stops after 30 seconds. Commander usage errors, such
as a missing key or an unknown option, exit 1 with no record, as for
`__app-issues`.

```ts
type IssueUpdateRecord = {
  schemaVersion: 1;
  key: string;                 // the key as checked: a GitHub number without #, a Jira or Linear key in upper case
  tracker: "github" | "jira" | "linear" | null; // null when none was named or configured, or the name is unknown
  outcome: "updated" | "failed";
  status: {
    outcome: "moved" | "already-there" | "already-further" | "no-transition" | "not-asked" | "not-attempted";
    name: string | null;       // the tracker's spelling of the status when known, else as given; null when not asked
  };
  labels: { added: string[]; removed: string[] }; // labels whose change the tracker accepted
  comment: "added" | "not-asked" | "not-attempted";
  fields: { name: string; outcome: "set" | "unknown-field" | "unsupported-type" | "unknown-user" | "not-attempted" }[];
  assignee: {
    outcome: "set" | "unknown-person" | "not-asked" | "not-attempted";
    id: string | null;         // the person ID asked for, me resolved once read; null for none or when not asked
  };
  priority: {
    outcome: "set" | "unknown-priority" | "not-asked" | "not-attempted";
    name: string | null;       // the tracker's spelling when known, else as given; null when not asked
  };
  sprint: {
    outcome: "set" | "no-sprint" | "not-asked" | "not-attempted";
    name: string | null;       // the current sprint's name once read; null for none, before the read, or when not asked
  };
  milestone: {
    outcome: "set" | "unknown-milestone" | "not-asked" | "not-attempted";
    id: string | null;         // the ID as given; null for none or when not asked
    name: string | null;       // the milestone's name once read
  };
  reason: "offline" | "sign-in-needed" | "not-configured" | "not-found" | "forbidden" | "failed" | null;
  diagnostic: string | null;   // terminal-safe failure text, not a stable code; non-null only when failed
};
```

`fields` has one entry per `--field`, in the order given. `not-attempted` means
the part was asked for but did not run, because something before it failed.
`assignee`, `priority`, `sprint` and `milestone` are additive v1 fields:
`schemaVersion` stays 1, and each is `not-asked` when its option is not given.
A Timber older than them rejects their options as unknown: it exits 1 and
prints no record, so an app should treat a missing record as "not supported".

**Order.** Timber first reads everything the update needs: the issue, the
transition or option for the status, each field and person, the Linear label
IDs, and what the assignee, priority, sprint and milestone need. When the
status cannot be reached (`no-transition`), a field cannot be written, or the
assignee, priority, sprint or milestone is `unknown-person`,
`unknown-priority`, `no-sprint` or `unknown-milestone`, nothing is written:
the outcome is `failed`, each such part says why, and the parts that were fine
are `not-attempted`. Otherwise it writes in the order status, labels, assignee,
priority, sprint, milestone, fields, comment. Without the board options
(`--any-direction`, `--assignee`, `--priority`, `--sprint`, `--milestone`)
Timber sends exactly the requests it sent before they existed. A write that fails stops
the later parts; the record keeps what already ran and marks the rest
`not-attempted`. When the time limit runs out during a write, the reason is
`offline` and that write may or may not have been made. Every part but the
comment can be sent again safely; a comment sent again is added twice, which is
why it comes last.

**Moves never go backward** unless `--any-direction` is given. Status
categories go open, then in progress, then closed (Jira's status categories,
Linear's state types; on GitHub an open or closed issue). Bots rely on this
rule, so it is the default; an issues board, which has no Undo, passes
`--any-direction` so a wrong move can be corrected by moving the card back.
`--any-direction` needs `--status`.

- A status the issue is already in, compared without case, is
  `already-there`. Without `--any-direction`, a status in a lower category
  than the issue's is `already-further`, for example `In Progress` on a done
  issue; with it, the move is made like any other. Neither writes
  the status, and neither is a failure: labels, fields and the comment still
  apply.
- Jira: the move goes through the workflow transition whose target status has
  the name (exact, else without case), read from
  `GET /rest/api/3/issue/<key>/transitions`; a transition is never forced. When
  no transition reaches the name, Timber looks it up in the project's statuses
  (`GET /rest/api/3/project/<id>/statuses`) to tell `already-further` from
  `no-transition`; a name the project does not have is `no-transition`. With
  `--any-direction` a backward move also goes only through a transition, so
  a status no transition reaches is `no-transition`.
  A transition whose screen needs a field, such as a resolution, is refused
  by Jira and fails as `failed`.
- GitHub: the Status field of the project in `[github].project`, as for
  `__app-issues open --status`. Without `[github].project` the reason is
  `not-configured`, with no login read and nothing contacted. A name none of the
  Status options has, compared without case, is `no-transition`. An issue not on
  the project is added to it. Setting the Status never closes an issue; pass
  `--close` with the bot's done status, and Timber closes the issue (as
  completed) before setting the Status. A closed issue is `already-further`
  for any status without `--close`, unless `--any-direction` is given: then
  Timber reopens the issue (`state_reason` `reopened`) before setting the
  Status, so the card and the issue agree. A closed issue already in the
  Status stays closed (`already-there`). When setting the Status fails after
  the close or reopen, the diagnostic says the issue was closed or reopened. `--close` needs `--status`
  (so it needs `[github].project` too), and Jira and Linear ignore it, since
  their done statuses close the issue. Changing Projects needs the `project` scope (`gh auth refresh -s project`);
  without it the reason is `forbidden`.
- Linear: the workflow state of the issue's team with the name, compared
  without case. A name the team does not have is `no-transition`.

**Labels.** At most 20 added and 20 removed, with the name rules of
`__app-issues open --label`; a label cannot be both added and removed. Removing
a label the issue does not carry counts as removed.

- Jira: one edit (`update.labels` add and remove). Jira labels cannot hold
  spaces, so such a name is refused before any request.
- GitHub: added in one request; GitHub creates a label the repository does not
  have yet. Each removal is its own request, so after a failed removal
  `labels` lists the labels added and the removals made before it.
- Linear: the label must already exist, in the issue's team or the workspace;
  Timber never creates one, and an unknown name fails (`failed`) before any
  write. A team's label comes before a workspace label of the same name.
  Added and removed in one `issueUpdate`.

**Assignee.** `--assignee` replaces whoever is assigned with one person, or
with nobody for `none`. The value is `me` (the signed-in account), `none`, or
an `id` from [`__app-issues people`](#assignable-people): a GitHub login, a
Jira account ID or a Linear user ID (a lowercase UUID). Its shape is checked
before any login is read or tracker contacted. A person the tracker would not
take is `unknown-person`, and nothing is written.

- GitHub: `me` is read with `GET /user`. The person is checked with
  `GET /repos/<owner>/<repo>/assignees/<login>`, then set with one
  `PATCH` of the issue's `assignees`, which removes everyone else. GitHub can
  drop an assignee without saying so, so an answer that does not list exactly
  the person (or nobody, for `none`) fails as `failed`.
- Jira: `me` is `GET /rest/api/3/myself`. The person must be one
  `GET /rest/api/3/user/assignable/search?issueKey=<key>&accountId=<id>`
  returns as active; the write is `PUT /rest/api/3/issue/<key>/assignee`,
  with a null account ID for `none`. It needs the Assign Issues permission.
- Linear: `me` is the viewer. The person must be an active member of the
  issue's team, as `__app-issues people` lists the members of
  `[linear].team`; the write sets `assigneeId`, or clears it for `none`.

**Priority.** `--priority <name>` takes a name with the label rules,
compared exactly, then without case. It round-trips with the priority
[`__app-issue --details`](#issue-details) reports. A name the tracker does not
have is `unknown-priority`, and nothing is written. There is no `none`.

- GitHub: the field named Priority on `[github].project`, single select (an
  option's name) or text (any name, set as given). Without `[github].project`,
  or without such a field, the reason is `not-configured`; without the
  setting no login is read and nothing is contacted. An issue not on the
  project is added to it, once for Status, Priority and the iteration together.
- Jira: one of the priorities the issue's edit screen allows
  (`GET /rest/api/3/issue/<key>/editmeta`), set with an edit. An edit screen
  without Priority fails as `failed`.
- Linear: one of `issuePriorityValues` by label, such as `No priority`,
  `Urgent`, `High`, `Medium` or `Low`.

**Sprint.** `--sprint current` puts the issue in the current sprint;
`--sprint none` takes it out of every sprint. No current sprint is
`no-sprint`, and nothing is written. `name` is the sprint's name, as
[`__app-issues sprint`](#issue-lists-for-app-consumers-experimental-v1) names
it.

- GitHub: the first iteration field of `[github].project`, as
  `__app-issues sprint` reads it: `current` sets the iteration whose dates
  include today, and `none` clears the field (an issue not on the project is
  left alone). Without `[github].project` or an iteration field the reason is
  `not-configured`; a sprint read from `[github].milestone` cannot be set,
  since `--milestone` sets milestones.
- Jira: the active sprints of `[jira].board`. `current` needs exactly one;
  with none, or several parallel ones, it is `no-sprint`, since Timber never
  picks one. It is set with `POST /rest/agile/1.0/sprint/<id>/issue`;
  `none` moves the issue to the backlog with
  `POST /rest/agile/1.0/backlog/issue`. Without `[jira].board` (also with
  `[jira].sprint_jql`) the reason is `not-configured`, with no login read and
  nothing contacted. For `current`, a board without sprints, such as a Kanban
  board, is `not-configured` too; `none` does not read the board. It needs
  the Schedule Issues permission.
- Linear: the active cycle of the issue's team, set as `cycleId`; `none`
  clears it.

**Milestone.** `--milestone <id>` sets the milestone, and `--milestone none`
removes it. The ID is one from [`__app-issues milestones`](#milestones), with
the same shape check before any login is read or tracker contacted. An ID the
tracker does not have, or that this issue cannot take, is
`unknown-milestone`, and nothing is written.

- GitHub: the milestone number in the selected remote's repository, checked
  with `GET /repos/<owner>/<repo>/milestones/<number>` and set with a `PATCH`
  of the issue's `milestone`. A closed milestone can be set.
- Jira: a fix version the issue's edit screen allows (`editmeta`), set with
  an edit. A milestone is one fix version, so setting it replaces every other
  fix version of the issue, and `none` removes them all. An edit screen
  without Fix versions fails as `failed`.
- Linear: a project of the issue's team, set as `projectId`; `none` clears
  it. A project of other teams only is `unknown-milestone`.

**Fields.** At most 20, each `<name>=<value>`, split at the first `=`. The name
follows the label rules; the value holds at most 4000 characters, with line
breaks and tabs but no other control or invisible characters. A field may be
named once. An empty value clears the field.

- Jira: the name resolves through the site's field list as for
  [person fields](#person-fields): a team-managed project's own field first,
  then the one shared field. Writable types are rich text (paragraph fields,
  and the system description and environment), written as ADF from Markdown,
  and person fields, single or list. A person value is `me`, the signed-in
  account, or a display name that exactly one active Atlassian account has,
  compared without case (`GET /rest/api/3/user/search`, which needs the
  Browse users and groups permission); anything else is `unknown-user`. A
  list field is set to that one person, replacing who was there. Assignee and
  reporter, and every other type (select, number, sprint, version, and so on),
  are `unsupported-type`; a name with no such field, or one that is ambiguous,
  is `unknown-field`. All fields are written in one edit.
- GitHub and Linear issues have no custom fields Timber writes, so every field
  is `unknown-field` and nothing is written.

**Comment.** 1 to 4000 characters, not only spaces, with the field value rules.
GitHub and Linear take the Markdown as given. Jira gets it as ADF.

**Markdown to ADF.** Jira's rich text fields and comments take Atlassian
Document Format. Timber converts paragraphs (a single line break is a hard
break), headings `#` to `######`, bullet lists (`-`, `*` or `+`), `**bold**`,
`*italic*` or `_italic_`, and `[text](https://...)` links with an http or https
address. A backslash before ASCII punctuation keeps that character as plain
text, so `\*` is a star. Anything else, such as code, tables, numbered lists or
images, stays as plain text.

Other reasons: `not-found` means the issue does not exist or is hidden from
the login; `sign-in-needed`, `offline` and `forbidden` mean what they mean for
`__app-issue`. A refused write is `failed`, with Timber's own wording; the
tracker's text is never shown. `failed` also covers invalid input: an unknown
tracker, a key that is not one for the tracker, a bad name, label, value or
comment, too many labels or fields, `--field` without `=` (whose text is not echoed in `fields`), `--close`
or `--any-direction` without `--status`, an assignee or milestone ID in the
wrong shape for the tracker (not echoed in the record), a `--sprint` other
than `current` or `none`, and nothing to change. Invalid input is
refused before any login is read or tracker contacted. No comment or field
value appears in the record. Linear writes are implemented against Linear's
published schema but have not yet been tested against a real workspace, and
Jira and GitHub writes have not been tested against a real site.

## Issue creation for app consumers (experimental v1)

`timber __app-issue-create` makes one tracker issue for an issues board or a
Slack bot, then sets its labels, assignee, priority, sprint and milestone with
the writers of [`__app-issue-update`](#issue-updates-for-app-consumers-experimental-v1).
It uses Timber's own tracker login, so the app never holds a token.

```sh
timber __app-issue-create --title <text> [--tracker github|jira|linear] [--body <markdown> | --body-file <path>]
  [--type <name>] [--label <name>]... [--assignee <person-id>|me] [--priority <name>]
  [--sprint current] [--milestone <id>|<name>]
```

Without `--tracker`, the repository's `default_tracker` is used. Timber prints
one JSON object plus newline to stdout and exits 0 when the outcome is
`created`, or 1 when it is `failed`; the record is printed in both cases. It
never prompts (run it with stdin closed), never writes files, and never
fetches or changes a ref. Commander usage errors, such as a missing `--title`
or an unknown option, exit 1 with no record, so an app should treat a missing
record from an older Timber as "not supported".

```ts
type IssueCreateRecord = {
  schemaVersion: 1;
  tracker: "github" | "jira" | "linear" | null; // null when none was named or configured, or the name is unknown
  outcome: "created" | "failed"; // created whenever the issue exists, even when a later part was not set
  key: string | null;          // as __app-issue-update takes it: a GitHub number, a Jira or Linear key; null unless created
  url: string | null;          // the issue in a browser; null unless created
  title: string | null;        // the title as sent, after the title rules; null when there was none
  type: string | null;         // the Jira issue type used; null on GitHub and Linear, and before the create
  bodyCut: boolean;            // whether the body was cut
  labels: string[];            // labels the tracker accepted
  assignee: IssueUpdateRecord["assignee"];
  priority: IssueUpdateRecord["priority"];
  sprint: IssueUpdateRecord["sprint"];
  milestone: IssueUpdateRecord["milestone"]; // name also set when --milestone gave a name
  reason: "offline" | "sign-in-needed" | "not-configured" | "not-found" | "forbidden" | "failed" | null;
  diagnostic: string | null;   // terminal-safe text, not a stable code; non-null when failed or a part was not set
};
```

**Title.** The first line of `--title` with visible text; tabs become spaces,
other control characters, line and paragraph separators and invisible format
characters (except the zero-width joiner emoji use) are removed, and the ends
are trimmed. A title over 255 characters (code points) is cut to 254 and ends
with "…". A title with nothing left fails ("The title is empty") before
anything is sent.

**Body.** `--body <markdown>` or `--body-file <path>`, not both; a file avoids
the size limits of command-line arguments. Line endings become `\n`, and
control and invisible format characters other than tabs, line breaks and the
zero-width joiner are removed. A body over 30,000 characters (code points) is
cut so that, with a blank line and the closing line
`(cut: the message was longer)`, it is at most 30,000, and `bodyCut` is true. A blank
body sends none. GitHub and Linear take the Markdown as given; Jira gets ADF
from the [Markdown to ADF](#issue-updates-for-app-consumers-experimental-v1)
rules. The body never appears in the record.

**Order.** Timber first checks the input and settings, with no login read and
nothing contacted: the title and body rules, a readable `--body-file`, the part
options with `__app-issue-update`'s rules, and the settings below. A
`--milestone` that is not an ID in the tracker's shape is a name, looked up
(exact, then without case) among the open milestones
[`__app-issues milestones`](#milestones) lists; no such milestone is
`unknown-milestone` and nothing is created. Then Timber creates the issue with
the title and body only. When any part is asked for, it then runs one
`__app-issue-update` on the new issue with `--add-label` for each `--label`,
and `--assignee`, `--priority`, `--sprint` and `--milestone` as given; its
rules apply, so a part it finds it cannot set writes none of them. A part
that is not set leaves the issue in place: the outcome stays `created`, each
part says what happened, and `reason` and `diagnostic` say why. With no part
asked, nothing is sent after the create. `none` is refused for
`--assignee`, `--sprint` and `--milestone`, since a new issue has none.

Each step (the milestone lookup, the create, the update) stops after 30
seconds. When, after the create was sent, the time runs out, the connection
drops, the tracker answers with a server error, or its answer cannot be read,
the diagnostic says the issue may or may not have been
created, and the app should check before trying again.

- GitHub: `POST /repos/<owner>/<repo>/issues` in the selected remote's
  repository. It needs write access; a repository with issues turned off is
  `not-found`. `--priority` and `--sprint` need `[github].project`.
- Jira: in the project `[jira].project` (`not-configured` without it). The
  type is read from `GET /rest/api/3/project/<key>`: `--type` by name (exact,
  then without case), else Task, else the first type that is not a subtask;
  an unknown `--type` creates nothing. The create is `POST /rest/api/3/issue`
  with the summary, type and description; a type whose create screen needs
  another field is refused (`failed`). `--sprint` needs `[jira].board`.
  `--type` is for Jira only.
- Linear: in the team `[linear].team` (`not-configured` without it), found by
  its key, with `issueCreate`.

Invalid input is `failed`, refused before any login is read or tracker
contacted: an unknown tracker, an empty title, both body options, an
unreadable `--body-file`, `--type` off Jira or not a name, and any part option
`__app-issue-update` refuses. Other reasons mean what they mean for
`__app-issue-update`. The create has not yet been tested against a real
GitHub repository, Jira site or Linear workspace.

## Backups for app consumers (experimental v1)

An app can show a repository's recovery backups with one read-only command run
in any worktree of the repository:

```sh
timber backup list --json
```

It prints one `BackupListRecord` (schema version 1) plus newline to stdout and
exits with the record's `exitCode`: 0, or 1 when the repository or its backup
storage could not be read. The record is printed in both cases. It never prompts,
never writes files, never changes a ref or backup contents, and contacts nothing.
stderr stays empty unless Timber made a readable-only
[storage folder](cli-contract.md#storage-folder-permissions-379) private, which it
reports there in one line per folder. The schema, ordering and failure rules are in the
[CLI contract](cli-contract.md#backup-list-deletion-and-done-lifecycle-120).

- Timber decides which backups are usable and which are protected; the app shows
  `protection` and `notUsable` as given and does not reimplement those rules.
  Protected and unusable entries are never offered by `timber backup done`,
  except a `notUsable` entry with `removable: true`, the leftover of an
  interrupted backup. Offer to remove one only when `removable` is true, with
  [`__app-backup delete --name`](#backup-delete-outcome).
- Exit 0 with entries under `notUsable` or `unfinished` is normal; read each list.
- `expiry` is `null` for records without a retention policy. Otherwise its
  `state` (`kept`, `until-deleted`, `not-started`, `expiring` or `expired`) is
  evaluated when the list is read; show protection alongside it, since a
  protected expired backup is never deleted. See [retention](cli-contract.md#backup-retention-and-storage-warning-121).
  `not-started` marks a backup made by `rebase --resolve` whose rebase has not
  yet been seen to end; its `expiresAt` is null until then. Treat unknown states
  as never expiring.
- Timber starts a rebase-origin backup's retention during `backup cleanup`,
  `backup create`, `rebase --resolve` or worktree removal (including
  `__ide-done apply`), which changes its `recordSha256`.
- `timber backup keep` and `unkeep` change `recordSha256`; read the list again
  before confirming a deletion.
- To delete a usable backup or finish an unfinished deletion, pass its `id` and
  `recordSha256` to [`__app-backup delete`](#backup-delete-outcome). When an
  unfinished deletion's `recordSha256` is null because its record is gone, the
  ID alone identifies it, but the command still requires a well-formed digest;
  when it is null because the remains cannot be read, the command refuses.
- Backups can contain copies of ignored files, including secrets such as `.env`,
  even after their source worktree is removed. Say so where backups are shown.
  Backups of a paused rebase do not include ignored files; the list does not yet
  say which kind a backup is.
- Branches, paths and names are text recorded at backup time or found in
  storage. Display them as untrusted text; do not pass them to a shell.

Creating backups is not part of this interface. Restoring and deleting one
backup have their own records: [backup restore](#backup-restore-outcome) and
[backup delete](#backup-delete-outcome).

## Arenas for app consumers (experimental v1)

An app can run an [arena](cli-contract.md#arena-creation-post-10-tim-20) with these commands: create it
with `arena new --no-agent`, list arenas and their attempts, ask Timber for each
attempt's agent command and start it in its own session, compare the attempts,
and pick a winner. Every record has `schemaVersion: 1`; reject other versions and
ignore unknown fields. Arena commands are beta, as in the CLI.

Task text never appears in these records, their diagnostics, or stdout and
stderr. Pass the task to `arena new` through `--prompt-file` with a private
temporary file, never `--prompt` on a command line. An agent reads the task from
the arena's private snapshot, named by `TIMBER_TASK_FILE` and in the prompt
Timber passes it. Where that prompt sits in `argv` differs by tool (a final
argument after `--` or `--execute`, or a `--flag=<prompt>` argument); never
parse `argv`.

### Listing native tools

`timber __app-arena tools` is hidden and read-only, and needs no repository. It
prints the native tools this Timber accepts for `arena new --tool`, as one
record plus newline on stdout, and exits 0. Offer only these; a tool missing
from the list belongs to a newer Timber. An older Timber without this action
prints an error and exits nonzero: treat that as `codex`, `claude` and `cursor`
only.

```ts
type ArenaToolsRecord = {
  schemaVersion: 1;
  tools: {
    tool: string;       // value for --tool, e.g. "codex", "gemini"
    label: string;      // display name, e.g. "Gemini CLI"
    executable: string; // program Timber starts, found on PATH
    effort: boolean;    // --effort levels can be requested for this tool
    interactive: boolean; // false: one turn, then the tool exits (Amp); additive v1 field
  }[];                  // in Timber's display order
};
```

`manual` is always valid for `--tool` and is not listed. `wrapper` is only a
preset tool, so it is not listed either. `effort: false` means an `--effort`
level for that tool fails, and `--default-effort` does not apply to it.
`interactive: false` means the tool runs the task for one turn without accepting
replies and then exits; today only Amp. `interactive` is an additive v1 field: a
Timber that omits it offers only interactive tools.

### Listing a tool's models

`timber __app-arena models <tool>` is hidden and read-only. It prints the model
choices Timber knows for one native tool, as one record plus newline on stdout,
and exits 0. Use it to suggest values for `--model`; the app still accepts a
typed model ID.

```ts
type ArenaModelsRecord = {
  schemaVersion: 1;
  tool: string;          // the tool asked for, e.g. "codex"
  models: {
    value: string;       // exact value for --model
    label: string;       // display text
    efforts?: string[];  // the only levels --effort accepts with this exact value
    source: "discovered" | "preset";
  }[];
  warning: string | null; // advice to show; not a failure
};
```

`models` lists what the tool reports first, then the repository's saved arena
presets for that tool in config order. A preset model that discovery also found
appears once, as `discovered`. Presets with no exact model, and `wrapper`
presets, add nothing. Outside a repository the list has discovered models
only. When the repository's configuration cannot be read, the list still has
the discovered models and `warning` says the presets could not be read.

Timber reads the Codex model cache file (`$CODEX_HOME/models_cache.json`, or
`~/.codex/models_cache.json`), runs `cursor-agent models` for Cursor, runs
`claude --help` for Claude, and runs `agy models` for Antigravity. Those three
commands run with stdin closed and an 8 second limit; `agy models` reaches the
network through agy's own sign-in, and Timber reads only its stdout, so run the action off the UI thread. It never starts an agent task, prints credentials, or
writes a file. Other tools have no discovery today and return `models: []`
with `warning: null`. Failed discovery also returns `models: []`, with a
warning, and exits 0.

`efforts` absent means the levels are not known, and an empty list means the
model has none; either way an `--effort` level fails for this model today. A Cursor model that names a level, such as
`gpt-5-high`, accepts only that level; its other levels are separate model IDs
in the list. An Antigravity model whose ID and name both end in a level, such
as `gemini-4-neon-high` named "Gemini 4 Neon (High)", accepts only that level;
one whose ID ends in a level its name does not confirm has no `efforts`; other
Antigravity models list the six levels agy documents for `--effort`.
A non-null `warning` does not mean failure: Claude discovery
always warns that effort levels are unknown, even with a full list.

The tool must be one of the `tool` values from `__app-arena tools`, spelled
exactly. A missing or unknown tool, including `manual` and `wrapper`, is a
usage error: a message on stderr, exit 1, and no record. An older Timber
without this action prints `Unknown __app-arena action` to stderr and exits 1:
treat that as no suggestions and keep the free text field.

### Antigravity terms

The `antigravity` tool runs Google's Antigravity CLI. It stays inside the
[Google Antigravity Additional Terms of Service](https://antigravity.google/terms),
item 6, and the [Antigravity FAQ](https://antigravity.google/docs/faq) entries
"Can I use third-party software (such as Hermes, OpenClaw, OpenCode, or Claude
Code) with my Antigravity account?" and "Can I use Antigravity CLI headless mode
from another harness or share accounts?", as read on 2026-12-11 (neither page
shows a date of its own). They allow running the unmodified harness through its
supported interfaces and calling it as a tool or subagent from another harness.
They forbid using its credentials, such as OAuth tokens, in third-party software,
repurposing it as a raw model proxy for an external agent loop, and sharing or
pooling entitlements across users. A breach can suspend the user's Antigravity
access.

- For the `antigravity` tool, Timber starts only the unmodified `agy` found on
  `PATH`, through its documented flags. A preset or ordinary agent with another
  command or an absolute path is refused. Timber never patches or wraps agy and
  never calls Google's APIs. A `wrapper` preset runs whatever the user wrote and
  is outside these checks; use the native tool instead.
- Timber never reads, copies, passes or stores agy's credentials: no keyring or
  `~/.gemini/antigravity-cli` reads, no token flags or environment variables.
  Sign-in stays in `agy login`. The launch `environment` holds only the
  `TIMBER_*` task context.
- Each attempt runs agy as the whole agent in its own worktree, with its own
  tools. The allow-list refuses the flags that would make it a model backend:
  `--input-format`, `--output-format`, `--json-schema`, `--remote-agent`,
  `--remote-control` and `--settings`, along with `--dangerously-skip-permissions`.
- Every attempt uses the one account already signed in: no account rotation and
  no per-attempt `HOME` or profile.
- `__app-arena models antigravity` runs `agy models`, which lists models through
  agy's own sign-in and makes no model call.

Flags were checked against `agy` 1.5.29 on 2026-12-11. Re-read the terms and FAQ
when the checked `agy` version changes.

### Listing arenas

`timber __app-arena list` is hidden and read-only. Run it in any worktree of
the repository with stdin closed. It prints one `ArenaListRecord` plus newline
to stdout and exits 0, or 1 when the repository or any arena could not be read;
the record is printed in both cases. It never prompts, takes no lock, writes no
file or record, changes no ref, and contacts nothing. It also reads arenas whose
invocation lock is held. The one change it may make is setting a readable-only
[storage folder](cli-contract.md#storage-folder-permissions-379) to 0700, with a
line on stderr; `__app-arena launch` does the same.

```ts
type ArenaListRecord = {
  schemaVersion: 1;
  repository: RepositoryIdentity | null; // null when discovery failed
  diagnostic: string | null;  // set only when the repository or arena storage could not be read
  arenas: ArenaEntry[];       // sorted by name; empty when there are none
};

type ArenaEntry = {
  name: string;
  outcome: "read" | "failed"; // failed: this arena's records could not be read
  diagnostic: string | null;  // terminal-safe text, not a stable code; non-null only when failed
  id: string | null;          // the arena's UUID; null when failed, as are the fields below
  base: { ref: string; commit: string } | null; // the pinned base every attempt started from
  createdAt: string | null;   // ISO 8601: when the private task snapshot was written, at creation
  ticket: string | null;      // the ticket key the arena was created for, if any
  active: boolean;            // an arena command holds the lock, or one was interrupted
  winner: string | null;      // the label arena pick recorded, if any
  attempts: ArenaAttempt[];   // in creation order; empty when failed
};

type ArenaAttempt = {
  label: string;              // exact label for launch, resume and pick
  tool: "codex" | "claude" | "cursor" | "gemini" | "grok" | "opencode" | "copilot" | "qwen" | "amp" | "pi" | "antigravity" | "wrapper" | "manual";
  preset: string;
  model: string | null;       // recorded model; null when the tool default was used or unknown
  effort: string | null;      // recorded requested effort, not proof of the effective one
  branch: string;
  path: string;
  state: "incomplete" | "prepared" | "setup-failed" | "launched" | "picked" | "archived";
  stage: "planned" | "created" | "setup-running" | "ready" | "launch-running" | "exited" | "failed";
  failedStage: "creation" | "setup" | "editor" | "agent" | null;
  exitCode: number | null;    // last recorded agent exit status
  signal: string | null;
  archive: { ref: string; commit: string; present: boolean } | null; // saved by arena pick
  git: "ok" | "stale" | "missing" | "unknown";
};
```

- `state` is one word to show. `picked` is the recorded winner and `archived`
  an attempt whose work pick saved under `archive.ref`. Otherwise `prepared` is
  set up and ready to launch (including after an editor failed to start),
  `setup-failed` needs setup rerun, `launched` means Timber
  launched its agent (in `arena new` or `arena resume`), and `incomplete`
  covers creation that did not finish and setup that is pending or was
  interrupted. `stage`, `failedStage`, `exitCode` and `signal` are the recorded
  values behind it.
- An agent the app starts from `launch` is not recorded: the attempt stays
  `prepared`. Track that session in the app. `arena pick` only refuses attempts
  Timber recorded as running, so the app must not offer pick while its own
  sessions for that arena run.
- After `arena pick --take-name`, the winner's `branch` and `path` are its new
  ones, and `git` is checked there. The same holds for `arena pick --inspect --json`.
  `__app-arena launch` and `arena resume` refuse a renamed winner: open it like
  any other worktree.
- `git` is checked live against Git and the attempt's private identity marker,
  never guessed from branch names or paths. `ok` means Git still has the exact
  worktree Timber created. `missing` means no worktree is at that path any more,
  as after pick removed it. `stale` means something is at that path or on that
  branch, but it is not the worktree Timber created. `unknown` means it could
  not be checked. A branch in the `arena/<name>/` namespace that no record
  names is not listed.
- `archive.present` is false when the archive ref is gone or moved.
- A damaged arena is a failed entry; the other arenas are still listed.

### Launching an attempt's agent

`timber __app-arena launch <arena> --attempt <label>` prints the exact program,
folder and environment that `timber arena resume <arena> --attempt <label>`
would start for that attempt's agent, and runs nothing. It is hidden and
read-only like `list`. Start the agent yourself, in its own terminal session;
never build the command in the app. It prints one record and exits 0 for
`ready` and `no-agent`, or 1 for `failed`.

```ts
type ArenaLaunchRecord = {
  schemaVersion: 1;
  repository: RepositoryIdentity | null;
  arena: string;
  attempt: string | null;
  outcome: "ready" | "no-agent" | "failed"; // no-agent: a manual attempt
  launch: {
    argv: string[];           // argv[0] is the program, found on PATH unless absolute
    cwd: string;              // the attempt's worktree
    environment: Record<string, string>; // set these on top of your own environment
    unset: string[];          // remove these from it
  } | null;                   // non-null only when ready
  diagnostic: string | null;  // non-null only when failed
};
```

- `launch` refuses whatever `arena resume` refuses before starting an agent: an
  unknown label, a held or interrupted lock, an attempt that was not fully
  created, an uncertain or inconsistent stage, incomplete setup, agent
  configuration that is missing or differs from the recorded fingerprint, a
  missing executable, and a worktree whose identity no longer matches. For
  incomplete setup, run the deliberate setup the diagnostic names, then ask
  again. Nothing is substituted.
- The task file path and arena details are in `environment`: `TIMBER_TASK_FILE`,
  `TIMBER_ARENA`, `TIMBER_ATTEMPT`, `TIMBER_REPO`, `TIMBER_WORKTREE` and
  `TIMBER_BRANCH`, plus `CLAUDE_CODE_EFFORT_LEVEL` for a Claude attempt with a
  requested effort. Run the agent with an interactive terminal; the native tools
  are interactive.

### Creating an arena

`timber arena new <name-or-ticket> ... --no-editor --no-agent --result-file <path>`
creates the arena with the [result-file rules](#invocations-and-channels); both
launch flags are required. Without a terminal, give the attempts with
`--tool`/`--runs` or `--preset` and the task with `--prompt-file`. The record has
`command: "arena-new"`, `worktree: null`, `materialized: false`, and, once the
arena was reserved, an `arenaNew` object. Without it, no worktree was created,
though a failed reservation can leave private records that keep the name taken.

```ts
type ArenaNewReport = {
  name: string;
  id: string;
  base: { ref: string; commit: string };
  failure: { stage: "creation" | "setup" | "editor" | "agent"; attempt: string | null } | null;
  attempts: {
    label: string; tool: string; preset: string; model: string | null; effort: string | null;
    branch: string; path: string;
    created: boolean;         // the worktree was created and bound
    stage: string;            // as in ArenaAttempt; ready is the end with --no-agent
    failedStage: string | null;
  }[];
};
```

A failure stops creation where it happened. Completed worktrees and setup are
kept, and `failure` names the stage and attempt. Recover with `arena resume`, as
the human error text says; never rerun creation for the same name.

### Comparing attempts

`timber arena pick <arena> --inspect --json` prints the same comparison as
`--inspect`, as one record on stdout, and changes nothing. It exits 0, or 1 with
`diagnostic` set and no attempts when the arena could not be read. `--json`
requires `--inspect`.

```ts
type ArenaInspectRecord = {
  schemaVersion: 1;
  arena: string;
  base: { ref: string; commit: string } | null;
  winner: string | null;
  diagnostic: string | null;
  attempts: {
    label: string; tool: string; preset: string; model: string | null; effort: string | null;
    branch: string; path: string; state: string; stage: string; // as in ArenaAttempt
    removed: boolean;         // the worktree is gone
    archiveRef: string | null;
    comparison: {
      commits: number;        // commits on HEAD since the base
      committed: { files: number; insertions: number; deletions: number };   // base to HEAD
      uncommitted: { files: number; insertions: number; deletions: number }; // HEAD to working files
      untracked: number;
      ignored: number;
    } | null;                 // null when removed or not comparable
    reason: string | null;    // why it could not be compared
  }[];
};
```

Committed and uncommitted changes are separate because local edits can cancel
committed work. To show the diff, run `git diff <base.commit>` in the attempt's
`path`.

### Picking a winner

`timber arena pick <arena> --winner <label> --result-file <path>` picks with the
[CLI rules](cli-contract.md#arena-pick-tim-22). Show the exact command and what will be
removed first, as `--inspect` does. The record has `command: "arena-pick"`,
`worktree: null`, `materialized: false`, and, once the winner was chosen, an
`arenaPick` object with one entry per attempt:

```ts
type ArenaPickReport = {
  name: string;
  winner: string;
  attempts: {
    label: string;
    outcome: "winner" | "removed" | "archived" | "kept" | "partly-removed" | "already-removed";
    archiveRef: string | null; // refs/timber/arena/<arena>/<label>... holding its work
    reason: string | null;     // terminal-safe text for kept and partly-removed
  }[];
  // Set once the winner took the arena's name with --take-name; null when not asked for or not done.
  rename: { fromBranch: string; toBranch: string; fromPath: string; toPath: string } | null;
  renameReason: string | null; // terminal-safe text: why --take-name did not rename; null otherwise
};
```

- `archived`: the work was saved under `archiveRef`, then the worktree removed.
  `removed`: removed without an archive, because it held no unique work.
- `kept`: still there, with Timber's `reason`. Running attempts, ignored files
  with `--keep-ignored`, failed identity checks and archive failures keep an
  attempt. `partly-removed`: the worktree is gone but a later step failed, such
  as deleting the branch. Either one makes the outcome `failed` with exit 1;
  fix the reason and rerun the same command.
- `already-removed`: its worktree was gone before this pick, removed by an
  earlier pick or by hand; `archiveRef` is from an earlier pick, if any.
- An attempt Timber did not reach before an error stays `kept` with a reason
  saying so. `--result-file` cannot be combined with `--inspect`.
- `--take-name` renames the winner to branch `<arena>` in the folder `timber new
  <arena>` would use, once every other attempt is gone. `rename` then holds the
  old and new branch and path, and is also set when a rerun finds the rename
  already done. When the rename was asked for but not done, `rename` is null,
  `renameReason` says why, and the exit is 1: rerun the same command. When the
  rename is done but the winner's saved base could not be written at the new
  folder, `rename` is set, `renameReason` is null, the reason is on stderr, and
  the exit is 1: rerun the pick, with or without `--take-name`. A taken
  branch or folder name refuses the whole pick before anything changes, as a
  failed outcome with no `arenaPick`. The app must not rename worktrees itself,
  and must stop its terminals and agents in the winner first and reopen them at
  `rename.toPath`.

Read `__app-arena list` again after every create and pick.

## Bots for app consumers (experimental v1)

An app can read a repository's [bot files](bots.md) and write new ones from
Timber's templates. Timber owns the file format, the parser, and every rule in
it; repeat none of them. Every record has `schemaVersion: 1`; reject other
versions and ignore unknown fields. Run each command in any worktree of the
repository with stdin closed. Bot files are always those in the primary
checkout's working tree, `<primaryWorktreeRoot>/.timber/bots/<name>.md`, since
that is the text a person approves. No command prompts or shows the first-use
hint. `list` and `new` contact no tracker; `verify` reads GitHub or Bitbucket
and fetches from the base remote (on Bitbucket, also from the remote that holds
the pull request's source branch); `check` reads the tracker; and `take` is the only command
that writes the tracker or creates a branch and worktree.

### Listing bots

`timber __app-bot list [--with-answer-bots] [--with-watch-bots]` prints one
`BotListRecord` plus newline to stdout. It exits 0 when the bots folder could be read, including
when some bot files are invalid, and 1 only when the outcome is `failed`; the
record is printed in both cases. It writes nothing.

Without `--with-answer-bots`, valid answer bots (`slack.mode` `answer`, which
have `level: null` and `trigger: null`) are left out, so readers that require
both keep working. With it, they are listed. Invalid entries are always
listed. A Timber older than the flag fails with `error: unknown option
'--with-answer-bots'` on stderr; read `features` from a plain `list` first and
pass the flag only when it names `slack`.

`--with-watch-bots` does the same for valid watch bots (`slack.mode` `watch`),
which also have `level: null` and `trigger: null` and are left out without it.
The two flags can be combined. Pass it only when `features` names `watch`.

```ts
type BotListRecord = {
  schemaVersion: 1;
  outcome: "found" | "failed"; // failed: no repository, or .timber/bots could not be read
  features: string[];          // bot file features this Timber reads, also when failed: "slack", "watch"; ignore unknown names; absent before slack
  bots: BotEntry[];            // sorted by name; empty when failed or when there is no folder
  diagnostic: string | null;   // terminal-safe text, not a stable code; non-null only when failed
};

type BotEntry =
  | { name: string; path: string; digest: string; workflowDigest: string; settings: BotSettings; error: null }
  | { name: string; path: string; digest: string; workflowDigest: string; settings: null; error: string };

type BotSettings = {
  name: string;                            // the file name without .md
  level: "notify" | "stage" | "start" | "pr" | null; // null only for an answer or watch bot
  trigger: {
    label: string | null;
    status: string | null;                 // the file's trigger.column
    personField: { name: string } | null;  // the file's trigger.field; its value is always me
  } | null;                                // label or status, or both, is non-null; null only for an answer or watch bot
  claim: { kind: "assignee" } | { kind: "label"; label: string } | { kind: "field"; field: string } | { kind: "none" }; // none for an answer or watch bot
  agent: string | null;                    // null: the default agent rule
  workflow: string | null;
  cap: number;                             // 1 to 10, default 2
  everyMs: number;                         // 60000 to 86400000, default 300000
  draft: boolean;                          // default true
  tracker: "github" | "jira" | "linear" | null; // null: the repository's default
  events: Record<"claimed" | "pr" | "done", {
    status: string | null;                 // the file's columns.<event>
    fields: Record<string, string>;        // the file's fields.<event>; {} when none
    comment: string | null;                // the file's comment.<event>
  }>;                                      // all three events are always present
  slack: BotSlack | null;                  // the file's slack block; null when it has none
  watch?: BotWatch;                        // only on a watch bot; the key is absent on every other
  instructions: string;                    // the body, without leading blank lines or trailing white space
};

type BotSlack = {
  mode: "issue" | "answer" | "watch";
  app: string | null;                      // the Slack app's ID (A...); null until Connect Slack writes it
  owner: string | null;                    // the owner's member ID (U... or W...); null until Connect Slack writes it
  channels: string[] | null;               // channel IDs (C... or G...); null: any channel the bot is in
  direct: boolean;                         // takes direct messages; default true; false for a watch bot
  callers: string[];                       // 1 to 50 member IDs (U... or W...) and bot IDs (B...); [] for a watch bot
};

type BotWatch = {
  timezone: string;                        // an IANA name, as written
  files: string[];                         // 1 to 20 paths relative to the primary checkout, with /
  jobs: Record<string, {                   // 1 to 10, by job name
    cron: string;                          // as written, ends trimmed
    minutes: number[];                     // 0 to 59, sorted; likewise the four below
    hours: number[];                       // 0 to 23
    days: number[];                        // 1 to 31
    months: number[];                      // 1 to 12
    weekdays: number[];                    // 0 to 6, Sunday 0
    run: string[];                         // the executable and its arguments
    agent: boolean;                        // give the output to a read-only agent; default false
    post: ("channel" | "owner")[];         // one or both
  }>;
};
```

- An answer bot (`slack.mode` `answer`) answers in the Slack thread: no issue,
  no worktree. Its `level` and `trigger` are `null`, `claim` is `none`,
  `workflow` and `tracker` are `null`, `cap`, `everyMs`, and `draft` hold
  their defaults, and its events write nothing; only `agent`, `slack`, and
  `instructions` come from the file. `check`, `take`, and `verify` refuse it. An `issue`
  bot has every setting of an ordinary bot and its level is never `notify`.
- A watch bot (`slack.mode` `watch`) runs scheduled jobs; see
  [watch bots](bots.md#watch-bots). Like an answer bot, only `agent`, `slack`,
  `watch`, and `instructions` come from its file, and `check`, `take`, and
  `verify` refuse it. Timber runs nothing from `watch`; the app runs each job
  from the primary checkout, with `run` as an argument list, never through a
  shell. A time matches a job, in `timezone`, when its minute, hour, day,
  month, and weekday are each in the job's lists. A watch entry can turn
  invalid while its `digest` stays the same: when a file that a `run` argument
  names appears in the checkout and `watch.files` does not list it.
- Slack IDs are a prefix letter and 8 to 11 uppercase letters or digits. The
  `slack` block is part of the file, so `digest` covers it.

- `path` is absolute. `digest` is the lowercase hex SHA-256 of the file's exact
  bytes, the same bytes `settings` came from; it is `""` when the file could
  not be read (too large, a symbolic link, an invalid name).
- `workflowDigest` is the lowercase hex SHA-256 of what `.timber.toml` adds
  when the bot runs: the workflow's name, the agent `timber open --agent`
  would fall back to (the workflow's `agent`, else the configured `[agent]`
  command and arguments), the repository's `[hooks] post_create`, the
  workflow's `post_create`, and the `[copy_ignored] files` when copying is on. A
  change to any of them changes it, also for bots that name no workflow,
  since ordinary hooks run for every worktree. It is `""` for an invalid
  entry, for a workflow `.timber.toml` does not define, and when the settings
  cannot be read. For a watch bot it also covers the path and bytes of each
  file in `watch.files`, and is `""` when one is missing, over 1 MiB, not a
  regular file, or reached through a symbolic link. Never run a watch bot's job
  on an approval whose pair no longer matches. Treat both digests as opaque:
  approve the pair, and pass both to `take`, which refuses when either no
  longer matches.
- An entry with `error` is invalid and must never run; show the error. It is
  terminal-safe text, not a stable code, and never quotes the file's YAML, but
  it may name a key, field, or placeholder from it, cut short. `name` of an
  invalid entry is the file name made terminal-safe and may not be a valid bot
  name; when the name itself is invalid, `path` is built from that cleaned
  name and may not exist. Two files whose names differ only in case are both
  listed as invalid.
- Comment and field value text keeps its placeholders. Fill them with the
  pattern `/\{[^{}\n]*\}/gu`: each match is one of `{bot}`, `{issue.key}`,
  `{worktree.branch}`, `{pr.url}`, and `{machine}`, and an unset value becomes
  `""`. Instructions are sent as they are, as a prompt chop's text is.
- Text in `settings` passes the chop text rules: one-line values hold no
  control or invisible characters, and instructions, comments, and field values
  hold only line breaks and tabs besides visible characters. `agent` is already
  a clean session name.
- A repository holds at most 100 bot files and each file at most 64 KiB, so a
  record stays under 16 MiB; a typical bot is a few KiB.

### Creating a bot from a template

`timber __app-bot new <template> <name>` writes `.timber/bots/<name>.md` in the
primary checkout from one of `bug-fixer`, `security-fixer`, `dependency-bump`,
`docs-fixer`, `planner`, `review-watcher`, and `column-picker`, creating the
folder when needed. It never overwrites a file and refuses a name another bot
has, ignoring case. It prints one `BotNewRecord` plus newline to stdout and
exits 1 only when the outcome is `failed`.

```ts
type BotNewRecord = {
  schemaVersion: 1;
  outcome: "created" | "failed";
  template: string;           // as given, made terminal-safe
  name: string;               // as given, made terminal-safe
  path: string | null;        // absolute path of the new file; null when failed
  diagnostic: string | null;  // terminal-safe text, not a stable code; non-null only when failed
};
```

It fails for an unknown template, an invalid name, an existing bot, a folder
that already holds 100 bot files, or a `.timber` or `.timber/bots` that is not
a real folder (a symbolic link is never followed). Read `__app-bot list` again
after a create; every template is a valid bot.

### Verifying a merged pull request

A bot's work is done only after its pull request merged and every file it
changed landed as expected. `timber __app-bot verify <name> <worktree>` checks
that for the pull request of one worktree, named by absolute path or exact
branch. `<name>` must be a valid bot in `.timber/bots`; a missing or invalid
bot fails before GitHub or Bitbucket is contacted. It prints one `BotVerifyRecord` plus
newline to stdout and exits 1 only when the outcome is `failed`.

```ts
type BotVerifyRecord = {
  schemaVersion: 1;
  outcome: "verified" | "mismatch" | "not-merged" | "failed";
  // url is the github.com or bitbucket.org link. mergeCommit is the full object ID, except that
  // a Bitbucket run that fails before finding the commit locally gives Bitbucket's 12 characters.
  pullRequest: { number: number; url: string; mergeCommit: string | null } | null;
  mismatched: { path: string; expected: "content" | "deleted" }[]; // sorted by path; empty unless mismatch
  diagnostic: string | null;  // terminal-safe text, not a stable code; non-null only when failed
};
```

- The pull request is looked up in the repository of the worktree's saved
  base remote (the selected remote otherwise), as `__app-reviewers` picks it,
  from the worktree's branch on its upstream's repository on the same host
  (the base repository otherwise). An open one wins; otherwise the newest, as
  on the `__app-pr` card. github.com and bitbucket.org are supported; any
  other remote fails. On Bitbucket a pull request whose source fork was
  deleted is not found, so it reads as `not-merged` with `pullRequest: null`.
- `not-merged`: there is no pull request (`pullRequest` is `null`), or it is
  open or closed without merging (`mergeCommit` is `null`). On Bitbucket,
  `DECLINED` and `SUPERSEDED` count as closed without merging. Poll again later.
- On GitHub, for a merged pull request Timber fetches `mergeCommit` by its object ID,
  with the base history behind it, and `refs/pull/<number>/head` from the base
  remote into the object store only: no ref, tracking ref, or `FETCH_HEAD`
  changes, and no automatic maintenance starts. A base branch deleted since
  the merge does not matter. When both commits are already present it does
  not fetch.
- On Bitbucket, which names commits by 12 characters and keeps no
  `refs/pull/<number>/head`, Timber looks for each commit among the objects
  already present (the worktree's own branch usually holds the head), then
  fetches the pull request's destination branch from the base remote, then,
  if the head is still missing, its source branch from the remote that holds
  it. Branches are fetched by name, into the object store only, as on GitHub;
  an abbreviated hash is never fetched, and a hash that names more than one
  commit fails. A merge commit strategy or fast-forward brings the head with
  the destination branch, so a deleted source branch does not matter. After a
  squash merge whose source branch was deleted, the head must still be on the
  worktree's branch. Changed files come from the pull request's diffstat,
  every page; Timber follows its redirect to the repository's diffstat only
  within the Bitbucket API.
- Timber then compares, for every path the host lists as changed (and the old
  path of a rename), the tree entry (mode and object) at the pull request's
  head with the one at `mergeCommit`. Merge commits, squash merges, rebase
  merges, and Bitbucket's fast-forward merges all verify this way.
- A path that differs is `mismatched`: `expected: "deleted"` when the head has
  no such path but the merge commit does, `"content"` otherwise. When a branch
  was behind its base and the base also changed a changed file, the merged file
  differs from the head even though nothing was lost. Timber then rebuilds the
  merge it expected with `git merge-tree` from the base just before the merge
  (the merge commit's first parent, or as many commits back as the pull
  request had, for a rebase merge; on Bitbucket, as many as the head has that
  the merge commit does not) and the head; when that merges cleanly and
  its whole tree equals the tree of `mergeCommit`, the outcome is `verified`.
  It never guesses: a conflicted merge, or a configured custom merge driver,
  leaves `mismatch`, and the paths reported are those that differ from the
  head.
- `failed` covers a missing or invalid bot, an unknown worktree, a remote
  that is not on github.com or bitbucket.org, no usable GitHub or Bitbucket
  login (the diagnostic names the sign-in to fix, never a token), a GitHub or
  Bitbucket error, a fetch failure (such as a remote that no longer holds the
  merge commit, or on Bitbucket a destination branch deleted since the merge), a
  head commit Timber cannot find, an abbreviated Bitbucket hash that names more
  than one commit here, a merged Bitbucket pull
  request with no recorded merge commit, a branch name from Bitbucket that is
  not a valid Git branch name, and a file list the host cannot give whole (on
  GitHub more than 3,000 files, or fewer listed than the pull request changed;
  on Bitbucket more than 100 diffstat pages). `pullRequest` is filled when it
  was read before the failure.
- Time limits: the GitHub or Bitbucket reads share 30 seconds and each fetch
  has its own 120 seconds. GitHub needs at most one fetch, so a run may take
  about two and a half minutes; Bitbucket may need two (the destination branch,
  then the source branch), so about four and a half minutes.

### Checking a bot

`timber __app-bot check <name> [--skip <key>]...` lists the open issues a
valid bot may take, or, for a `notify` bot, the issues that match. It reads the
tracker and changes nothing. It prints one `BotCheckRecord` plus newline and
exits 1 only when the outcome is `failed`.

```ts
type BotCheckRecord = {
  schemaVersion: 1;
  bot: string;                 // the name as given, made terminal-safe
  digest: string;              // as in BotEntry; "" when the bot could not be read
  workflowDigest: string;      // as in BotEntry
  outcome: "found" | "none" | "failed";
  candidates: BotIssue[];      // issues take may claim, newest first; [] for notify
  matches: BotIssue[];         // notify only: matching issues, newest first
  skipped: { key: string; reason: "claimed" | "skip-list" | "closed" | "blocked" }[]; // newest first
  truncated: boolean;          // more matching issues than the 100 read
  reason: "offline" | "sign-in-needed" | "not-configured" | "not-found" | "forbidden" | "failed" | null; // non-null only when failed
  diagnostic: string | null;   // terminal-safe text, not a stable code; non-null only when failed
};
type BotIssue = { key: string; title: string; url: string }; // key: a GitHub number without #, or a Jira or Linear key
```

- The tracker is the bot's `tracker`, otherwise the repository's
  `default_tracker` (`not-configured` without either). Timber reads it as
  `__app-issues open --label <trigger.label> --status <trigger.column>
  --limit 100`, with `--person-field` for `trigger.field` and a claim field,
  so the same settings, time limit, and failure reasons apply.
- An issue whose `trigger.field` does not hold the signed-in account
  (`me` is not `true`) does not match and is not listed anywhere.
- `claimed`: a worktree of this repository is linked to the issue; someone
  other than the signed-in account is assigned; or the claim is set, which
  means the claim label is on the issue, or the claim field holds anyone. With
  `claim: assignee`, any assignee counts, the account included, so a taken
  issue is never offered again. What Timber cannot read (labels, the field,
  whether an assignee is the account) counts as claimed.
- `blocked`: an open issue that is blocked, or whose block cannot be told
  (`blocked` is not `false` in [`__app-issues`](#blocked-issues)): an open
  issue blocks it in the tracker, or it has a label named `blocked` in any
  case. A link read that failed counts too, so a bot never starts work on an
  issue that may wait on another. When every issue's links are unread, for
  example on a Jira site with issue linking turned off or while GitHub's
  link query fails, every issue is skipped as `blocked` and the outcome is
  `none`; a caller can tell this apart by reading the same list with
  `__app-issues`, where those issues have `blocked: null`. This is checked after `closed` and before
  every other reason, for every level, so a `notify` bot does not match it
  either.
- `skip-list`: an unclaimed issue whose key is among the `--skip` keys, given
  in the tracker's key form (`12` or `#12` on GitHub, any case on Jira and
  Linear). At most 100 keys; an invalid key fails the check.
- `found` means at least one candidate or match; `none` otherwise.
- `trigger.field` and `claim: { field }` read Jira person fields, so a bot on
  GitHub or Linear with either fails before any request. A missing or
  invalid bot, or a workflow `.timber.toml` does not define, also fails
  before any request.

### Taking an issue

`timber __app-bot take <name> <key> --digest <hex> --workflow-digest <hex> [--slack]`
claims one issue for a `stage`, `start`, or `pr` bot and creates its worktree.
Run it inside the repository's turn, as New worktree, once per free slot. It
runs no setup hook, editor, or agent. It prints one `BotTakeRecord` plus
newline and exits 1 only when the outcome is `failed`.

`--slack` takes an open issue that does not match the bot's trigger, such as
one the app made from a Slack message, which has no trigger label. Only a bot
whose `slack.mode` is `issue` takes it; any other bot, an answer bot or one
with no `slack` block, is refused before the digests are compared and before
any tracker request: the outcome is `failed` with the diagnostic "take --slack
needs a bot with slack mode issue.", and nothing is read, written, or created.
Without `--slack`, such an issue is refused as in step 2. Everything else is
as below: the claim, its release on failure, the `claimed` event, and the
record. Timber cannot tell where an issue came from, so any open issue the
check rules allow can be taken with `--slack`; pass it only for an issue the
app made. Make the issue unassigned: an assigned issue is `already-claimed`
by the claim rules in step 2 (for `claim: assignee`, any assignee). A Timber
older than the flag fails with `error: unknown option '--slack'` on stderr;
pass it only when `features` names `slack`.

```ts
type BotTakeRecord = {
  schemaVersion: 1;
  bot: string;                 // the name as given, made terminal-safe
  key: string;                 // as checked, as in BotIssue; the given text cleaned when it is invalid
  outcome: "taken" | "already-claimed" | "stale-digest" | "failed";
  worktree: { path: string; branch: string } | null; // set on taken, and on failed after the worktree was created
  setupSkipped: boolean;       // run `open --setup`: take ran no setup hooks, or could not copy a chosen file
  update: IssueUpdateRecord | null; // the claimed event; null when it writes nothing
  released: boolean;           // take removed its own claim after a failure
  diagnostic: string | null;   // terminal-safe text, not a stable code; null when taken or already-claimed
};
```

In order:

1. `--digest` and `--workflow-digest` are required, each 64 lowercase hex
   characters, from the approved `BotEntry`. When either no longer matches the
   bot file or `.timber.toml`, the outcome is `stale-digest` and nothing is
   read from the tracker, written, or created. Approve again first.
2. The issue is read again with the check's list. It must still be open and
   match; otherwise `failed`, with nothing written (an issue past the 100
   newest matches cannot be taken either). With `--slack` the list leaves the
   trigger out (its label, column, and person field), so it is the 100 newest
   open issues, and the issue need only be open and among them. Take a
   Slack-made issue soon after making it: once 100 newer issues are open, it
   can no longer be taken. An issue the check would skip as
   `blocked` is `failed` too, with nothing written. When it is claimed by the
   check's rules, the outcome is `already-claimed` and nothing is written.
3. The claim, through `__app-issue-update`: the claim label is added, or the
   claim field is set to `me`; for `claim: assignee`, the issue's assignees
   are read again and the signed-in account is added only when there are
   none, otherwise `already-claimed`. `claim: none` writes nothing. A claim the
   tracker refuses is `failed` with nothing created. A claim write that timed
   out (`reason: "offline"` in `__app-issue-update`) or an assignment that
   failed may still have landed, so take tries to remove it, and reports
   `released: true` when that worked. Between two machines,
   the same second's race is accepted: both may claim a label or field, and
   on GitHub both may be added as assignees.
4. The worktree, as `timber new <issue>` without prompts: the generated
   branch name (shortened to `max_generated_branch_name_length` without
   asking), the configured base, the saved base, the issue link, and the
   `[copy_ignored]` files. An
   existing branch of that name, locally or on a remote, refuses. When the
   creation fails, take removes its own claim (label off, field cleared, the
   account unassigned) and reports `released: true` when that worked. When the
   saved base or the issue link cannot be written after creation, the outcome
   is `failed`, `worktree` names the worktree, which is kept, and the claim is
   still released.
5. The `claimed` event, as one `__app-issue-update` with the column, fields,
   and comment. Timber fills the placeholders: `{bot}`, `{issue.key}` (as in
   `key`), `{worktree.branch}`, `{machine}` (the host name), and `{pr.url}` as
   `""`. A comment left blank once filled is not sent; a filled text over
   4,000 characters fails the event. The event's outcome is in `update`, and a
   failed event does not undo the take: the outcome stays `taken`.

When `setupSkipped` is true, run `timber open --setup --workflow <name> --
<path>` (without `--workflow` when the bot names none) in a terminal the person
can see before starting the agent. A bot whose tracker is not Jira fails for a
field trigger or claim as in check, and a `notify` bot fails, before any
request. Time limits: each read and each tracker write (the claim, the event,
a release) has its own, so one take may take about two minutes; a take the
app stops mid-way may leave its claim, so put that issue on the skip list.

As for `__app-arena`, a usage error (an unknown action, a wrong number of
operands, an option another action does not take, or an operand Commander
reads as an option, such as a name starting with `-`) prints a message to
stderr and exits 1 with no record. Pass the
template and name after `--` to be safe:
`timber __app-bot new -- '<template>' '<name>'`.
