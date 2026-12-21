import type { KeyringBackend } from "../../src/platform/keyring";

const unreachable = async (): Promise<never> => { throw new Error("no keyring in tests"); };

/** The keyring every test gets unless it installs its own: as on a headless machine. */
export const unavailableKeyring: KeyringBackend = { get: unreachable, set: unreachable, delete: unreachable };

interface FakeKeyring extends KeyringBackend {
  readonly items: Map<string, string>;
  /** "set linear:<id>" and so on, in call order. */
  readonly calls: string[];
}

/** An in-memory keyring. `override` replaces single operations to stand in for a locked or failing one. */
export function fakeKeyring(override: (items: Map<string, string>) => Partial<KeyringBackend> = () => ({})): FakeKeyring {
  const items = new Map<string, string>();
  const calls: string[] = [];
  const memory: KeyringBackend = {
    async get(account) { return items.get(account) ?? null; },
    async set(account, value) { items.set(account, value); },
    async delete(account) { return items.delete(account); },
  };
  const backend = { ...memory, ...override(items) };
  return {
    items, calls,
    get: account => { calls.push(`get ${account}`); return backend.get(account); },
    set: (account, value) => { calls.push(`set ${account}`); return backend.set(account, value); },
    delete: account => { calls.push(`delete ${account}`); return backend.delete(account); },
  };
}
