# Multiple Linear and Jira credentials

Timber can save several Linear personal API keys and several Jira email/token
pairs, and select one per repository. One saved entry is the default, used by
every repository without its own selection. Adding another entry never changes
what other repositories use.

## Where secrets are kept

Linear API keys, Jira API tokens and the Bitbucket API token are kept in the
system keyring: Keychain on macOS, the Secret Service (GNOME Keyring, KWallet)
on Linux and Credential Manager on Windows. Each item has the service `timber`
and an account such as `linear:<id>`.

Labels, Jira sites, account emails and repository selections stay in Timber's
private files, never in `.timber.toml`, the global `config.toml`, logs or
diagnostics:

- `${XDG_CONFIG_HOME:-$HOME/.config}/timber/credentials/linear.json`
- `${XDG_CONFIG_HOME:-$HOME/.config}/timber/credentials/jira.json`
- `${XDG_CONFIG_HOME:-$HOME/.config}/timber/credentials/bitbucket.json`

They are owner-only files outside every Git worktree, with locked, atomic
publication on Save.

The keyring keeps a key out of a file that anything running as you can read,
such as a coding agent. It is not a wall between your own programs: a program
running as you can still ask the keyring for it.

## Moving saved logins

A login saved by an earlier release moves on first use. After a command has used
it, and before Timber starts an agent, editor or setup script, Timber writes the
secrets in that file to the keyring, reads them back, and only then rewrites the
file. If any step fails, the file stays as it was. `timber setup` moves the
logins it opened when you Save.

## When the files keep the secrets

Timber uses the plaintext files as before, and `timber setup` says so and why,
when:

- there is no usable keyring, or it is locked and stays locked;
- `CI` is set, or the session is over SSH (`SSH_CONNECTION` or `SSH_TTY`);
- `TIMBER_KEYRING=off` is set.

CI and SSH sessions never write to the keyring, even where one works. A login
that already moved is still read from it there, which can open an unlock dialog
on the desktop. Replacing such a login over SSH saves the new secret in the
file. `TIMBER_KEYRING=off` stops every keyring call, so moved logins cannot be
read while it is set.

A keyring may ask you to unlock it. After a move fails, Timber waits a day before
it tries again on its own; `timber setup` asks whenever you Save.

## When a login cannot be read

A command that needs a moved login the keyring does not give back stops and names
the service and account. Unlock the keyring in a desktop session, set the
environment override, or run `timber setup` and replace the login. Cron jobs,
services and sandboxes that cannot reach the keyring need the override:
`LINEAR_API_KEY`, `JIRA_EMAIL` with `JIRA_API_TOKEN`, or `BITBUCKET_EMAIL` with
`BITBUCKET_API_TOKEN`. On macOS, Keychain may ask again after Timber is updated.

## Entries and labels

Each saved entry has a short, non-secret label, such as `acme` or `personal`, so
you can tell workspaces and accounts apart without revealing a key. The first entry
is named `default` automatically. Setup asks for a label when you add another one.
Labels use 1-32 lowercase letters, digits, hyphens or underscores.

Jira entries belong to one normalized site URL and token mode (unscoped, or scoped
to a cloud ID). Two logins for the same site and mode need different labels; a
different site or mode keeps its own independent entries. Jira menus show each
entry's label and Atlassian email, never its token.

## Repository selection

A repository is identified by its shared Git directory. The primary checkout and
all of its linked worktrees therefore share one selection, wherever you run setup.
A separate clone is a different repository, and moving a checkout's `.git`
directory needs a new selection. Remote names and URLs are not used.

At lookup time Timber resolves credentials in this order:

1. An explicit environment override, unchanged from single-entry behavior:
   `LINEAR_API_KEY`, or a complete `JIRA_EMAIL` and `JIRA_API_TOKEN` pair. Blank,
   invalid or partial overrides fail without falling back to saved entries.
2. The entry this repository selected.
3. The default entry (for Jira: the default for that site and mode).

Timber never tries entries in turn. If the default belongs to a different
workspace or account, the lookup fails like any other credential error; run
`timber setup` in that repository and select the right entry.

## Adding another entry

Choose "Add another" in the Linear or Jira login menu of `timber setup`. In
repository setup, Timber then asks whether this repository should use the new
entry. Answering no leaves this repository on the default.

Every other repository keeps what it used before: its own selection, or the
default. This suits working in many repositories with one main account, such as
open source contributions alongside a work workspace: save the main account first
(it becomes the default) and select the other entry only where it is needed.
Machine-default setup (`timber setup --global`) can add, replace and remove
entries and change the default, but does not select one for any repository.

## The default entry

The first saved entry is the default. Choose "Make ... the default" in setup to
change it; repositories with their own selection are unaffected. To keep a
repository on the current default even if the default changes later, select that
entry explicitly for the repository.

## Changing and removing entries

Repository setup can switch this repository to another entry, replace an entry's
secret, or stop selecting an entry so this repository uses the default again,
while keeping the entry saved for other repositories.

Removing an entry deletes it for every repository. When other repositories
selected it, setup says how many and asks for confirmation first; their selections
are cleared and they use the default. Removing the default makes the next saved
entry the default, and setup says which one.

Removing or replacing a login also deletes its keyring item. Where the keyring
does not confirm that, Timber names the item so you can delete it yourself.

All changes are drafts until Save. Cancelling or a failed save restores the
previous credentials and selections.

## Compatibility

A store holding only a single `default` entry and no selections, with its secret
in the file, keeps the original single-entry format, so older Timber releases can
still read it. Adding a labeled entry or a repository selection writes a newer
format that older releases refuse with a storage error rather than guessing. So
does moving a secret into the keyring: older releases cannot read a login after
it moved.
