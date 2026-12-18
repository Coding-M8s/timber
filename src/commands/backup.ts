import { backupProgressFor } from "../backup/progress";
import { backupSettings } from "../backup/retention";
import { createBackupCreateReport, createBackupRestoreReport } from "../backup/service";
import type { BackupCreateReport } from "../backup/service";
import type { CommandContext, CommandHandlers, CommandServices } from "../services";
import { selectRegisteredWorktree } from "./select-worktree";

/**
 * Select a registered worktree; the backup service owns fresh checks and storage.
 * With `pausedRebase`, the worktree must hold a paused rebase, backed up as
 * `timber rebase --resolve` does before its assistant starts.
 */
export function createBackupCreateHandler(
  services: Pick<CommandServices, "discoverRepository" | "loadConfig" | "resolveOpenTarget" | "createBackup">,
): NonNullable<CommandHandlers["backupCreate"]> {
  return async (input, context, options = { keep: false }) => {
    const pausedRebase = options.pausedRebase === true;
    // Result-file mode reports through the record; a stop before publication is a refusal.
    const report = createBackupCreateReport(pausedRebase);
    context.machine?.backupCreate(report);
    if (!input.trim()) throw new Error("Provide an existing branch or absolute worktree path to back up.");
    const repository = await services.discoverRepository(context.cwd);
    await context.machine?.repository(repository);
    const config = await services.loadConfig(repository);
    // A machine consumer gets exact-selection guidance, never a chooser.
    const { choose: _choose, ...withoutChooser } = context;
    const selected = await selectRegisteredWorktree(services, repository, config, input, context.machine ? withoutChooser : context,
      { command: "backup", past: "backed up", rerun: "timber backup create" });
    if (selected === null) return cancelled(report, context);
    // The service fills the report in once the backup is published, and only then.
    const status = await services.createBackup(repository, selected, context.io,
      { keep: options.keep, settings: backupSettings(config), ask: context.ask, pausedRebase, report, progress: backupProgressFor(context) });
    // Declining the storage warning returns without publishing anything.
    if (report.result !== "created" && status === 0) return cancelled(report, context, false);
    return status;
  };
}

function cancelled(report: BackupCreateReport, context: CommandContext, say = true): number {
  report.result = "cancelled";
  context.machine?.cancelled();
  if (say) context.io.stdout("Cancelled.\n");
  return 0;
}

/** Policy-driven deletion of expired backups; needs no terminal and reads no configuration. */
export function createBackupCleanupHandler(
  services: Pick<CommandServices, "discoverRepository" | "cleanupBackups">,
): NonNullable<CommandHandlers["backupCleanup"]> {
  return async context => services.cleanupBackups(await services.discoverRepository(context.cwd), context.io);
}

/** `backup keep|unkeep <id>`: changes only the record's keep flag. */
export function createBackupKeepHandler(
  services: Pick<CommandServices, "discoverRepository" | "setBackupKeep">,
): NonNullable<CommandHandlers["backupKeep"]> {
  return async (id, keep, context) => services.setBackupKeep(await services.discoverRepository(context.cwd), id, keep, context.io);
}

/** Restore resolves the destination from the invoking directory, never from config. */
export function createBackupRestoreHandler(
  services: Pick<CommandServices, "discoverRepository" | "restoreBackup">,
): NonNullable<CommandHandlers["backupRestore"]> {
  return async (id, destination, context) => {
    // Result-file mode reports through the record; a stop before Git creates anything is a refusal.
    const report = context.machine ? createBackupRestoreReport() : undefined;
    if (report) context.machine?.backupRestore(report);
    const repository = await services.discoverRepository(context.cwd);
    await context.machine?.repository(repository);
    return services.restoreBackup(repository, id, destination, context.cwd, context.io, report);
  };
}

/** Read-only; reports problems without treating them as deletion authorization. */
export function createBackupListHandler(
  services: Pick<CommandServices, "discoverRepository" | "listBackups" | "readBackupList">,
): NonNullable<CommandHandlers["backupList"]> {
  return async (context, options = {}) => {
    if (options.json) {
      // One JSON record on stdout, including discovery and storage failures; nothing on stderr.
      const record = await services.readBackupList(context.cwd, cwd => services.discoverRepository(cwd));
      context.io.stdout(JSON.stringify(record) + "\n");
      return record.exitCode;
    }
    return services.listBackups(await services.discoverRepository(context.cwd), context.io);
  };
}

/** Deletion needs the interactive text prompt; without a terminal it refuses before reading storage. */
export function createBackupDoneHandler(
  services: Pick<CommandServices, "discoverRepository" | "reviewBackupDeletion">,
): NonNullable<CommandHandlers["backupDone"]> {
  return async (options, context) => {
    if (!context.ask) {
      throw new Error("Deleting backups requires an interactive terminal; nothing was deleted. Review them with timber backup list.");
    }
    const repository = await services.discoverRepository(context.cwd);
    return services.reviewBackupDeletion(repository, options, context.io, context.ask);
  };
}
