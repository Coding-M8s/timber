/**
 * The one place that says which test files belong to which OS, and which tests cover code they do
 * not import. `bun run test` and every CI workflow read it. A file that is not listed runs on every
 * OS. For a single test inside a file that runs everywhere, use `posixTest` from helpers/platform.
 */
export type Os = "linux" | "darwin" | "win32";

export const platformFiles: Record<string, { os: readonly Os[]; reason: string }> = {};

/** Tests of a change too shared to run every test near it: one pass over the real commands. */
export const smokeFiles: readonly string[] = [
  "tests/cli.test.ts", "tests/dependencies.test.ts", "tests/repository.test.ts", "tests/workflow.integration.test.ts",
];

/** Test files (glob) that reach source through the CLI, and the source (globs) they are closest to. */
export const coverage: Record<string, readonly string[]> = {
  "tests/agent.integration.test.ts": ["src/agent.ts"],
  "tests/app-crew.integration.test.ts": ["src/app-crew.ts", "src/app-crew-commands.ts"],
  "tests/app-handoff.integration.test.ts": ["src/app-handoff.ts"],
  "tests/arena-result-file.integration.test.ts": ["src/arena/report.ts", "src/commands/arena-new.ts"],
  "tests/backup-lifecycle.integration.test.ts": ["src/backup/lifecycle.ts", "src/commands/backup.ts"],
  "tests/base-association.integration.test.ts": ["src/git/base-metadata.ts"],
  "tests/base-command.integration.test.ts": ["src/commands/base.ts"],
  "tests/cli.test.ts": ["src/index.ts", "src/cli.ts"],
  "tests/commit-base.integration.test.ts": ["src/git/commit-base.ts"],
  "tests/completion-*.test.ts": ["src/completion/*.ts"],
  "tests/completion.integration.test.ts": ["src/completion/*.ts"],
  "tests/credential-keyring.integration.test.ts": ["src/platform/keyring*.ts", "src/platform/stored-secret.ts"],
  "tests/dependencies.test.ts": ["package.json"],
  "tests/done-*.integration.test.ts": ["src/commands/done.ts", "src/git/cleanup*.ts"],
  "tests/editor-terminal-compiled.test.ts": ["src/editor-terminals/*.ts"],
  "tests/guidance.integration.test.ts": ["src/guidance.ts"],
  "tests/hooks.integration.test.ts": ["src/hooks.ts", "src/platform/hook-shell.ts"],
  "tests/install.test.ts": ["install.sh"],
  "tests/machine-done*.integration.test.ts": ["src/machine-done.ts"],
  "tests/machine-rebase.integration.test.ts": ["src/machine.ts", "src/commands/rebase.ts"],
  "tests/machine.integration.test.ts": ["src/machine.ts"],
  "tests/merge.integration.test.ts": ["src/commands/merge.ts", "src/git/merge.ts"],
  "tests/new.integration.test.ts": ["src/commands/new.ts", "src/git/create-worktree.ts"],
  "tests/pre-delete.integration.test.ts": ["src/commands/done.ts", "src/hooks.ts"],
  "tests/pty-runner.test.ts": ["tests/helpers/pty-runner.py"],
  "tests/publish.integration.test.ts": ["src/commands/publish.ts", "src/git/publish.ts"],
  "tests/rebase-*.integration.test.ts": ["src/commands/rebase.ts", "src/git/rebase.ts", "src/git/base-update.ts"],
  "tests/release-tag.test.ts": ["scripts/verify-release-tag.py"],
  "tests/selection.integration.test.ts": ["src/selection.ts", "src/commands/select-worktree.ts"],
  "tests/shell-init-powershell.test.ts": ["src/shell-init/*.ts"],
  "tests/smoke-platform.test.ts": ["scripts/smoke-release.py"],
  "tests/tag-remote-base.integration.test.ts": ["src/git/base-metadata.ts", "src/git/base-update.ts"],
  "tests/workflow.integration.test.ts": ["src/index.ts", "src/services.ts", "src/workflow.ts"],
};
