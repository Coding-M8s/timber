import type { SaveOptions, StoredDraft } from "../platform/credential-file";
import type { KeyringTransaction } from "../platform/keyring-transaction";

interface Provider<Store> {
  draft(store: Store): StoredDraft;
  save(store: Store, publishConfig: () => Promise<void>, signal: AbortSignal | undefined, options: SaveOptions): Promise<void>;
  moveLater(store: Store): void;
}

/** The half of a setup session that publishes its credential draft; `loaded` is undefined until setup opens it. */
export function credentialPublication<Store extends { changes(): readonly unknown[] }>(
  loaded: () => Store | undefined, provider: Provider<Store>) {
  return {
    async prepare(transaction: KeyringTransaction): Promise<void> {
      const store = loaded();
      if (store) await transaction.prepare(provider.draft(store));
    },
    async save(publishConfig: () => Promise<void>, signal?: AbortSignal, transaction?: KeyringTransaction): Promise<void> {
      const store = loaded();
      if (!store) return publishConfig();
      await provider.save(store, publishConfig, signal, transaction ? { transaction } : {});
      // Nothing to change can still leave plain values from an earlier release.
      if (!store.changes().length) provider.moveLater(store);
    },
  };
}
