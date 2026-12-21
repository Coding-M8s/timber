import { z } from "zod";
import { keyringOff, keyringService, keyringWriteBlock, lookupLimitMs, readSecret, removeSecret } from "./keyring";

/** A saved secret: the value itself, or the ID of the keyring item that holds it. */
export type Secret = { token: string; keyring?: never } | { keyring: string; token?: never };

export const keyringIdSchema = z.uuid();

/** What a diagnostic needs to name one provider's keyring items. */
export interface SecretOwner {
  /** File base name under credentials/, such as "linear". */
  name: string;
  /** Provider name, such as "Linear". */
  label: string;
  /** The environment variables that replace the saved login. */
  override: string;
}

export const keyringAccount = (name: string, id: string): string => `${name}:${id}`;

export function plaintextOf(secrets: Iterable<Secret>): string[] {
  return [...secrets].flatMap(secret => secret.token === undefined ? [] : [secret.token]);
}

/** The form a secret takes in the file, given the values just written to the keyring. */
export function storedAs(secret: Secret, moved?: ReadonlyMap<string, string>): Secret {
  const id = secret.token === undefined ? undefined : moved?.get(secret.token);
  return id === undefined ? secret : { keyring: id };
}

/** Every keyring ID a credential file refers to; none for a file that cannot be parsed. */
export function keyringIds(source: string | null): Set<string> {
  const ids = new Set<string>();
  if (source === null) return ids;
  try {
    JSON.parse(source, (key, value: unknown) => {
      if (key === "keyring" && keyringIdSchema.safeParse(value).success) ids.add(value as string);
      return value;
    });
  } catch { return new Set(); }
  return ids;
}

/** A referenced secret that the keyring did not give back. The message is fixed and holds no secret. */
export class KeyringUnreadable extends Error {
  constructor(owner: SecretOwner, env: NodeJS.ProcessEnv, id: string) {
    const remedy = keyringOff(env)
      ? "TIMBER_KEYRING=off stops Timber from using the keyring; unset it"
      : "Unlock the keyring in a desktop session";
    super(`Cannot read the saved ${owner.label} login from the system keyring (service ${keyringService}, account ${keyringAccount(owner.name, id)}). ${remedy}, set ${owner.override}, or run timber setup to replace the login.`);
  }
}

async function fromKeyring(owner: SecretOwner, env: NodeJS.ProcessEnv, id: string, limitMs: number | undefined,
  signal?: AbortSignal): Promise<string | null> {
  if (keyringOff(env)) return null;
  try { return await readSecret(keyringAccount(owner.name, id), limitMs, signal); }
  catch {
    signal?.throwIfAborted();
    return null;
  }
}

/** The value of a secret, for a person who is waiting in setup. */
export async function readStoredSecret(owner: SecretOwner, env: NodeJS.ProcessEnv, secret: Secret, signal?: AbortSignal): Promise<string> {
  if (secret.token !== undefined) return secret.token;
  const value = await fromKeyring(owner, env, secret.keyring, undefined, signal);
  if (value === null) throw new KeyringUnreadable(owner, env, secret.keyring);
  return value;
}

/**
 * The value of a secret for a lookup, within one time budget. `reread` returns what the file says now,
 * because another process may have replaced the item since it was read. Null when the login is gone.
 */
export async function loadStoredSecret(owner: SecretOwner, env: NodeJS.ProcessEnv, secret: Secret,
  reread: () => Promise<Secret | null>, signal?: AbortSignal): Promise<string | null> {
  if (secret.token !== undefined) return secret.token;
  const until = Date.now() + lookupLimitMs();
  let value = await fromKeyring(owner, env, secret.keyring, lookupLimitMs(), signal);
  if (value !== null) return value;
  const current = await reread();
  if (current === null) return null;
  if (current.token !== undefined) return current.token;
  if (current.keyring !== secret.keyring) value = await fromKeyring(owner, env, current.keyring, until - Date.now(), signal);
  if (value === null) throw new KeyringUnreadable(owner, env, current.keyring);
  return value;
}

/** Deletes the item behind a removed or replaced login; false when it may still be there. */
export async function deleteSavedSecret(env: NodeJS.ProcessEnv, account: string): Promise<boolean> {
  if (keyringOff(env)) return false;
  // CI and SSH sessions never ask for an unlock: the dialog would open on an unattended screen.
  return removeSecret(account, keyringWriteBlock(env) === null);
}

export function leftoverWarning(account: string): string {
  return `Could not confirm that the keyring entry was removed (service ${keyringService}, account ${account}); delete it with your keyring app.`;
}
