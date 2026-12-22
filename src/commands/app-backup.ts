import { createBackupDeleteReport, deleteConfirmedBackup, deleteLeftover, type BackupDeleteReport } from "../backup/lifecycle";
import { discoverRepository } from "../git/repository";
import { runMachineCommand } from "../machine";
import type { CommandContext, CommandIO } from "../services";
import type { RepositoryContext } from "../types";

interface AppBackupOptions { id?: string; recordSha256?: string; name?: string; resultFile?: string }

type Deletion = (repository: RepositoryContext, io: CommandIO, report: BackupDeleteReport) => Promise<number>;

/** One usable or unfinished backup by ID and record digest, or one leftover by name; never both. */
function requestedDeletion({ id, recordSha256, name }: AppBackupOptions): Deletion | null {
  if (name !== undefined) {
    if (id !== undefined || recordSha256 !== undefined) return null;
    return (repository, io, report) => deleteLeftover(repository, name, io, report);
  }
  if (id === undefined || recordSha256 === undefined) return null;
  return (repository, io, report) => deleteConfirmedBackup(repository, id, recordSha256, io, report);
}

/**
 * Experimental backup transport for app consumers. The app shows the backup and asks for
 * confirmation; Timber deletes only the backup whose record bytes match what was confirmed,
 * or the named leftover of an interrupted backup.
 * No prompt and no terminal requirement, and never more than one backup per run.
 */
export async function runAppBackup(action: string, options: AppBackupOptions, context: CommandContext): Promise<number> {
  if (action !== "delete") throw new Error("Unknown __app-backup action. Use delete.");
  const remove = requestedDeletion(options);
  const { resultFile } = options;
  if (remove === null || resultFile === undefined) {
    throw new Error("Delete requires --result-file and either --id with --record-sha256, or --name alone. Nothing was deleted.");
  }
  return runMachineCommand("backup-delete", context, async ({ machine }) => {
    const report = createBackupDeleteReport();
    machine?.backupDelete(report);
    const repository = await discoverRepository(context.cwd);
    await machine?.repository(repository);
    return remove(repository, context.io, report);
  }, resultFile);
}
