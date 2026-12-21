import { randomUUID } from "node:crypto";
import { safeDisplay } from "../display";
import { SetupCancelled } from "../setup/types";
import type { StoredDraft } from "./credential-file";
import { discardSecret, keyringWriteBlock, probeKeyring, storeSecret } from "./keyring";
import { deleteSavedSecret, keyringAccount, keyringIds, leftoverWarning } from "./stored-secret";

/** The keyring side of one save, across every credential file it publishes. */
export interface KeyringTransaction {
  /**
   * Writes the draft's plain secrets to new keyring items. Call it before any file lock is taken,
   * so an unlock dialog never holds one. False when the keyring failed and the values stay in the file.
   * `move` writes even when the draft changes nothing.
   */
  prepare(draft: StoredDraft, options?: { move?: boolean }): Promise<boolean>;
  /** The values written for a file, by the value they hold. */
  moved(path: string): ReadonlyMap<string, string>;
  /** Records that a file was published with this content. */
  published(draft: StoredDraft, content: string): void;
}

interface TransactionOptions {
  signal?: AbortSignal | undefined;
  warn?: ((message: string) => void) | undefined;
}

interface Written { draft: StoredDraft; ids: Map<string, string> }

/** A new item for each value, or null once what was written is removed because the keyring failed. */
async function writeItems(name: string, tokens: readonly string[], signal?: AbortSignal): Promise<Map<string, string> | null> {
  const ids = new Map<string, string>();
  try {
    if (await probeKeyring(signal)) {
      for (const token of tokens) {
        const id = randomUUID();
        await storeSecret(keyringAccount(name, id), token, signal);
        ids.set(token, id);
      }
      return ids;
    }
  } catch { /* The caller keeps the values in the file. */ }
  for (const id of ids.values()) await discardSecret(keyringAccount(name, id));
  return null;
}

/**
 * Items a save writes are new ones, so a login is never overwritten. They are removed again when
 * the save fails, and the items they replace are removed only after every file is published.
 */
export async function keyringTransaction<T>(options: TransactionOptions,
  body: (transaction: KeyringTransaction) => Promise<T>): Promise<T> {
  const written = new Map<string, Written>();
  const published = new Map<string, { draft: StoredDraft; content: string }>();
  const warn = options.warn ?? (() => {});

  async function discard({ draft, ids }: Written): Promise<void> {
    if (!ids.size) return;
    let current: string | null;
    try { current = await draft.current(); }
    catch {
      warn(`Kept the new ${draft.label} keyring entries, because the credential file could not be read back.`);
      return;
    }
    // A file that still names an item keeps it, such as after an incomplete rollback.
    for (const id of ids.values()) if (!current?.includes(id)) await discardSecret(keyringAccount(draft.name, id));
  }

  const transaction: KeyringTransaction = {
    async prepare(draft, { move = false } = {}) {
      if (written.has(draft.path)) return true;
      const tokens = [...new Set(draft.plaintext())];
      if (!tokens.length || !(move || draft.changed()) || keyringWriteBlock(draft.env) !== null) return true;
      const ids = await writeItems(draft.name, tokens, options.signal);
      if (ids !== null) {
        written.set(draft.path, { draft, ids });
        return true;
      }
      if (options.signal?.aborted) throw new SetupCancelled();
      warn(`Could not write to the system keyring; the ${draft.label} login stays in plaintext at ${safeDisplay(draft.path)}.`);
      return false;
    },
    moved(path) { return written.get(path)?.ids ?? new Map(); },
    published(draft, content) { published.set(draft.path, { draft, content }); },
  };

  let result: T;
  try { result = await body(transaction); }
  catch (error) {
    for (const entry of written.values()) await discard(entry);
    throw error;
  }
  // Everything is saved now, so nothing below may throw.
  for (const { draft, content } of published.values()) {
    const kept = keyringIds(content);
    for (const id of keyringIds(draft.original)) {
      const account = keyringAccount(draft.name, id);
      if (!kept.has(id) && !await deleteSavedSecret(draft.env, account)) warn(leftoverWarning(account));
    }
  }
  for (const [path, entry] of written) if (!published.has(path)) await discard(entry);
  return result;
}
