import type { CommandContext } from "../services";
import { formatBytes } from "./storage";

/** Counts of snapshot entries and file bytes. */
export interface BackupCount { entries: number; bytes: number }

/**
 * Where a backup reports how far it has got. Lines name counts only, never files:
 * snapshots hold ignored secrets and their names can be sensitive too.
 */
export interface BackupProgress {
  update(phase: "Copying" | "Verifying", done: BackupCount, total: BackupCount): void;
  /** Remove a drawn line so the next output starts on a clean line. */
  clear(): void;
}

/** A slow backup shows progress after this long; a quick one never draws. */
const firstDrawMs = 1000;
const redrawMs = 250;

/**
 * Redraws one short status line in place with a carriage return. Use only on a terminal:
 * the line is replaced, never appended, so a line wider than the terminal is not drawn.
 */
export function terminalProgress(
  write: (text: string) => void, clock: () => number = Date.now, columns: () => number | undefined = () => undefined,
): BackupProgress {
  let started: number | null = null;
  let drawn: number | null = null;
  return {
    update(phase, done, total) {
      const now = clock();
      started ??= now;
      if (drawn === null ? now - started < firstDrawMs : now - drawn < redrawMs) return;
      const line = `${phase} ${done.entries} of ${total.entries} entries, ${formatBytes(done.bytes)} of ${formatBytes(total.bytes)}`;
      const width = columns();
      if (width !== undefined && line.length >= width) return;
      drawn = now;
      write(`\r${line}\u001b[K`);
    },
    clear() {
      if (drawn !== null) write("\r\u001b[K");
      drawn = null;
      started = null;
    },
  };
}

/**
 * Progress for a backup run by a person at a terminal: none for a program reading a
 * result file, without a terminal, or on a terminal that cannot erase a line.
 */
export function backupProgressFor(context: CommandContext, env: NodeJS.ProcessEnv = process.env): BackupProgress | undefined {
  if (context.interactive !== true || context.machine || env.TERM === "dumb") return undefined;
  return terminalProgress(context.io.stdout, Date.now, () => process.stdout.columns || undefined);
}
