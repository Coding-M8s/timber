import { assertPrivateStorage, protectNewStorage, privateDirectory } from "./private-storage";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { globalConfigPath } from "../config-paths";
import { gitLocation } from "./git-location";
import { keyringTransaction } from "./keyring-transaction";
import type { KeyringTransaction } from "./keyring-transaction";
import { scheduleKeyringMove } from "./keyring-move";
import { loadStoredSecret, readStoredSecret } from "./stored-secret";
import type { Secret, SecretOwner } from "./stored-secret";
import { SetupCancelled, SetupChangedError } from "../setup/types";

/** What a save publishes: the bytes read at the start of setup and the draft that replaces them. */
export interface CredentialDraft {
  readonly path: string;
  readonly original: string | null;
  /** Whether the draft differs from the original. */
  changed(): boolean;
  /** True when nothing remains to save, so the file is deleted. */
  empty(): boolean;
  /** The secrets this draft holds as plain values. */
  plaintext(): readonly string[];
  /** The file content; a value named in `moved` is written as its keyring ID. */
  serialize(moved?: ReadonlyMap<string, string>): string;
}

/** What a loaded store gives a draft of its file. */
type DraftSource = Pick<CredentialDraft, "path" | "original" | "serialize" | "plaintext"> & { readonly env: NodeJS.ProcessEnv };

/** A draft bound to its store, with what the keyring needs to write, undo and remove items. */
export interface StoredDraft extends CredentialDraft {
  readonly name: string;
  readonly label: string;
  readonly env: NodeJS.ProcessEnv;
  /** The file's bytes now, or null when there is none; throws when it cannot be read safely. */
  current(): Promise<string | null>;
}

export interface SaveOptions {
  link?: typeof link;
  /** The caller's transaction, when one save spans several credential files. */
  transaction?: KeyringTransaction;
  warn?: (message: string) => void;
}

/** Where a store lives and how it is named in diagnostics. */
export type CredentialStorageSpec = SecretOwner;

const code = (error: unknown): unknown => typeof error === "object" && error !== null && "code" in error ? error.code : undefined;

/** Private, locked and atomically published storage for one credential file, whatever its format. */
export function credentialStorage(spec: CredentialStorageSpec) {
  const { label } = spec;
  const storeError = () => new Error(`Cannot read ${label} credential store. Check its format, ownership and permissions; repair it privately or restore a backup, then rerun setup. Never include its contents in reports.`);
  const own = new RegExp(`^(Unsafe ${label}|${label} credential|Cannot read ${label})`, "u");

  async function checkOwner(path: string, info: Stats, mode?: number): Promise<void> {
    if (process.platform === "win32") { await assertPrivateStorage(path, info, info.isDirectory()); return; }
    if (info.uid !== process.getuid!() || (mode === undefined ? (info.mode & 0o022) !== 0 : (info.mode & 0o777) !== mode)) {
      throw new Error(`Unsafe ${label} credential store ownership or permissions. Use your own regular 0600 file and a private 0700 credentials directory, then rerun setup.`);
    }
  }

  /** Resolve existing ancestors too: an XDG path inside a worktree/.git is never a secret store. */
  async function assertOutsideGit(path: string, signal?: AbortSignal): Promise<void> {
    let location;
    try { location = await gitLocation(path, signal); }
    catch { signal?.throwIfAborted(); throw storeError(); }
    if (location === "inside") throw new Error(`${label} credentials must be stored outside all Git worktrees and Git administrative directories. Change XDG_CONFIG_HOME to a private user configuration directory and rerun setup.`);
    if (location === "unverified") {
      throw new Error(`${label} credentials must be stored outside Git; Git could not verify this location. Check Git discovery/safety settings or choose another private XDG_CONFIG_HOME and rerun setup.`);
    }
  }

  async function safePath(path: string, signal?: AbortSignal): Promise<void> {
    await assertOutsideGit(path, signal);
    signal?.throwIfAborted();
    for (const [directory, privateMode] of [[dirname(dirname(path)), undefined], [dirname(path), 0o700]] as const) {
      try {
        const info = await lstat(directory);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${label} credential directory must be a regular directory, never a symlink.`);
        await checkOwner(directory, info, privateMode);
      } catch (error) { if (code(error) !== "ENOENT") throw error; }
    }
  }

  async function readSource(path: string, signal?: AbortSignal): Promise<string | null> {
    await safePath(path, signal);
    signal?.throwIfAborted();
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error(`${label} credential store must be a regular file, never a symlink or hard link.`);
      await checkOwner(path, info, 0o600);
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const opened = await handle.stat();
      if (opened.ino !== info.ino || opened.dev !== info.dev) throw storeError();
      return await handle.readFile({ encoding: "utf8", ...(signal ? { signal } : {}) });
    } catch (error) {
      if (code(error) === "ENOENT") return null;
      if (error instanceof Error && own.test(error.message)) throw error;
      throw storeError();
    } finally { await handle?.close(); }
  }

  /** The store's path and its current bytes, or null when no file exists. */
  async function read(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<{ path: string; original: string | null }> {
    const path = join(dirname(globalConfigPath(env)), `credentials/${spec.name}.json`);
    const original = await readSource(path, signal);
    signal?.throwIfAborted();
    return { path, original };
  }

  async function temporary(path: string, source: string): Promise<string> {
    const pathName = join(dirname(path), `.${spec.name}-${randomUUID()}.tmp`);
    const handle = await open(pathName, "wx", 0o600);
    try { await protectNewStorage(pathName); if (process.platform !== "win32") await handle.chmod(0o600); await handle.writeFile(source); await handle.sync(); }
    catch { await unlink(pathName).catch(() => {}); throw storeError(); }
    finally { await handle.close(); }
    return pathName;
  }

  function draft(store: DraftSource, state: Pick<CredentialDraft, "changed" | "empty">): StoredDraft {
    return { ...state, path: store.path, original: store.original, serialize: moved => store.serialize(moved),
      plaintext: () => store.plaintext(), name: spec.name, label, env: store.env, current: () => readSource(store.path) };
  }

  /** Credentials publish first; config's successful publication is the shared commit point. */
  async function save(store: StoredDraft, publishConfig: () => Promise<void>, signal?: AbortSignal,
    options: SaveOptions = {}): Promise<void> {
    const cancel = () => { if (signal?.aborted) throw new SetupCancelled(); };
    cancel();
    const { transaction } = options;
    if (!transaction) {
      await keyringTransaction({ signal, warn: options.warn }, async own => {
        await own.prepare(store);
        await save(store, publishConfig, signal, { ...options, transaction: own });
      });
      return;
    }
    const next = store.serialize(transaction.moved(store.path));
    if (!store.changed() && next === store.serialize()) { await publishConfig(); return; }
    let lock: Awaited<ReturnType<typeof open>> | undefined;
    const lockPath = join(dirname(store.path), `.${spec.name}.lock`);
    const temps = new Set<string>();
    let published = false;
    let deleted = false;
    const emptied = store.empty();
    const publishLink = options.link ?? link;
    try {
      if (process.platform === "win32") {
        await mkdir(dirname(dirname(dirname(store.path))), { recursive: true });
        await privateDirectory(dirname(dirname(store.path)));
        await privateDirectory(dirname(store.path));
      }
      await safePath(store.path);
      await mkdir(dirname(store.path), { recursive: true, mode: 0o700 });
      await safePath(store.path);
      try { lock = await open(lockPath, "wx", 0o600); }
      catch { throw new Error(`${label} credential store is locked. Finish the other setup; after a crash, inspect private storage and remove the stale .${spec.name}.lock before rerunning setup.`); }
      cancel();
      if (await readSource(store.path) !== store.original) throw new SetupChangedError(`${label} credential store changed during setup. Existing credentials were preserved; rerun setup.`);
      if (emptied) {
        if (store.original === null) throw storeError();
        await unlink(store.path);
        deleted = true;
      } else {
        const staged = await temporary(store.path, next); temps.add(staged);
        cancel();
        if (await readSource(store.path) !== store.original) throw new SetupChangedError(`${label} credential store changed during setup. Existing credentials were preserved; rerun setup.`);
        if (store.original === null) {
          // Publish complete bytes without replacing a name claimed by another writer.
          await publishLink(staged, store.path);
          published = true;
          await unlink(staged);
          temps.delete(staged);
        } else {
          await rename(staged, store.path);
        }
      }
      published = true;
      cancel();
      await publishConfig();
      transaction.published(store, next);
    } catch (error) {
      if (published) {
        try {
          // Drop an owned staging link before guarded reads if its first unlink failed.
          if (!deleted && store.original === null) {
            for (const path of temps) { await unlink(path); temps.delete(path); }
          }
          if (deleted) {
            if (await readSource(store.path) !== null) throw storeError();
            const restore = await temporary(store.path, store.original!); temps.add(restore);
            await publishLink(restore, store.path);
            await unlink(restore);
            temps.delete(restore);
          } else {
            if (await readSource(store.path) !== next) throw storeError();
            if (store.original === null) await unlink(store.path);
            else {
              const restore = await temporary(store.path, store.original); temps.add(restore);
              if (await readSource(store.path) !== next) throw storeError();
              await rename(restore, store.path);
            }
          }
        } catch { throw new Error(`${label} credential rollback was incomplete. Concurrent changes were preserved. Inspect the private credential store and configuration, restore a private backup if needed, then rerun setup; never share store contents.`); }
      }
      if (error instanceof SetupCancelled) throw error;
      if (published && error instanceof Error) throw error;
      if (error instanceof Error && !code(error)) throw error;
      throw new Error(`Could not save ${label} credentials. Previous settings and credentials were preserved; check private-directory permissions and rerun setup.`);
    } finally {
      for (const path of temps) await unlink(path).catch(() => {});
      if (lock) { await lock.close(); await unlink(lockPath).catch(() => {}); }
    }
  }

  /** Notes a file that still holds plain secrets; they move later, outside any lookup. */
  function moveLater(store: DraftSource, load: () => Promise<StoredDraft>): void {
    if (!store.plaintext().length) return;
    scheduleKeyringMove(store.path, async () => {
      const current = await load();
      return { draft: current, publish: transaction => save(current, async () => {}, undefined, { transaction }) };
    });
  }

  return {
    read, save, storeError, draft, moveLater,
    /** A secret for a person waiting in setup. */
    reveal: (env: NodeJS.ProcessEnv, secret: Secret, signal?: AbortSignal) => readStoredSecret(spec, env, secret, signal),
    /** A secret for a lookup, within its time budget. */
    load: (env: NodeJS.ProcessEnv, secret: Secret, reread: () => Promise<Secret | null>, signal?: AbortSignal) =>
      loadStoredSecret(spec, env, secret, reread, signal),
  };
}
