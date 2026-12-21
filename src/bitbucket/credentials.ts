import { z } from "zod";
import { credentialStorage } from "../platform/credential-file";
import type { SaveOptions, StoredDraft } from "../platform/credential-file";
import { keyringIdSchema, plaintextOf, storedAs } from "../platform/stored-secret";
import type { Secret } from "../platform/stored-secret";

/** An Atlassian account email and a Bitbucket API token, sent as HTTP Basic credentials. */
export interface BitbucketLogin { email: string; token: string }

const loginSchema = z.object({
  email: z.string().regex(/^[^\s:@\u0000-\u001f\u007f-\u009f]+@[^\s:@\u0000-\u001f\u007f-\u009f]+$/u),
  token: z.string().min(1).refine(value => !/[\s\u0000-\u0020\u007f-\u009f]/u.test(value)),
});
// Version 2 says the token is in the system keyring, so older releases refuse it.
const storeSchema = z.discriminatedUnion("version", [
  loginSchema.extend({ version: z.literal(1) }).strict(),
  z.object({ version: z.literal(2), email: loginSchema.shape.email, keyring: keyringIdSchema }).strict(),
]);

export function validBitbucketLogin(login: BitbucketLogin): boolean { return loginSchema.safeParse(login).success; }

interface Saved { email: string; secret: Secret }

export interface BitbucketCredentialStore {
  readonly path: string;
  readonly original: string | null;
  readonly env: NodeJS.ProcessEnv;
  /** The saved account email, which is not secret. */
  email(): string | null;
  /** The login as the file holds it, without touching the keyring. */
  saved(): Saved | null;
  /** Reads the system keyring when it holds the token. */
  get(signal?: AbortSignal): Promise<BitbucketLogin | null>;
  set(login: BitbucketLogin | null): void;
  changes(): readonly { action: "save" | "remove" }[];
  plaintext(): readonly string[];
  serialize(moved?: ReadonlyMap<string, string>): string;
}

const storage = credentialStorage({ name: "bitbucket", label: "Bitbucket", override: "BITBUCKET_EMAIL and BITBUCKET_API_TOKEN" });

function parseStore(source: string): Saved {
  const parsed = storeSchema.parse(JSON.parse(source));
  return { email: parsed.email, secret: parsed.version === 1 ? { token: parsed.token } : { keyring: parsed.keyring } };
}

function record(login: Saved | null, moved?: ReadonlyMap<string, string>): string {
  const secret = login === null ? null : storedAs(login.secret, moved);
  const value = secret?.keyring !== undefined
    ? { version: 2, email: login!.email, keyring: secret.keyring }
    : { version: 1, email: login?.email ?? null, token: secret?.token ?? null };
  return JSON.stringify(value, null, 2) + "\n";
}

export async function readBitbucketCredentialStore(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<BitbucketCredentialStore> {
  const { path, original } = await storage.read(env, signal);
  let initial: Saved | null = null;
  if (original !== null) {
    try { initial = parseStore(original); }
    catch { throw storage.storeError(); }
  }
  let value = initial;
  return {
    path, original, env,
    email() { return value?.email ?? null; },
    saved() { return value; },
    async get(revealSignal) {
      return value === null ? null : { email: value.email, token: await storage.reveal(env, value.secret, revealSignal) };
    },
    set(login) {
      if (login === null) { value = null; return; }
      if (!validBitbucketLogin(login)) throw new Error("Enter a valid Atlassian account email and a nonblank Bitbucket API token without whitespace or control characters.");
      if (value?.email === login.email && value.secret.token === login.token) return;
      value = { email: login.email, secret: { token: login.token } };
    },
    changes() {
      if (record(value) === record(initial)) return [];
      return [{ action: value === null ? "remove" : "save" }];
    },
    plaintext() { return plaintextOf(value === null ? [] : [value.secret]); },
    serialize(moved) { return record(value, moved); },
  };
}

export function bitbucketDraft(store: BitbucketCredentialStore): StoredDraft {
  return storage.draft(store, { changed: () => store.changes().length > 0, empty: () => store.saved() === null });
}

/** Moves a plain token into the system keyring once the current work is done. */
export function moveBitbucketLoginLater(store: BitbucketCredentialStore): void {
  storage.moveLater(store, async () => bitbucketDraft(await readBitbucketCredentialStore(store.env)));
}

export async function loadSavedBitbucketLogin(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<BitbucketLogin | null> {
  const store = await readBitbucketCredentialStore(env, signal);
  moveBitbucketLoginLater(store);
  const saved = store.saved();
  if (saved === null) return null;
  let { email } = saved;
  const token = await storage.load(env, saved.secret, async () => {
    const current = (await readBitbucketCredentialStore(env, signal)).saved();
    if (current !== null) email = current.email;
    return current?.secret ?? null;
  }, signal);
  return token === null ? null : { email, token };
}

/** Credentials publish first; config's successful publication is the shared commit point. */
export function withBitbucketCredentialSave(store: BitbucketCredentialStore, publishConfig: () => Promise<void>,
  signal?: AbortSignal, options: SaveOptions = {}): Promise<void> {
  return storage.save(bitbucketDraft(store), publishConfig, signal, options);
}
