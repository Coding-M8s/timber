import { lstat, mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { installationMarkerPath } from "../config-paths";
import type { StoredDraft } from "./credential-file";
import { keyringWriteBlock, probeKeyring } from "./keyring";
import { keyringTransaction } from "./keyring-transaction";
import type { KeyringTransaction } from "./keyring-transaction";

interface ScheduledMove {
  draft: StoredDraft;
  publish(transaction: KeyringTransaction): Promise<void>;
}

/** After a failed move Timber waits this long, so a locked keyring does not ask on every command. */
const retryAfterMs = 24 * 60 * 60 * 1000;

const scheduled = new Map<string, () => Promise<ScheduledMove>>();
let running: Promise<void> | undefined;

export function keyringRetryPath(env: NodeJS.ProcessEnv): string {
  return join(dirname(installationMarkerPath(env)), "keyring-retry");
}

/** Notes a credential file that still holds plain secrets; `load` reads it again when the move runs. */
export function scheduleKeyringMove(path: string, load: () => Promise<ScheduledMove>): void {
  scheduled.set(path, load);
}

/** Claimed before the first keyring call, so a killed or parallel process does not ask again. */
async function claim(env: NodeJS.ProcessEnv): Promise<string | null> {
  const path = keyringRetryPath(env);
  try {
    await mkdir(dirname(path), { recursive: true });
    const info = await lstat(path).catch(() => null);
    // A marker dated more than a wait ahead, as after a clock change, is stale too.
    if (info && Math.abs(Date.now() - info.mtimeMs) < retryAfterMs) return null;
    if (info) await unlink(path);
    await writeFile(path, "", { flag: "wx", mode: 0o600 });
    return path;
  } catch { return null; }
}

/** False when the keyring failed; other failures throw. */
async function move({ draft, publish }: ScheduledMove): Promise<boolean> {
  if (!await probeKeyring()) return false;
  let written = true;
  await keyringTransaction({}, async transaction => {
    written = await transaction.prepare(draft, { move: true });
    if (written) await publish(transaction);
  });
  return written;
}

const movable = (draft: StoredDraft) => draft.plaintext().length > 0 && keyringWriteBlock(draft.env) === null;

async function run(): Promise<void> {
  const moves = [...scheduled.values()];
  scheduled.clear();
  let marker: string | null | undefined;
  let keyringFailed = false;
  for (const load of moves) {
    try {
      const scheduledMove = await load();
      const { draft } = scheduledMove;
      if (!movable(draft)) continue;
      marker ??= await claim(draft.env);
      if (marker === null) return;
      keyringFailed = !await move(scheduledMove);
    } catch { /* Best effort: the file keeps its values, and a later use tries again. */ }
    if (keyringFailed) break;
  }
  // A lock or a concurrent edit is not the keyring's failure, so only that one delays the next try.
  if (marker && !keyringFailed) await unlink(marker).catch(() => {});
}

/**
 * Moves the noted logins into the keyring. It runs outside lookups, silently: it never fails
 * the command, prints nothing, and keeps a file unchanged unless every value in it moved.
 */
export function runScheduledKeyringMoves(): Promise<void> {
  return running ??= run().finally(() => { running = undefined; });
}
