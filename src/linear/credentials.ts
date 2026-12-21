import { z } from "zod";
import { credentialStorage } from "../platform/credential-file";
import type { SaveOptions, StoredDraft } from "../platform/credential-file";
import { keyringIdSchema, plaintextOf, storedAs } from "../platform/stored-secret";
import type { Secret } from "../platform/stored-secret";
import { credentialLabelSchema, defaultCredentialLabel, repositoryKeySchema, selectCredential, validCredentialLabel } from "../credential-selection";
import type { CredentialSelection } from "../credential-selection";

const keySchema = z.string().min(1).refine(value => !/[\s\u0000-\u0020\u007f-\u009f]/u.test(value));
const legacySchema = z.object({ version: z.literal(1), token: keySchema }).strict();
const plainEntry = z.object({ label: credentialLabelSchema, token: keySchema }).strict();
const keyringEntry = z.object({ label: credentialLabelSchema, keyring: keyringIdSchema }).strict();
const associationList = z.array(z.object({ repository: repositoryKeySchema, label: credentialLabelSchema }).strict());
// Version 3 says some keys are in the system keyring, so older releases refuse it.
const storeSchema = z.discriminatedUnion("version", [
  z.object({ version: z.literal(2), entries: z.array(plainEntry), associations: associationList }).strict(),
  z.object({ version: z.literal(3), entries: z.array(z.union([plainEntry, keyringEntry])), associations: associationList }).strict(),
]);

export function validLinearKey(key: string): boolean { return keySchema.safeParse(key).success; }

export type LinearCredentialChange =
  | { kind: "entry"; action: "save" | "remove"; label: string }
  | { kind: "association"; repository: string; label: string | null }
  | { kind: "default"; label: string };

export interface LinearCredentialStore {
  readonly path: string;
  readonly original: string | null;
  readonly env: NodeJS.ProcessEnv;
  /** Saved entry labels, default first; labels are never secret. */
  labels(): readonly string[];
  /** The entry repositories without an association use; null when none is saved. */
  defaultLabel(): string | null;
  /** Makes a saved entry the default without changing any association. */
  makeDefault(label: string): void;
  /** Without a label, the key of the default entry; reads the system keyring when it holds the key. */
  get(label?: string, signal?: AbortSignal): Promise<string | null>;
  /** The entry as the file holds it, without touching the keyring. */
  secret(label?: string): Secret | null;
  /** Keys the file still holds as plain values. */
  plaintext(): readonly string[];
  /** Without a label, replaces the default entry (or creates "default"). Removing an entry drops its associations. */
  set(key: string | null, label?: string): void;
  association(repository: string): string | null;
  associate(repository: string, label: string | null): void;
  /** Repositories explicitly associated with the entry. */
  users(label: string): readonly string[];
  select(repository: string | null): CredentialSelection;
  changes(): readonly LinearCredentialChange[];
  serialize(moved?: ReadonlyMap<string, string>): string;
}

const storage = credentialStorage({ name: "linear", label: "Linear", override: "LINEAR_API_KEY" });

function parseStore(source: string): { entries: Map<string, Secret>; associations: Map<string, string> } {
  const input: unknown = JSON.parse(source);
  const legacy = legacySchema.safeParse(input);
  if (legacy.success) return { entries: new Map([[defaultCredentialLabel, { token: legacy.data.token }]]), associations: new Map() };
  const parsed = storeSchema.parse(input);
  const entries = new Map<string, Secret>();
  for (const { label, ...secret } of parsed.entries) {
    if (entries.has(label)) throw storage.storeError();
    entries.set(label, secret);
  }
  const associations = new Map<string, string>();
  for (const association of parsed.associations) {
    if (associations.has(association.repository) || !entries.has(association.label)) throw storage.storeError();
    associations.set(association.repository, association.label);
  }
  return { entries, associations };
}

export async function readLinearCredentialStore(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<LinearCredentialStore> {
  const { path, original } = await storage.read(env, signal);
  let state: ReturnType<typeof parseStore> = { entries: new Map(), associations: new Map() };
  if (original !== null) {
    try { state = parseStore(original); }
    catch { throw storage.storeError(); }
  }
  const { entries, associations } = state;
  const initialEntries = new Map(entries);
  const initialAssociations = new Map(associations);
  const fallback = () => entries.size ? [...entries.keys()][0]! : null;
  const initialDefault = fallback();
  const secret = (label?: string) => {
    const name = label ?? fallback();
    return name === null ? null : entries.get(name) ?? null;
  };
  function forget(name: string): void {
    entries.delete(name);
    for (const [repository, associated] of associations) if (associated === name) associations.delete(repository);
  }
  return {
    path, original, env, secret,
    plaintext() { return plaintextOf(entries.values()); },
    labels() { return [...entries.keys()]; },
    defaultLabel: fallback,
    makeDefault(label) {
      const key = entries.get(label);
      if (key === undefined) throw new Error("Cannot make an unsaved Linear credential the default.");
      const rest = [...entries].filter(([name]) => name !== label);
      entries.clear();
      entries.set(label, key);
      for (const [name, value] of rest) entries.set(name, value);
    },
    async get(label, signal) {
      const saved = secret(label);
      return saved === null ? null : storage.reveal(env, saved, signal);
    },
    set(key, label) {
      const name = label ?? fallback() ?? defaultCredentialLabel;
      if (!validCredentialLabel(name)) throw new Error("Invalid Linear credential label.");
      if (key === null) return forget(name);
      if (!validLinearKey(key)) throw new Error("Enter a nonblank Linear personal API key without whitespace or control characters.");
      if (entries.get(name)?.token !== key) entries.set(name, { token: key });
    },
    association(repository) { return associations.get(repository) ?? null; },
    associate(repository, label) {
      if (label === null) { associations.delete(repository); return; }
      if (!entries.has(label)) throw new Error("Cannot associate an unsaved Linear credential.");
      associations.set(repository, label);
    },
    users(label) { return [...associations].filter(([, associated]) => associated === label).map(([repository]) => repository); },
    select(repository) { return selectCredential([...entries.keys()], repository === null ? null : associations.get(repository) ?? null); },
    changes() {
      const changes: LinearCredentialChange[] = [];
      for (const label of new Set([...initialEntries.keys(), ...entries.keys()])) {
        if (JSON.stringify(initialEntries.get(label)) === JSON.stringify(entries.get(label))) continue;
        changes.push({ kind: "entry", action: entries.has(label) ? "save" : "remove", label });
      }
      for (const repository of new Set([...initialAssociations.keys(), ...associations.keys()])) {
        const label = associations.get(repository) ?? null;
        // Removing an entry already reports its dropped associations.
        if ((initialAssociations.get(repository) ?? null) === label) continue;
        if (label === null && !entries.has(initialAssociations.get(repository)!)) continue;
        changes.push({ kind: "association", repository, label });
      }
      const now = fallback();
      if (initialDefault !== null && now !== null && now !== initialDefault) changes.push({ kind: "default", label: now });
      return changes;
    },
    serialize(moved) {
      const stored = [...entries].map(([label, saved]) => ({ label, ...storedAs(saved, moved) }));
      const referenced = stored.some(entry => entry.keyring !== undefined);
      // A lone "default" entry, or none, keeps the original single-key format readable by older Timber.
      if (!referenced && associations.size === 0 && (entries.size === 0 || (entries.size === 1 && entries.has(defaultCredentialLabel)))) {
        return JSON.stringify({ version: 1, token: stored[0]?.token ?? null }, null, 2) + "\n";
      }
      return JSON.stringify({
        version: referenced ? 3 : 2,
        entries: stored,
        associations: [...associations].map(([repository, label]) => ({ repository, label })),
      }, null, 2) + "\n";
    },
  };
}

export function linearDraft(store: LinearCredentialStore): StoredDraft {
  return storage.draft(store, { changed: () => store.changes().length > 0, empty: () => store.labels().length === 0 });
}

/** Moves any plain keys in the file into the system keyring once the current work is done. */
export function moveLinearLoginsLater(store: LinearCredentialStore): void {
  storage.moveLater(store, async () => linearDraft(await readLinearCredentialStore(store.env)));
}

/** Null means no saved key; otherwise this repository's selected key, else the default key. */
export async function loadSavedLinearKey(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal,
  repository: string | null = null): Promise<string | null> {
  const selected = (store: LinearCredentialStore) => {
    const selection = store.select(repository);
    return selection.kind === "missing" ? null : store.secret(selection.label);
  };
  const store = await readLinearCredentialStore(env, signal);
  moveLinearLoginsLater(store);
  const secret = selected(store);
  if (secret === null) return null;
  return storage.load(env, secret, async () => selected(await readLinearCredentialStore(env, signal)), signal);
}

/** Credentials publish first; config's successful publication is the shared commit point. */
export function withLinearCredentialSave(store: LinearCredentialStore, publishConfig: () => Promise<void>, signal?: AbortSignal,
  options: SaveOptions = {}): Promise<void> {
  return storage.save(linearDraft(store), publishConfig, signal, options);
}
