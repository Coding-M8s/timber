import { randomUUID } from "node:crypto";

/** The system keyring: macOS Keychain, Secret Service on Linux, Windows Credential Manager. */
export interface KeyringBackend {
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<boolean>;
}

export const keyringService = "timber";

const system: KeyringBackend = {
  get: account => Bun.secrets.get({ service: keyringService, name: account }),
  set: (account, value) => Bun.secrets.set({ service: keyringService, name: account, value, persist: "local" }),
  delete: account => Bun.secrets.delete({ service: keyringService, name: account }),
};

/** A login is read inside the 10 second deadline of a tracker lookup; other calls may wait for a person to unlock. */
const defaultLimits = { lookupMs: 8_000, writeMs: 30_000 };

let backend = system;
let limits = defaultLimits;
/** Native calls that have not settled. One of them keeps the process alive until it does. */
let pending = 0;
/** Set after one call ran out of time, so later calls fail at once instead of waiting again. */
let stalled = false;
let writes: Promise<unknown> = Promise.resolve();
let probed: boolean | undefined;

/** Tests only, so no test reaches the person's keyring. Returns a function that restores the previous one. */
export function replaceKeyringBackend(next: KeyringBackend, nextLimits = defaultLimits): () => void {
  const previous = { backend, limits };
  const use = (to: KeyringBackend, bounds: typeof limits) => {
    backend = to;
    limits = bounds;
    pending = 0;
    stalled = false;
    writes = Promise.resolve();
    probed = undefined;
  };
  use(next, nextLimits);
  return () => use(previous.backend, previous.limits);
}

type KeyringBlock = "off" | "ci" | "ssh";

/** TIMBER_KEYRING=off stops every keyring call. */
export function keyringOff(env: NodeJS.ProcessEnv): boolean { return env.TIMBER_KEYRING === "off"; }

/** Why new secrets stay in the files here, or null when they may go to the keyring. */
export function keyringWriteBlock(env: NodeJS.ProcessEnv): KeyringBlock | null {
  if (keyringOff(env)) return "off";
  const ci = env.CI?.toLowerCase();
  if (ci && ci !== "0" && ci !== "false") return "ci";
  return env.SSH_CONNECTION || env.SSH_TTY ? "ssh" : null;
}

export function keyringPending(): boolean { return pending > 0; }

export function lookupLimitMs(): number { return limits.lookupMs; }

class KeyringFailure extends Error {
  constructor() { super("The system keyring did not answer."); }
}

interface CallOptions<T> {
  signal?: AbortSignal | undefined;
  /** Runs when a call that was given up on succeeds after all. */
  late?: (value: T) => void;
}

async function call<T>(operation: () => Promise<T>, limitMs: number, { signal, late }: CallOptions<T> = {}): Promise<T> {
  signal?.throwIfAborted();
  if (stalled) throw new KeyringFailure();
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop!: () => void;
  // Listening starts before the operation does, so an abort during its start is not missed.
  const givenUp = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { stalled = true; abandoned = true; reject(new KeyringFailure()); }, Math.max(limitMs, 0));
    stop = () => { abandoned = true; reject(signal!.reason); };
    signal?.addEventListener("abort", stop, { once: true });
  });
  const native = (async () => operation())();
  pending++;
  native.then(value => { pending--; if (abandoned) late?.(value); }, () => { pending--; });
  try { return await Promise.race([native, givenUp]); }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", stop); }
}

/** Deletes without waiting, even after a stall. */
function forget(account: string): void {
  pending++;
  void (async () => backend.delete(account))().catch(() => {}).finally(() => { pending--; });
}

/** Null when there is no such item, and also when the keyring is locked and stays locked. */
export function readSecret(account: string, limitMs: number = limits.writeMs, signal?: AbortSignal): Promise<string | null> {
  return call(() => backend.get(account), limitMs, { signal });
}

/** Removes an item this process wrote and no file refers to. */
export async function discardSecret(account: string): Promise<void> {
  try { await call(() => backend.delete(account), limits.writeMs); }
  catch { if (stalled) forget(account); }
}

/** Writes one new item and reads it back; a failure leaves none behind. Writes run one at a time. */
export function storeSecret(account: string, value: string, signal?: AbortSignal): Promise<void> {
  const write = async () => {
    await call(() => backend.set(account, value), limits.writeMs, { signal, late: () => forget(account) });
    try {
      if (await call(() => backend.get(account), limits.writeMs, { signal }) !== value) throw new KeyringFailure();
    } catch (error) {
      await discardSecret(account);
      throw error;
    }
  };
  const next = writes.then(write);
  writes = next.catch(() => {});
  return next;
}

/**
 * True only when the keyring says it deleted the item; a locked one never does.
 * `unlock` reads the item first, which may open an unlock dialog.
 */
export async function removeSecret(account: string, unlock: boolean): Promise<boolean> {
  try {
    if (unlock) await readSecret(account);
    return await call(() => backend.delete(account), limits.writeMs);
  } catch { return false; }
}

/** Whether the keyring has already been asked, so no further dialog can come from asking. */
export function keyringProbed(): boolean { return probed !== undefined; }

/** Whether a dummy item can be written and read back. Asked once per process; may open an unlock dialog. */
export async function probeKeyring(signal?: AbortSignal): Promise<boolean> {
  if (probed !== undefined) return probed;
  const account = `probe:${randomUUID()}`;
  try { await storeSecret(account, "timber-probe", signal); }
  catch {
    signal?.throwIfAborted();
    return probed = false;
  }
  await discardSecret(account);
  return probed = true;
}
