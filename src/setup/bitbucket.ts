import type { CommandIO } from "../services";
import { safeDisplay } from "../display";
import { bitbucketDraft, moveBitbucketLoginLater, readBitbucketCredentialStore, validBitbucketLogin, withBitbucketCredentialSave } from "../bitbucket/credentials";
import type { KeyringTransaction } from "../platform/keyring-transaction";
import { destinationLine, explainSecretStorage } from "./credential-destination";
import { credentialPublication } from "./credential-publication";
import type { SecretDestination } from "./credential-destination";
import type { BitbucketCredentialStore } from "../bitbucket/credentials";
import { SetupCancelled } from "./types";
import type { SetupPrompt } from "./types";

export interface BitbucketSetupSession {
  edit(prompt: SetupPrompt, io: CommandIO): Promise<void>;
  review(io: CommandIO): void;
  /** Writes this session's secrets to the keyring before any credential file is locked. */
  prepare?(transaction: KeyringTransaction): Promise<void>;
  save(publishConfig: () => Promise<void>, signal?: AbortSignal, transaction?: KeyringTransaction): Promise<void>;
}

const validEmail = (email: string) => validBitbucketLogin({ email, token: "x" });

/** The login timber pr uses for bitbucket.org; draft credentials are published only when the whole setup is saved. */
export function createBitbucketSetupSession(env: NodeJS.ProcessEnv = process.env): BitbucketSetupSession {
  let store: BitbucketCredentialStore | undefined;
  let destination: SecretDestination | undefined;
  return {
    async edit(prompt, io) {
      store ??= await readBitbucketCredentialStore(env, prompt.signal);
      io.stdout(`Personal credentials: ${safeDisplay(store.path)}\n`);
      destination = await explainSecretStorage(env, io, prompt, store.saved()?.secret.keyring !== undefined);
      io.stdout("timber pr uses this login to open pull requests on bitbucket.org. Create an API token with scopes under Atlassian account settings > Security: https://id.atlassian.com/manage-profile/security/api-tokens\nChoose Bitbucket and the scopes read:pullrequest:bitbucket and write:pullrequest:bitbucket. Add read:workspace:bitbucket and read:user:bitbucket to let apps suggest reviewers and tell which pull requests you opened, and read:repository:bitbucket to let apps see how the checks of earlier commits ended. Pushing still uses your Git login.\n");
      if (env.BITBUCKET_EMAIL !== undefined || env.BITBUCKET_API_TOKEN !== undefined) {
        io.stdout("BITBUCKET_EMAIL and BITBUCKET_API_TOKEN override the saved login at runtime; an incomplete or invalid pair fails without fallback. Unset them to use the saved login.\n");
      }
      const email = store.email();
      const choices = [
        { value: "keep", label: email ? `Keep saved login for ${safeDisplay(email)} (token hidden)` : "None" },
        { value: "replace", label: email ? "Replace Bitbucket login" : "Enter Bitbucket login" },
        ...(email ? [{ value: "remove", label: "Remove saved Bitbucket login (shared across repositories)" }] : []),
      ];
      const choice = await prompt.select("Bitbucket pull request login", choices, "keep");
      if (choice === null) throw new SetupCancelled();
      if (!choices.some(value => value.value === choice)) throw new Error("Invalid Bitbucket login choice; no settings saved.");
      if (choice === "remove") { store.set(null); return; }
      if (choice !== "replace") return;
      let account: string;
      while (true) {
        const entered = await prompt.text("Atlassian account email", email ?? "");
        if (entered === null) throw new SetupCancelled();
        if (validEmail(entered.trim())) { account = entered.trim(); break; }
        io.stderr("Enter the email address of your Atlassian account. Credentials were not saved.\n");
      }
      while (true) {
        if (!prompt.secret) throw new Error("Hidden token input is unavailable; use an interactive terminal with timber setup.");
        const token = await prompt.secret("Bitbucket API token (hidden, including pasted input)");
        if (token === null) throw new SetupCancelled();
        if (validBitbucketLogin({ email: account, token })) { store.set({ email: account, token }); return; }
        io.stderr("Enter a nonblank API token without whitespace or control characters. Credentials were not saved.\n");
      }
    },
    review(io) {
      if (!store || !store.changes().length) return;
      for (const change of store.changes()) io.stdout(`Bitbucket personal login: ${change.action === "save" ? "save/replace" : "remove"} (token hidden); shared across repositories.\n`);
      io.stdout(destinationLine(store.path, destination));
    },
    ...credentialPublication(() => store, { draft: bitbucketDraft, save: withBitbucketCredentialSave, moveLater: moveBitbucketLoginLater }),
  };
}
