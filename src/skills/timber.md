# Timber guide for coding agents

Timber manages Git worktrees: one folder per branch, beside the primary checkout.
This guide matches the installed Timber version. Run `timber --version` to see it.

Do not invent flags. When unsure, run `timber <command> --help`; help is
generated from the same definitions as the commands.

## When to use Timber

- To start work on a new branch in its own folder, run `timber new`, not
  `git worktree add`. Timber picks the folder, saves the branch's base for later
  rebases and cleanup, links the tracker issue, runs the repository's setup
  hooks, and hands the worktree to the Timber app when asked to.
- To work on a branch that already exists, locally or on a remote, run
  `timber open`. It reuses the branch's worktree, or creates one.
- Plain Git commands inside a worktree (commit, diff, status, push) are fine.
  Do not create, move or remove worktrees with plain Git in a Timber repository.
- Do not run `timber done` to remove a worktree unless the person asked you to.

## Create a worktree: `timber new`

```bash
timber new "Fix login bug" --no-agent --no-editor
timber new my-feature --base main --no-agent --no-editor
timber new github:123 --no-agent --no-editor
```

The branch input is one of:

- A sentence, quoted or as plain words. Input with spaces is trimmed,
  lowercased, and each run of spaces becomes one hyphen:
  `"Fix login bug"` makes branch `fix-login-bug`.
- An exact branch name without spaces, such as `feature/API-fix`. It keeps its
  spelling.
- A tracker issue selector: `github:<number>`, `linear:<KEY>` or `jira:<KEY>`.
  Timber reads the issue, names the branch after it (for example
  `GH-123-fix-login`) and links the issue to the worktree. A bare key such as
  `ENG-42` uses the repository's default tracker when one is configured.

Useful options:

- `--base <ref>`: start from this branch, a tag, or a full commit hash, instead
  of the configured base. A remote branch is fetched first.
- `--branch <name>`: with an issue selector, use this branch name. It must
  start with the issue ID and a hyphen, such as `GH-12-` or `ENG-42-`.
- `-c`: allow a closed issue. It does not reopen it.
- `--no-setup`: skip the repository's `post_create` setup hooks. Run them later
  with `timber open --setup <branch>`. Files listed in `[copy_ignored]` are
  still copied from the primary checkout.
- `--workflow <name>` (or `-w <name>`): use a named workflow from the
  repository's `.timber.toml`, which can add its own setup hooks.
- `--assign`: assign the issue to the person's tracker account.

`new` checks the remotes before it creates anything, so it needs network access
when the repository has remotes. When the branch already exists on a remote,
`new` refuses without a terminal and prints the `timber open` command to use.

On success Timber prints the branch and the absolute worktree path. Work in that
path from then on.

## Open an existing branch: `timber open`

```bash
timber open my-feature --no-agent --no-editor
timber open origin/some-feature --no-agent --no-editor
timber open GH-123 --no-agent --no-editor
timber open --setup --no-agent --no-editor -- /absolute/worktree/path
```

`open` takes a worktree path, an exact local branch, an exact remote branch such
as `origin/some-feature`, or a unique ticket prefix such as `GH-123` or
`ENG-42`. It never invents a branch: unknown input is an error. Several matches
without a terminal print the candidates; pick one and run again with its exact
name. `--issue <selector>` links an issue to the worktree. `--setup` reruns the
setup hooks; `--no-setup` skips them when `open` creates the worktree.
When `open` creates a worktree it saves a base: `--base <ref>` (same forms as
`new --base`, but a remote branch is not fetched) or the default `new` would use. If no default is found it warns and
saves none. `--base` is refused for a worktree that already exists; use
`timber base --set <ref> -- <path>` there.

## Agents and editors

You are already the agent. Pass `--no-agent` so Timber does not start another
one, and `--no-editor` unless the person asked for their editor. `--agent`
starts the configured agent in the invoking terminal and fails when that is not
interactive. With an enabled Orca or VS Code editor integration, the agent runs in
an editor terminal instead.

## Inside the Timber app (`TIMBER_APP_HANDOFF`)

When the environment has `TIMBER_APP_HANDOFF` set, you run inside a terminal of
the Timber desktop app. There, a `timber new` or `timber open` that creates a
worktree from an interactive terminal hands the worktree to the app instead of
starting an agent here. The app selects the worktree, opens its session and
starts its own agent; with `--workflow`, it may start that workflow's agent
instead. When the app also sets `TIMBER_APP_HANDOFF_SETUP=1`, the app runs
setup too, and Timber skips it here. Timber prints a line starting
`Opening <path> in the Timber app`.

So inside the app:

- Do not start an agent in the new worktree yourself, and do not pass `--agent`.
- Do not run the setup hooks yourself after a handoff.
- A command run without a terminal, as most agent tool calls are, or with
  `--result-file`, does not hand off. It behaves as outside the app.

## Orchestration (`timber crew`)

The Timber app can have one agent plan a repository's work and hand it to
others. `timber crew` is how agents in the app's terminals take part.

- The **Orchestration board** is the app's screen of a repository's workers.
- A **worker** is a worktree linked to an issue, or one the app made for a task
  with no issue, and the agent working in it.
- The **orchestrator** is the agent in the primary checkout that proposes a plan,
  hands out its tasks and follows them. It is not a worker.
- A **plan** is the list of tasks the orchestrator proposes and a person
  approves.

A worktree linked to an issue shows on the board by itself. It is not in the
plan until it is added.

A person makes a session the orchestrator, with Start or "Plan..." on the
orchestrator's tile on the board. A session cannot make itself one.

These commands work only when the environment has `TIMBER_APP_CREW` set.

| Command | Who may run it |
| --- | --- |
| `ask`, `add` | any session |
| `propose`, `delegate`, `wait`, `send`, `status`, `land` | the orchestrator only |

Files are UTF-8 text, at most 16 KiB, with no secrets. `<worker>` is an issue
(`GH-12`, `ENG-42`, `linear:ENG-42`) or `worker:<name>`.

On exit 3 there is no reply yet, which may take minutes: run the identical
command again, with the file unchanged, so nothing is sent twice. When `send` or
`delegate` says why, after `Not accepted yet:`, tell the person that reason,
with what to press, before you run it again. Tell them again only if it changes.
Exit 4 means there is no app to ask: you are outside the Timber app, or it is too
old or not running. Go on without it if you can, or tell the person. Exit 5 means
the app refused: read the reason and do not just repeat the command. If only the
orchestrator may do it, ask the person to start the orchestrator, or use `add`.

### Any session

- `timber crew ask <file>`: ask the orchestrator or the person at the app the
  question in the file. It prints the answer. After exit 4, ask again later if
  you still need it.
- `timber crew add <worker> [file]`: ask the person to add an issue or
  `worker:<name>` to the orchestrator's plan, for example when told to "put
  issue 12 into orchestration". The optional file is a brief for the task, at
  most 4,000 characters. Prints JSON with `decision` and `text`. Read
  `decision`: exit 0 does not mean it was added. `approved` and `changed` (the
  person edited the task first) mean it was; `rejected` means it was not, and
  `text` may say why. `add` needs a Timber app version that answers it. An older
  one gets exit 4, saying to update the app, and nothing is sent.

### The orchestrator

- `timber crew propose <file>`: send your plan. Prints the person's decision
  (`approved`, `changed` or `rejected`) and their text as JSON.
- `timber crew delegate <worker> <file> [--role <name> | --agent <name>
  [--model <name>]]`: hand out a task. The file is its brief, at
  most 4,000 characters.
- `timber crew wait`: prints one event as JSON: `question`, `opened` (a
  worker's pull request is open), `ready` (its checks and review passed),
  `stuck` (its `text` says why), `finished` (its agent ended without a pull
  request) or `failed`. An older app reports an opened pull request as
  `finished`. Tell the person a pull request can be merged only after `ready`.
  Run one `wait` at a time.
- `timber crew send <worker> <file>`: follow up. Answer a `question` event by
  adding `--question <questionId>`.
- `timber crew status --json`: workers, queue, pull requests, checks and plan
  limits. After an exit 3, the next one may be old: run it once more.
- `timber crew land <worker>...`: ask the app to combine the branches of 1 to 20
  workers into one tested stack. Name only workers of the approved plan whose
  `ready` event arrived. The check takes a while, so expect exit 3 and run the
  identical command again. Prints JSON with `result` (`ready`, `failed` or
  `stopped`), `branch`, `landed`, `setAside` and `text`; exit 0 does not mean it
  passed. A `result` of `ready` means the stack passed its check, not that it is
  approved, pushed or merged: the person still approves it in the app. Send each
  worker in `setAside` a follow-up that gives its `text`, and land again once it
  is `ready`. `land` needs a Timber app version that answers it. An older one
  gets exit 4, saying to update the app, and nothing is sent.

`delegate` and `send` outside an approved plan wait for the person.

### The plan file

`propose` takes a JSON file:

```json
{
  "goal": "Make sign-in reliable",
  "tasks": [
    { "title": "Fix the login redirect", "brief": "Make GH-12 pass, with a test.", "issue": "GH-12" },
    {
      "title": "Log failed sign-ins",
      "brief": "Log each failed sign-in without the password.",
      "newIssue": { "title": "Log failed sign-ins", "body": "Nothing records them today." }
    },
    { "title": "Fix a typo", "brief": "Fix the typo in the sign-in help text.", "branch": "fix-typo" }
  ]
}
```

- `goal`: optional, at most 4,000 characters. A longer one is dropped.
- `tasks`: 1 to 20, in the order they should start. No two for one worker.
- `title`: one line, at most 200 characters. `brief`: at most 4,000 characters.
- Exactly one of `issue`, `newIssue` and `branch`. `issue` names its tracker:
  `GH-12`, `linear:ENG-12` or `jira:ENG-12`, never a bare `ENG-12`. `newIssue`
  has a `title` of one line, at most 200 characters, and an optional `body` of
  at most 8,000; it is made only if the person approves. `branch` is a task
  with no issue: at most 64 letters, digits, `.`, `_` and `-`, starting with a
  letter or digit, and not one that reads as an issue, such as `12` or `abc-12`.
- `agent`, `model` and `effort` are optional. Leave them out unless the person
  asked.

## Read Timber's state as JSON

Never parse Timber's human output or labels. Use the JSON forms:

- `timber ls --json`: one JSON object with the repository and every worktree:
  its `path`, `branch`, `isPrimary`, file `status`, saved `base` and linked
  `issue`.
- `--result-file <path>` on `new`, `open`, `rebase`, `merge`, `base`, `publish`
  and `pr`: writes one JSON outcome to a new file. On `new` and `open` it needs
  `--no-editor --no-agent`. Setup hooks still run unless `--no-setup` is given.

```bash
timber ls --json
timber new "Fix login bug" --no-editor --no-agent --result-file /tmp/timber-new.json
```

The result file must not exist yet: use a new name for each run. Read
`worktree.path` from the result instead of guessing the folder.

## Other commands

- `timber rebase <branch>`: rebase onto the saved base. Conflicts are left for
  you to resolve with `git rebase --continue` or `--abort` in that worktree.
- `timber merge <branch>`: merge the saved base into the branch, keeping commit
  IDs. Use it, not rebase, for a branch others are built on. Conflicts are left
  for `git merge --continue` or `--abort`.
- `timber publish <branch>`: push the branch and set its upstream. Never
  force-pushes, except with `--force-with-lease=<commit>`, which replaces the
  remote branch if it is still at that commit. Never use that flag unless the
  person asks for it.
- `timber pr <branch> --title "<title>"`: publish and open a pull request.
- `timber review publish|show|decide|decisions|sync|list`: shared review reports.
  Run `timber skills get review` before any review of a branch, pull request or
  diff, and before writing, publishing or applying a Timber review.
  `timber review delete` deletes a review for everyone; only when the person asks.
- `timber done <branch>`: remove a worktree and its local branch. Only when the
  person asks. It also deletes the branch's shared review when the person's own
  pull request merged; `--keep-review` keeps it.
- `timber branch delete <branch>`: delete a local branch that has no worktree.
  Only when the person asks. It refuses without a terminal when commits would be
  lost; do not work around that with `git branch -D`.

## Errors

Errors go to stderr and exit non-zero. Read the message: it usually names the
exact command to run next. Do not retry with flags it did not mention.
