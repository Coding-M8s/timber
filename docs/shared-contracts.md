# Code map and shared contracts

The [CLI contract](cli-contract.md) defines behavior. TypeScript declarations live
in source; update them and their consumers together when a shared interface changes.

| Module | Responsibility |
| --- | --- |
| [index.ts](../src/index.ts) | Process I/O and concrete service wiring |
| [cli.ts](../src/cli.ts) | Commander definitions, dispatch, and exit status |
| [types.ts](../src/types.ts) | Repository, worktree, configuration, and operation results |
| [services.ts](../src/services.ts) | Injected command services, handlers, and context |
| [commands](../src/commands) | Command orchestration through narrow service interfaces |
| [git](../src/git) | Discovery, refs, worktree identity, creation, rebase, merge, and cleanup |
| [config.ts](../src/config.ts) | Strict global/repository configuration and precedence |
| [setup](../src/setup) | Interactive drafts and private, atomic configuration saves |
| [jira](../src/jira) | Ticket lookup and private credential storage |
| [linear](../src/linear) | Issue lookup and private credential storage |
| [credential-selection.ts](../src/credential-selection.ts) | Credential labels, repository identity, and per-repository selection |
| [hooks.ts](../src/hooks.ts) | Trusted shell hooks and context environment |
| [editor.ts](../src/editor.ts), [agent.ts](../src/agent.ts) | Separate editor and foreground agent launching |
| [editor-terminals](../src/editor-terminals) | Orca and VS Code terminal handoff and private runner protocol |
| [app-handoff.ts](../src/app-handoff.ts) | Handing a created worktree to a Timber app terminal |
| [app-crew.ts](../src/app-crew.ts) | Request and reply files between agents in Timber app terminals and the app |
| [app-crew-commands.ts](../src/app-crew-commands.ts) | What each `timber crew` command checks, sends and prints |
| [arena](../src/arena) | Attempt selection, planning, records, and recovery |
| [backup](../src/backup) | Private worktree snapshots, records, verification, restore, listing, and confirmed deletion |
| [completion](../src/completion) | Read-only candidate lookup and shell adapters |
| [shell-init](../src/shell-init) | Shell functions that move the terminal into a worktree, and the file they read |
| [review](../src/review) | Review documents, decisions and their hidden refs |
| [skills](../src/skills) | The guide for coding agents, the review guide's mode from `TIMBER_AGENT_REVIEWS` and `TIMBER_REVIEW_PUBLISH`, the stub skill, and the folders it is installed in |

## Boundaries

`runCli(argv, { context, handlers })` accepts arguments without executable/script
prefixes and returns a numeric status without exiting. `context.cwd` starts discovery;
Git services then use the discovered repository and executable/argument arrays.
Command modules receive only the services they need. Production wiring stays in
`index.ts`; tests inject functions directly.

`new` checks for existing branches through the injected
`inspectNewBranchCollision` service (read-only; unreachable remotes are reported
as unknown, never absent). It may materialize an existing remote branch only by
calling the injected `openExisting` handler, which production wires to the same
`open` handler. Tests use the service double's default (no collision) and inject
`openExisting` where needed.

Paths in domain models are absolute. `commonGitDir` identifies the repository;
current and primary worktree roots can differ. Keep unknown, ambiguous, detached,
and missing states explicit. A selected worktree or previous inspection never
replaces fresh identity and preservation checks before mutation.

Configuration scopes are validated independently. Optional tables replace whole
lower-scope tables; workflows and Arena presets merge by name. Keep commands and
arguments together. Secrets belong in the private credential store or environment.

Choosers return an offered stable value or `null`. Validate selections and keep
cancellation mutation-free. Agent launch eligibility and chooser eligibility are
computed separately; use the existing helpers rather than duplicating CI rules.

Foreground agents own the invoking terminal until exit. Orca and VS Code handoff
observe startup and required setup, leaving agent lifetime to the editor. Arena uses sequential
foreground agents. See [launch behavior](cli-contract.md#interactive-agent-launching-02)
and [editor terminal recovery](editor-terminals.md#failures-and-recovery).

The private runner's process identity keeps Linux kernel start ticks unchanged.
The beta macOS arm64/x86_64 path reads `proc_pidinfo` through Bun FFI and
preserves kernel start seconds/microseconds, refusing missing, truncated, mismatched,
or zombie records. PID-only and whole-second fallbacks are not accepted. Native
macOS release checks run natively; desktop integration and broader OS compatibility
remain under test. See [macOS beta](releases.md#macos-beta).

Saved bases belong to private Git-admin metadata; workflows are never saved. Arena adds
versioned manifests, task digests, reciprocal worktree UUIDs, and invocation locks.
Preserve existing record versions and exact recorded configuration during recovery;
never reinterpret a previous run through a current model catalog. Metadata membership
is not permission to delete work. Recovery backups live in `<commonGitDir>/timber/backups/` with a
versioned record and a private `refs/timber/backups/<id>` ref. A file copy adds a manifest digest; a
paused-rebase snapshot keeps its files as Git objects under that ref. Only a renamed, verified
directory is a usable backup. See
[backups](cli-contract.md#worktree-recovery-backups-119) and their
[list, deletion and done lifecycle](cli-contract.md#backup-list-deletion-and-done-lifecycle-120);
listing or storage membership is not deletion authorization. See [saved bases](cli-contract.md#saved-worktree-bases-79),
[Arena creation](cli-contract.md#arena-creation-post-10-tim-20), and
[resume](cli-contract.md#arena-resume-tim-21), and
[winner selection](cli-contract.md#arena-pick-tim-22).

## Tests

[createServiceDouble](../tests/helpers/services.ts) rejects unspecified calls, so a
command test cannot accidentally report a successful Git operation. Fixtures are
fresh per call. Use these at command boundaries and temporary real repositories
from [helpers/git.ts](../tests/helpers/git.ts) for Git mutations. Failure tests
must assert files and refs remain intact.

Run `bun run typecheck`, `bun run test`, and `bun run build` after shared changes.
Release checks are in [releases.md](releases.md).
