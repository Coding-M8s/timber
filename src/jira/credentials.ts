import { z } from "zod";
import { configFileSchema } from "../config";
import { credentialStorage } from "../platform/credential-file";
import type { SaveOptions, StoredDraft } from "../platform/credential-file";
import { keyringIdSchema, plaintextOf, storedAs } from "../platform/stored-secret";
import type { Secret } from "../platform/stored-secret";
import type { JiraConfig } from "../types";
import { credentialLabelSchema, defaultCredentialLabel, repositoryKeySchema, selectCredential, validCredentialLabel } from "../credential-selection";
import type { CredentialSelection } from "../credential-selection";

export interface JiraCredentials { email: string; token: string }
const pairSchema = z.object({
  email: z.string().regex(/^[^\s:@]+@[^\s:@]+$/u),
  token: z.string().min(1).refine(value => value.trim().length > 0 && !/[\u0000-\u0020\u007f-\u009f]/u.test(value)),
});
const recordSchema = pairSchema.extend({ siteUrl: z.string(), cloudId: z.string().optional() }).strict();
const legacySchema = z.object({ version: z.literal(1), records: z.array(recordSchema) }).strict();
const labeledRecord = recordSchema.extend({ label: credentialLabelSchema }).strict();
const keyringRecord = z.object({ label: credentialLabelSchema, siteUrl: z.string(), cloudId: z.string().optional(),
  email: pairSchema.shape.email, keyring: keyringIdSchema }).strict();
const associationList = z.array(z.object({ repository: repositoryKeySchema, siteUrl: z.string(), cloudId: z.string().optional(),
  label: credentialLabelSchema }).strict());
// Version 3 says some tokens are in the system keyring, so older releases refuse it.
const storeSchema = z.discriminatedUnion("version", [
  z.object({ version: z.literal(2), records: z.array(labeledRecord), associations: associationList }).strict(),
  z.object({ version: z.literal(3), records: z.array(z.union([labeledRecord, keyringRecord])), associations: associationList }).strict(),
]);
type CredentialRecord = JiraConfig & { email: string; secret: Secret; label: string };
interface Association { config: JiraConfig; repository: string; label: string }

export function validCredentials(pair: JiraCredentials): boolean { return pairSchema.safeParse(pair).success; }

function normalized(config: { siteUrl: string; cloudId?: string | undefined }): JiraConfig {
  const parsed = configFileSchema.shape.jira.safeParse({ site_url: config.siteUrl,
    ...(config.cloudId === undefined ? {} : { cloud_id: config.cloudId }) });
  if (!parsed.success || !parsed.data) throw new Error("Invalid Jira configuration; check site URL and cloud ID.");
  return { siteUrl: parsed.data.site_url,
    ...(parsed.data.cloud_id === undefined ? {} : { cloudId: parsed.data.cloud_id.toLowerCase() }) };
}

export function credentialIdentity(config: JiraConfig): string {
  const value = normalized(config);
  return `${value.siteUrl}|${value.cloudId ?? "unscoped"}`;
}

export type CredentialChange =
  | { kind: "entry"; config: JiraConfig; action: "save" | "remove"; label: string }
  | { kind: "association"; config: JiraConfig; repository: string; label: string | null }
  | { kind: "default"; config: JiraConfig; label: string };

/** Entries and associations are scoped to one normalized site and token mode. */
export interface CredentialStore {
  readonly path: string;
  readonly original: string | null;
  readonly env: NodeJS.ProcessEnv;
  /** Labels for this site and token mode, default first. */
  labels(config: JiraConfig): readonly string[];
  /** The entry repositories without an association use for this site and token mode. */
  defaultLabel(config: JiraConfig): string | null;
  /** Makes a saved entry the default for its site and token mode without changing any association. */
  makeDefault(config: JiraConfig, label: string): void;
  /** Without a label, the pair of the default entry; reads the system keyring when it holds the token. */
  get(config: JiraConfig, label?: string, signal?: AbortSignal): Promise<JiraCredentials | null>;
  /** The entry as the file holds it, without touching the keyring. The email is not secret. */
  saved(config: JiraConfig, label?: string): { email: string; secret: Secret } | null;
  /** Tokens the file still holds as plain values. */
  plaintext(): readonly string[];
  /** Without a label, replaces the default entry (or creates "default"). Removing an entry drops its associations. */
  set(config: JiraConfig, pair: JiraCredentials | null, label?: string): void;
  association(config: JiraConfig, repository: string): string | null;
  associate(config: JiraConfig, repository: string, label: string | null): void;
  users(config: JiraConfig, label: string): readonly string[];
  select(config: JiraConfig, repository: string | null): CredentialSelection;
  changes(): readonly CredentialChange[];
  serialize(moved?: ReadonlyMap<string, string>): string;
}

const storage = credentialStorage({ name: "jira", label: "Jira", override: "JIRA_EMAIL and JIRA_API_TOKEN" });

const entryKey = (identity: string, label: string) => `${identity}\n${label}`;
const associationKey = (identity: string, repository: string) => `${identity}\n${repository}`;

function parseStore(source: string): { records: Map<string, CredentialRecord>; associations: Map<string, Association> } {
  const input: unknown = JSON.parse(source);
  const legacy = legacySchema.safeParse(input);
  const parsed = legacy.success
    ? { records: legacy.data.records.map(record => ({ ...record, label: defaultCredentialLabel })), associations: [] }
    : storeSchema.parse(input);
  const records = new Map<string, CredentialRecord>();
  for (const record of parsed.records) {
    const config = normalized(record);
    const key = entryKey(credentialIdentity(config), record.label);
    if (records.has(key)) throw storage.storeError();
    records.set(key, { ...config, email: record.email, label: record.label,
      secret: "token" in record ? { token: record.token } : { keyring: record.keyring } });
  }
  const associations = new Map<string, Association>();
  for (const association of parsed.associations) {
    const config = normalized(association);
    const identity = credentialIdentity(config);
    const key = associationKey(identity, association.repository);
    if (associations.has(key) || !records.has(entryKey(identity, association.label))) throw storage.storeError();
    associations.set(key, { config, repository: association.repository, label: association.label });
  }
  return { records, associations };
}

const configOf = (record: CredentialRecord): JiraConfig => ({ siteUrl: record.siteUrl, ...(record.cloudId === undefined ? {} : { cloudId: record.cloudId }) });

export async function readCredentialStore(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<CredentialStore> {
  const { path, original } = await storage.read(env, signal);
  let state: ReturnType<typeof parseStore> = { records: new Map(), associations: new Map() };
  if (original !== null) {
    try { state = parseStore(original); }
    catch { throw storage.storeError(); }
  }
  const { records, associations } = state;
  const initialRecords = new Map(records);
  const initialAssociations = new Map(associations);
  const labels = (config: JiraConfig) => {
    const identity = credentialIdentity(config);
    return [...records.values()].filter(record => credentialIdentity(record) === identity).map(record => record.label);
  };
  const fallback = (config: JiraConfig) => labels(config)[0] ?? null;
  const defaultsOf = () => {
    const defaults = new Map<string, CredentialRecord>();
    for (const record of records.values()) if (!defaults.has(credentialIdentity(record))) defaults.set(credentialIdentity(record), record);
    return defaults;
  };
  const initialDefaults = defaultsOf();
  const saved = (config: JiraConfig, label?: string) => {
    const name = label ?? fallback(config);
    const record = name === null ? undefined : records.get(entryKey(credentialIdentity(config), name));
    return record ? { email: record.email, secret: record.secret } : null;
  };
  function forget(identity: string, name: string): void {
    records.delete(entryKey(identity, name));
    for (const [key, association] of associations) {
      if (credentialIdentity(association.config) === identity && association.label === name) associations.delete(key);
    }
  }
  return {
    path, original, env, labels, saved,
    plaintext() { return plaintextOf([...records.values()].map(record => record.secret)); },
    defaultLabel: fallback,
    makeDefault(config, label) {
      const identity = credentialIdentity(config);
      const chosen = records.get(entryKey(identity, label));
      if (!chosen) throw new Error("Cannot make an unsaved Jira credential the default.");
      const all = [...records];
      records.clear();
      // Records of other sites keep their relative order; only this identity's default moves.
      let placed = false;
      for (const [key, record] of all) {
        if (credentialIdentity(record) === identity && !placed) { records.set(entryKey(identity, label), chosen); placed = true; }
        if (key !== entryKey(identity, label)) records.set(key, record);
      }
    },
    async get(config, label, revealSignal) {
      const entry = saved(config, label);
      return entry === null ? null : { email: entry.email, token: await storage.reveal(env, entry.secret, revealSignal) };
    },
    set(config, pair, label) {
      const identity = credentialIdentity(config);
      const name = label ?? fallback(config) ?? defaultCredentialLabel;
      if (!validCredentialLabel(name)) throw new Error("Invalid Jira credential label.");
      if (pair === null) return forget(identity, name);
      if (!validCredentials(pair)) throw new Error("Enter a valid Atlassian email and a nonblank API token without whitespace or control characters.");
      const current = records.get(entryKey(identity, name));
      if (current?.email === pair.email && current.secret.token === pair.token) return;
      records.set(entryKey(identity, name), { ...normalized(config), email: pair.email, label: name, secret: { token: pair.token } });
    },
    association(config, repository) { return associations.get(associationKey(credentialIdentity(config), repository))?.label ?? null; },
    associate(config, repository, label) {
      const identity = credentialIdentity(config);
      if (label === null) { associations.delete(associationKey(identity, repository)); return; }
      if (!records.has(entryKey(identity, label))) throw new Error("Cannot associate an unsaved Jira credential.");
      associations.set(associationKey(identity, repository), { config: normalized(config), repository, label });
    },
    users(config, label) {
      const identity = credentialIdentity(config);
      return [...associations.values()].filter(association => credentialIdentity(association.config) === identity
        && association.label === label).map(association => association.repository);
    },
    select(config, repository) {
      return selectCredential(labels(config), repository === null ? null
        : associations.get(associationKey(credentialIdentity(config), repository))?.label ?? null);
    },
    changes() {
      const changes: CredentialChange[] = [];
      for (const key of new Set([...initialRecords.keys(), ...records.keys()])) {
        const before = initialRecords.get(key); const after = records.get(key);
        if (JSON.stringify(before) === JSON.stringify(after)) continue;
        const record = (after ?? before)!;
        changes.push({ kind: "entry", config: configOf(record), action: after ? "save" : "remove", label: record.label });
      }
      for (const key of new Set([...initialAssociations.keys(), ...associations.keys()])) {
        const before = initialAssociations.get(key); const after = associations.get(key);
        if (before?.label === after?.label) continue;
        const association = (after ?? before)!;
        // Removing an entry already reports its dropped associations.
        if (!after && !records.has(entryKey(credentialIdentity(association.config), association.label))) continue;
        changes.push({ kind: "association", config: association.config, repository: association.repository, label: after?.label ?? null });
      }
      const defaults = defaultsOf();
      for (const [identity, before] of initialDefaults) {
        const after = defaults.get(identity);
        if (after && after.label !== before.label) changes.push({ kind: "default", config: configOf(after), label: after.label });
      }
      return changes;
    },
    serialize(moved) {
      const stored = [...records.values()].map(({ label, secret, ...site }) => ({ label, ...site, ...storedAs(secret, moved) }));
      const referenced = stored.some(record => record.keyring !== undefined);
      // Default-only entries without associations keep the original format readable by older Timber.
      if (!referenced && associations.size === 0 && stored.every(record => record.label === defaultCredentialLabel)) {
        return JSON.stringify({ version: 1, records: stored.map(({ label: _label, ...record }) => record) }, null, 2) + "\n";
      }
      return JSON.stringify({
        version: referenced ? 3 : 2,
        records: stored,
        associations: [...associations.values()].map(({ config, repository, label }) => ({ repository, ...config, label })),
      }, null, 2) + "\n";
    },
  };
}

export function jiraDraft(store: CredentialStore): StoredDraft {
  return storage.draft(store, {
    changed: () => store.changes().length > 0,
    empty: () => (JSON.parse(store.serialize()) as { records: unknown[] }).records.length === 0,
  });
}

/** Moves any plain tokens in the file into the system keyring once the current work is done. */
export function moveJiraLoginsLater(store: CredentialStore): void {
  storage.moveLater(store, async () => jiraDraft(await readCredentialStore(store.env)));
}

/** Null means no saved pair; otherwise this repository's selected pair, else the default for this site and token mode. */
export async function loadSavedCredentials(config: JiraConfig, env: NodeJS.ProcessEnv = process.env,
  repository: string | null = null): Promise<JiraCredentials | null> {
  const selected = (store: CredentialStore) => {
    const selection = store.select(config, repository);
    return selection.kind === "missing" ? null : store.saved(config, selection.label);
  };
  const store = await readCredentialStore(env);
  moveJiraLoginsLater(store);
  const entry = selected(store);
  if (entry === null) return null;
  let { email } = entry;
  const token = await storage.load(env, entry.secret, async () => {
    const current = selected(await readCredentialStore(env));
    if (current !== null) email = current.email;
    return current?.secret ?? null;
  });
  return token === null ? null : { email, token };
}

/** Credentials publish first; config's successful publication is the shared commit point. */
export function withCredentialSave(store: CredentialStore, publishConfig: () => Promise<void>, signal?: AbortSignal,
  options: SaveOptions = {}): Promise<void> {
  return storage.save(jiraDraft(store), publishConfig, signal, options);
}
