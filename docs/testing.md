# Running tests

Use pinned Bun 1.4.5 and locked dependencies. Git, Python 3, and Bash are needed
for real-repository, PTY, and Bash completion fixtures. Zsh and Fish completion
and `shell-init` tests are skipped when that shell is not installed; CI installs both.
PowerShell completion and `shell-init` tests run where `pwsh` is installed, and in both
Windows PowerShell 5.1 and PowerShell 7 in Windows CI.

```bash
bun run test                             # the tests close to your change, for this OS
bun run test tests/done-*.test.ts        # the files you name
bun run test --base HEAD~1               # compare with another commit
bun run test --list                      # print the choice, run nothing
bun run test:serial tests/done.test.ts   # one file at a time, for debugging
```

Run only related tests locally, people and agents alike, and leave the rest to CI,
which runs every test meant for each OS. `--all` runs every test for this OS: it is
for CI, and slow on Windows.

Plain `bun test` stops at once, because Bun would start every file. A name that
matches no test file is an error, never a full run. A run stops after 5 minutes
(20 with `--all`; change it with `--limit <minutes>`) and names the files that were
running.

## What "related" means

`scripts/test-selection.ts` compares your branch and uncommitted files with the
merge base of `origin/main` and picks:

- changed test files;
- tests that import a changed file, or name a changed script or fixture;
- tests that reach a changed file through the CLI, listed under `coverage` in
  `tests/platforms.ts`, since an import cannot show that;
- for code that no test touches directly, the tests of its nearest importers.

A file that more than 25 test files use directly, such as `tests/helpers/git.ts`,
selects only a few smoke tests, and the run says so. Tests that only reach a change
through other modules are not run either: CI finds those. `bun test --changed` is
not used, because it selects about 170 of 250 files for a typical change and none for
`src/index.ts`.

Changed tests always run. The others are added quickest first until the recorded Linux
times in `tests/timings.json` reach a budget (90 seconds of test time on Windows, 300
elsewhere). The runner lists the files it leaves to CI, so you can name one that matters.

## Which tests run on which OS

`tests/platforms.ts` is the one list, read by local runs and by every workflow. A
file that is not in it runs on every OS. When only some tests in a file cannot run
on Windows, use `posixTest("<reason>")` from `tests/helpers/platform.ts` for those.
Write tests that work on Windows where you can:

- Use the `git()` helper, which returns paths in the system's own form (Git prints
  `C:/dir`, Timber `C:\dir`).
- A fake `git` that is a `#!/bin/sh` script cannot start on Windows.
- Windows allows no newline, tab or other control character in a file name:
  `portableName()` replaces them there.
- Use `quoted()` for a path in a printed command, `expectPrivate()` instead of
  comparing mode bits, and `makePrivate()` for private storage that a test writes itself.
- Link to a folder with `symlink(target, path, "junction")`. Windows allows a link to a
  file only for administrators and in developer mode.

## How a run works

The runner starts `bun test --parallel`. Bun starts one isolated
worker per CPU core; each file gets a fresh global, module registry, environment,
and preload. Tests within a file stay sequential. Do not add `--concurrent` or
`--no-isolate`: tests change environment variables and mocks.

The 30-second per-test timeout (120 on Windows and macOS, where starting a process or the CI machine is slower) exists because spawn-heavy tests can exceed Bun's
5-second default on a loaded machine. Bun 1.4.5 ignores a `timeout` key in
`bunfig.toml`, so the flag lives in `scripts/test.ts`. Subprocess hang guards in
tests use 30 seconds for the same reason; keep short limits only where a test
checks a deadline itself.

## Keeping the suite small

The suite is CPU-bound: most cost is temporary Git repositories and CLI spawns.
Before adding a test:

- Put per-case logic in an in-process unit test. Use a real-repository CLI test
  only for behavior that needs real Git state and the full command path.
- Do not add a `test.each` row through the CLI when the new row takes the same
  code path as an existing one. Name the code path the row covers in review.
- Keep each test file under about 10 seconds when run alone; split slow files by
  theme and share fixtures through `tests/helpers/`.
- Never wait on a fixed sleep for something you can observe.

Tests never use your keyring: the preload replaces it in the test process and
sets `TIMBER_KEYRING=off` for child processes. `Bun.spawn` does not see that
change on its own, so pass `env: { ...process.env }` to it.

The protections in `AGENTS.md` (Git mutations, local-work preservation for `done`)
keep at least one real-repository test each.

## Manual VS Code terminal smoke

Automated tests cover the VS Code integration with a simulated extension host.
Before calling it supported, run this by hand on Linux x86_64 with a local VS
Code and record the VS Code version and results:

1. `bun run package:extension`, then
   `code --install-extension vscode-extension/timber-terminals-0.1.0.vsix`.
2. In a scratch repository, configure `[editor]` with `command = "code"`,
   `args = ["--new-window"]`, `enabled = true`, `integration = "vscode"`, an
   enabled `[agent]`, and a `post_create` hook that prints and sleeps.
3. `timber-dev new smoke-one`: a window opens on the new worktree with
   `Timber setup` and `Timber agent` terminals, both in that worktree. Both stay
   open at a shell prompt after their task ends.
4. Repeat with `wait_for_setup = true` and a failing hook: no agent terminal
   starts, and Timber prints the setup retry.
5. Uninstall the extension: Timber prints the install hint before creating a
   branch or worktree. Disable it instead: VS Code still lists it, so
   Timber opens the window, then stops after 30 seconds without an answer and
   creates no terminal.
6. Open a new worktree in an untrusted folder: Timber stops at readiness with
   the Restricted Mode message and creates no terminal. Add the worktrees
   folder with Manage, then Add Folder, and check that a brand-new worktree
   then runs setup and the agent on the first try. VS Code 1.147 and later
   share trust across profiles, so this also trusts the folder in your normal
   VS Code; remove it afterwards from Workspaces: Manage Workspace Trust.
7. Check `/tmp/timber-vscode-$(id -u)` is mode 0700 and empty afterwards.

[Exact commands for an isolated, headless run](editor-terminals.md#timber-052-smoke-with-exact-commands)
are recorded with their results.

## CI

Every pull request runs all tests meant for Linux and Windows, so a failure on the
other one shows there. Both split them into parts that run side by side, and also check
types and the build. Selected macOS tests run on demand and for releases. The slower standalone `.exe`
acceptance runs on `main`, on demand, and for releases.

When a change affects an OS you cannot test, open the pull request as a draft, record
in it what is still to be checked or changed on which OS, and mark it ready only once
that is done.
