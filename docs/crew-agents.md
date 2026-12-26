# Crew agent tests

What each agent's shell tool does with the things
[`timber crew`](ide-contract.md#crew-commands-experimental-v1) needs, tested
with a throwaway probe on 2026-12-26, Linux x86_64. A script left a request in
a private folder and a stand-in for the app answered it. All five agents were
installed and signed in.

| Agent | Version | Variables reach its shell | Writes a 0700 folder and reads the reply | A command that blocks |
| --- | --- | --- | --- | --- |
| Claude Code | 2.1.358 | yes | `/tmp` and `$XDG_RUNTIME_DIR` | moved to the background at 120 s, still running at 660 s |
| Codex | 0.179.0 | yes, unless its environment policy is trimmed | `/tmp` only; `$XDG_RUNTIME_DIR` is read-only | the tool returns at 10 s, the command keeps running (660 s) |
| Antigravity (`agy`) | 1.6.4 | yes | `/tmp` only; `/run/user` is hidden | the tool returns within 10 s, the command keeps running (660 s) |
| OpenCode | 2.4.1 | yes | `/tmp` and `$XDG_RUNTIME_DIR` | moved to the background at 120 s, still running at 660 s |
| Grok Build | 1.0.116 | yes | `/tmp` and `$XDG_RUNTIME_DIR` | moved to the background at 30 s, ran until the headless run ended at about 640 s |

How it was tested:

- Variables: two interactive sessions of each agent open at once, started with
  different values. Each saw its own, also where a background server started by
  the first session served the second (OpenCode).
- Folders and blocking: headless runs (`claude -p`, `codex exec --sandbox
  workspace-write`, `agy -p`, `opencode run`, `grok -p`) with default tool
  settings. Blocking limits were not measured in interactive sessions. Grok
  Build's end at about 640 s is headless mode stopping its wait after 600 s.
- No command had a terminal on its standard output.
- Hard links, which Timber uses to leave a request, were checked inside the
  Codex and Antigravity sandboxes.

The built `timber crew ask` was then run from inside headless Codex
(workspace-write) and Antigravity against a stand-in app that answered after
20 seconds, long enough for both to background the command. Both printed the
answer and exited 0. Antigravity's sandbox hides folders outside its workspace,
so a source checkout elsewhere cannot run there; `~/.local/bin/timber` can.

Codex passes its whole environment on by default. With
`shell_environment_policy.inherit = "core"` it drops the app's variables, and
`timber crew` then says it is outside the app. A Codex the app starts is given
`-c shell_environment_policy.set.TIMBER_APP_CREW="<folder>"`, which works under
that policy. A Codex a person starts in an app terminal needs the default
policy.
