# Checks in a native cleanup apply

What `__ide-done apply` reads and checks, and what [issue #398](https://github.com/Coding-M8s/timber/issues/398)
kept, merged or dropped. `timber done` runs the same checks as before; it only
runs independent reads at the same time.

A **full check** reads everything again from nothing (repository, settings,
registered worktrees, identity, status, in-progress operation, `HEAD`, branch,
saved and resolved base, integration, file contents) and compares it with the
approved snapshot.

The snapshot binds the repository, the target path and folder, `HEAD`, the
branch, the base, the options, the review to delete, the changed files and their
contents, and the `pre_delete` hooks.

## In order

| Step | Before | Now | Why that is safe |
| --- | --- | --- | --- |
| First full check | Read for the result record, then read again to compare | Merged: one read | Nothing ran between the two reads. |
| Repository discovery for cleanup | Again | Dropped when apply runs from the primary worktree | The first check had just discovered it. From a linked worktree it is still discovered again from the primary. |
| Cleanup's first evidence | Every local read again, plus live upstream state | Merged: the first check's local evidence; only the upstream state is added | Nothing ran between them. |
| Base fetch | Fetched | Kept | |
| Evidence after the fetch | Always read again for a remote base | Read again only when the base moved | Without new commits the evidence cannot differ by the base, and the final full check repeats every local read. With hooks, a full check also runs before them. |
| File fingerprint for the discard | Captured, then compared | Dropped | The snapshot binds the fingerprint, taken earlier, at preview time. |
| Check at the discard decision | Full check, only when a discard needed confirming | Merged into the check before hooks | Without hooks only reads separate it from the final check. |
| Check before `pre_delete` hooks | Only through the discard decision | Full check, whenever hooks exist | Hooks never run on a target that no longer matches the approval, including one that changed while the base was fetched. |
| Local reads after hooks | Read, then compared with the earlier evidence | Merged into the final full check, whose evidence is compared the same way | Same reads, later. When the remote no longer had the saved base, it is still read separately, because the preview resolves the cached base. |
| Live upstream state after hooks | After the local reads | Kept, now read before the final full check and judged after it | A change to the worktree made by then is caught by the check. Less time passes between this read and removal than before. |
| Fingerprint comparison | After the upstream read | Merged into the final full check | The snapshot binds the fingerprint. |
| Full check right before `git worktree remove` | Full check | Kept | This is the last check before removal. |
| Removal verification | Path and registration | Kept | |
| Branch deletion | Direct ref, tip, base, integration or live upstream, checkout before and after | All kept | |

Within one read, the in-progress operation check uses the Git directory that the
identity check already verified instead of asking Git again. When the base has
not moved since the preview, Git is no longer asked whether the approved base is
an ancestor of the current one.

## What the preview does not bind

The preview does not fetch and holds no upstream state, so an upstream branch
that is deleted or pushed between the preview and apply is not refused: apply
judges the upstream it finds.

While apply runs, including during a `pre_delete` hook, a changed upstream is
refused as before where removal depends on it: the upstream branch was deleted
when apply read it, or the branch is published, not integrated, and nothing is
being discarded. An integrated branch, or an approved discard of modified or
unpublished work, does not depend on the upstream, so it is not read again before
removal.

A change made by a hook is now reported by the final full check
(`Worktree, files, settings or repository changed`), where an earlier step could
report a more specific message before.

## Tests

`tests/machine-done-checks.integration.test.ts` refuses a changed file, commit,
branch, base, setting and upstream, checks that the full check is the last read
before removal, and holds one apply to a limit of Git processes.
