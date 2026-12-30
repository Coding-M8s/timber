# Bot files

A bot watches a repository's issue tracker, takes issues with a label or in a
status, and works on them at the level it names. Two other kinds take no
issue: an [answer bot](#slack) answers in Slack, and a
[watch bot](#watch-bots) runs jobs on a schedule. Bots are defined in the
repository, in `.timber/bots/<name>.md`, and committed with the code, so the
whole team shares them. The Timber app runs them; Timber reads and checks the
files, so every teammate's machine reads a bot the same way.

This page describes the file. The app records are in the
[IDE contract](ide-contract.md#bots-for-app-consumers-experimental-v1).

## The file

Settings go in YAML front matter between two `---` lines. Everything after the
second `---` line is the bot's standing instructions, sent to its agent.

```markdown
---
level: start            # notify | stage | start | pr
trigger:
  label: bot:bug        # and/or column
  column: Ready for dev
  field: { Initial Reviewer: me }   # optional narrowing, person fields only
claim: { label: bot:taken }         # assignee | none | { label: <name> } | { field: <name> }
agent: Claude Code      # optional; the default agent otherwise
workflow: review        # optional named workflow from .timber.toml
cap: 2                  # worktrees running at once, 1 to 10
every: 5m               # how often to check, 1m to 24h
draft: true             # pull requests open as drafts
tracker: jira           # optional; the repository's default tracker otherwise
columns:                # optional status moves on events
  claimed: In Progress
  pr: In Review
  done: Done
fields:                 # optional field writes on events
  claimed: { Initial Reviewer: me }
  pr: { Changes: "Draft PR {pr.url}" }
comment:                # optional comments on events
  claimed: "Picked up by {bot} on {machine}."
slack:                  # optional; how the bot behaves in Slack
  mode: issue           # issue | answer | watch
  app: A0456KLMN        # written by the app's Connect Slack
  owner: U012ABCDE      # written by Connect Slack
  channels: [C0123SECR] # optional; any channel the bot is in otherwise
  direct: true          # optional; take direct messages
  callers:              # who may call the bot, 1 to 50
    - U012ABCDE
    - B034FGHIJ
---
You fix small bugs. Reproduce with a failing test first.
```

The file name is the bot's name: 1 to 40 characters, ASCII letters, digits,
`.`, `_`, and `-`, starting with a letter or digit, not ending with `.`, and
not a Windows device name such as `con` or `nul`. Two bot files whose names
differ only in case are both invalid, since a macOS or Windows checkout holds
only one of them.

## Settings

| Key | Required | Default | Meaning |
| --- | --- | --- | --- |
| `level` | yes, except an answer or watch bot | | `notify`, `stage`, `start`, or `pr` |
| `trigger` | yes, except an answer or watch bot | | `label`, `column`, or both (both must hold); `field` only narrows |
| `claim` | no | `assignee`; `none` for `notify` | How the bot marks an issue as taken |
| `agent` | no | the default agent | An agent name from the app's settings |
| `workflow` | no | none | A workflow name: lowercase letters, digits, `-`, `_` |
| `cap` | no | `2` | Worktrees running at once, a whole number from 1 to 10 |
| `every` | no | `5m` | A duration such as `90s`, `5m`, or `1h`, from 1m to 24h |
| `draft` | no | `true` | Whether the `pr` level opens a draft pull request |
| `tracker` | no | the repository's | `github`, `jira`, or `linear` |
| `columns` | no | none | Status to move to on `claimed`, `pr`, or `done` |
| `fields` | no | none | Fields to set on each event, at most 20 per event |
| `comment` | no | none | A comment to add on each event |
| `slack` | no | none | How the bot behaves in Slack and who may call it; see [Slack](#slack) |
| `watch` | only a watch bot | | The scheduled jobs; see [Watch bots](#watch-bots) |

- A `column` is the tracker's status name: the Jira status, the Linear state,
  or the Status field of the GitHub Project Timber reads.
- Moves never go backward: a move to a status the issue is past, such as
  `In Review` on an issue already `Done`, is skipped, and the event's fields
  and comment still apply. On GitHub, setting the Status never closes the
  issue; the app closes it on the `done` event.
- A Linear label a bot adds must already exist in the team or the workspace;
  Timber does not create labels there. GitHub creates a missing label, and
  Jira labels need no setup but cannot hold spaces.
- Fields can be Jira rich text (written from Markdown) or person fields (`me`
  or a person's display name); other field types are refused when written.
- `trigger.field` names one person field, with the value `me`: it matches only
  issues where that field holds the signed-in account.
- A `notify` bot only alerts the person. It may not claim (`claim: none` is
  allowed), and it may not have `agent`, `workflow`, `columns`, `fields`, or
  `comment`.
- A claim label cannot be the trigger label, and a claim field cannot be the
  trigger field, since every claimed issue would then stop matching.

## Slack

A bot that uses Slack has its own Slack app, owned by one person, and a
`slack` block:

| Key | Required | Default | Meaning |
| --- | --- | --- | --- |
| `mode` | yes | | `issue`: a Slack message becomes a tracker issue the bot takes and works at its level. `answer`: an agent answers in the Slack thread, with no issue and no worktree. `watch`: scheduled jobs post what they find; see [Watch bots](#watch-bots) |
| `app` | no | none | The Slack app's ID, written by the app's Connect Slack |
| `owner` | no | none | The app owner's member ID, written by Connect Slack |
| `channels` | no | any channel the bot is in | Channel IDs the bot listens in, or a watch bot posts in; an empty list is invalid |
| `direct` | no | `true` | Whether the bot takes direct messages; refused for a watch bot |
| `callers` | yes, except a watch bot | | Member IDs (people) and bot IDs (other apps) that may call the bot, 1 to 50, no duplicates; refused for a watch bot |

Slack IDs are a prefix letter followed by 8 to 11 uppercase letters or
digits: a member ID starts with `U` or `W`, a bot ID with `B`, a channel ID
with `C` or `G`, and an app ID with `A`. Anything else, such as `u012abcde` or
a direct message channel `D0123ABCD`, makes the file invalid, and the error
names the value.

- `mode: issue` keeps every other rule: `level` and `trigger` are required,
  and the level must be `stage`, `start`, or `pr`, not `notify`.
- An `answer` bot has no `level`, `trigger`, or `claim`. Besides `slack`, it
  may only set `agent`, and it needs instructions. `__app-bot check`, `take`,
  and `verify` refuse it. Any other key, such as
  `level`, `workflow`, `cap`, or `columns`, makes the file invalid, naming it.
- The block is part of the file, so changing it, even one caller, changes the
  digest and the bot waits for approval again.

## Watch bots

A watch bot runs commands on a schedule and reports what they find. Nobody
calls it, and it takes no issue. The Timber app runs the jobs; Timber reads the
file and runs nothing from it.

```markdown
---
agent: Claude Code          # optional; the default agent otherwise
slack:
  mode: watch
  channels: [C0123SECR]     # where jobs post
watch:
  timezone: America/New_York
  files: [.timber/watch/vulnerabilities.ts]
  jobs:
    early-warning:
      cron: "*/15 8-19 * * 1-5"
      run: [bun, .timber/watch/vulnerabilities.ts, early-warning]
      post: [channel, owner]
    hourly:
      cron: "0 * * * *"
      run: [bun, .timber/watch/vulnerabilities.ts, hourly]
      agent: true
      post: [owner]
---
Keep only posts that point to a real vulnerability.
```

`slack.mode: watch` and the `watch` block require each other. Only `agent`,
`slack`, and `watch` are allowed at the top level, and `slack.callers` and
`slack.direct` are refused.

| Key | Required | Default | Meaning |
| --- | --- | --- | --- |
| `watch.timezone` | yes | | An IANA time zone name such as `America/New_York` or `UTC`; not an offset |
| `watch.files` | yes | | 1 to 20 files that approval covers; see [What approval covers](#what-approval-covers) |
| `watch.jobs` | yes | | 1 to 10 jobs by name: lowercase letters, digits, and `-`, at most 40 |
| `cron` | yes | | When the job runs, in the time zone |
| `run` | yes | | A list of the executable and its arguments, 1 to 50 entries of at most 4,000 characters each, never a shell command line |
| `agent` | no | `false` | Whether the output goes to a read-only agent with the bot's instructions |
| `post` | yes | | `channel`, `owner`, or both; `channel` requires `slack.channels` |

Jobs run from the primary checkout. Instructions are required when any job
sets `agent: true`.

A `cron` has five fields: minute (0 to 59), hour (0 to 23), day of month (1 to
31), month (1 to 12), and day of week (0 to 7, where 0 and 7 are Sunday). Each
takes numbers, `*`, lists (`1,15`), ranges (`8-19`), and steps (`*/15` or
`8-19/2`); a step is at most the field's largest number, and the whole text at
most 400 characters. Names such as `mon`,
macros such as `@hourly`, and anything else are invalid. One of day of month
and day of week must be `*`: standard cron treats the pair as "either" when
both are set, which Timber does not pass on.

### What approval covers

Approval of a watch bot covers its file, the `.timber.toml` settings any bot's
approval covers, and the path and bytes of each file in `watch.files`. When a
listed file changes, the bot waits for approval again.

- Each entry is a path relative to the primary checkout, written with `/`, with
  no `.` or `..` parts, at most 400 characters. A path that leaves the checkout
  makes the file invalid.
- Each must be a regular file of at most 1 MiB. A missing or larger file, or one
  reached through a symbolic link, leaves the bot listed but impossible to
  approve.
- A `run` argument that names a file in the checkout, alone or after its first
  `=` as in `--preload=./setup.ts`, must be listed, or the file is invalid. A
  symbolic link, such as one in `node_modules/.bin`, cannot be listed: run the
  tool through `bunx` or `npx`, or name the real file.
- **List the files your scripts import too.** Timber does not find them: not
  imports, not files inside a directory argument, not what a package script or
  an inline `-e` program reads. A change to an unlisted file does not ask for
  approval again.

## Placeholders

Comments and field values may hold these placeholders, filled in when the
event happens: `{bot}`, `{issue.key}`, `{worktree.branch}`, `{pr.url}`, and
`{machine}` (the host name). A placeholder with no value yet, such as
`{pr.url}` on `claimed`, becomes empty. Anything else in braces with no line
break inside, such as `{foo}`, makes the file invalid. There is no escape; a
lone `{` or `}` is plain text.

## What makes a file invalid

An invalid bot is listed with its error and never runs. Timber refuses rather
than guesses, because a bot runs unattended:

- a key it does not know, at any level, such as a misspelled `colum`;
- a value of the wrong type, such as `label: 123` (put it in quotes) or
  `draft: yes` (use `true` or `false`);
- YAML aliases, unknown YAML tags, or duplicate keys;
- a control or invisible character (an escape sequence, a bidirectional
  override) anywhere in the settings or instructions; instructions, comments,
  and field values may hold line breaks and tabs;
- no instructions at `stage`, `start`, or `pr`, for an answer bot, or for a
  watch bot with a job that sets `agent: true`;
- a watch bot that breaks a rule in [Watch bots](#watch-bots);
- a `slack` block with a bad ID, no callers (except a watch bot) or more than
  50, a caller or channel named twice, `mode: issue` at level `notify`, or an answer bot with
  any key besides `slack` and `agent`;
- instructions over 10,000 characters, a comment or field value over 4,000, a
  label, status, or field name over 100, a field name with `=`, or one field
  named twice on an event;
- a file over 64 KiB, not valid UTF-8, or a symbolic link.

A repository may hold at most 100 bot files; past that the whole list fails,
and New bot refuses to add one.

## Taking an issue

On each check, an issue is offered to a bot only when it is open, matches the
trigger, holds the signed-in account in `trigger.field` (when set), and is not
already taken. Taken means a worktree in this repository is linked to it,
someone else is assigned, or the bot's claim is set: the claim label is on it,
or the claim field holds someone. With `claim: assignee`, any assignee counts,
you included, so an issue is taken once. A blocked issue is never offered or
taken: an open issue blocks it in the tracker, it has a label named `blocked`
in any case, or Timber could not tell. A Jira site with issue linking turned
off never offers a bot any issue, since no issue's blockers can be read.
Timber reads the 100 newest matching issues per check.

Taking an issue re-reads it, claims it, creates its worktree as `timber new`
would (the generated branch name, the configured base, and the issue link),
and then applies the `claimed` column, fields, and comment. Setup hooks do not
run during the take; the app runs them in a terminal you can see. When the
worktree cannot be created, the bot removes its own claim again. A
`trigger.field` or a `claim: { field }` needs Jira, the only tracker with
person fields.

A bot runs only with the file and the `.timber.toml` settings that were
approved: its workflow's agent (or the configured agent it falls back to) and
setup hooks, the repository's own setup hooks, and the `[copy_ignored]` files
when copying is on. When any of them changes, the
bot waits for approval again. A watch bot's approval also covers its
[listed files](#what-approval-covers).

## Templates

The app's New bot writes one of these, with `timber __app-bot new`:

| Template | Trigger | Level | Instructions ask for |
| --- | --- | --- | --- |
| `bug-fixer` | label `bot:bug` | start | Failing test first, minimal fix, stop if not reproducible |
| `security-fixer` | label `bot:security` | start | Patch or bump to a safe version, test, cite the CVE |
| `dependency-bump` | label `bot:deps` | pr (draft) | Bump, fix breakage, run tests |
| `docs-fixer` | label `bot:docs` | pr (draft) | Docs only, no code |
| `planner` | label `bot:plan` | stage | Write `PLAN.md` in the worktree, no code |
| `review-watcher` | column In Review, field Initial Reviewer: me | notify | none (no agent) |
| `column-picker` | column Ready for dev | start | As `bug-fixer`, triggered by column |
