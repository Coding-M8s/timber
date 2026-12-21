import { safeDisplay } from "../display";
import { keyringProbed, keyringWriteBlock, probeKeyring } from "../platform/keyring";
import type { CommandIO } from "../services";
import { SetupCancelled } from "./types";
import type { SetupPrompt } from "./types";

/** Where the secrets setup saves will go, and why when that is the file. */
export type SecretDestination = { keyring: true } | { keyring: false; reason: string };

const blocked = {
  off: "TIMBER_KEYRING=off.",
  ci: "CI is set, so Timber does not write to the system keyring.",
  ssh: "This is an SSH session, so Timber does not write to the system keyring.",
};

type Waiting = Pick<SetupPrompt, "signal" | "status">;

async function destination(env: NodeJS.ProcessEnv, io: CommandIO, { signal, status }: Waiting): Promise<SecretDestination> {
  const block = keyringWriteBlock(env);
  if (block !== null) return { keyring: false, reason: blocked[block] };
  if (!keyringProbed()) {
    const waiting = "Checking the system keyring; it may ask you to unlock it.";
    if (status) status(waiting); else io.stdout(`${waiting}\n`);
  }
  try {
    if (await probeKeyring(signal)) return { keyring: true };
  } catch (error) {
    if (signal?.aborted) throw new SetupCancelled();
    throw error;
  }
  return { keyring: false, reason: "No usable system keyring was found, or it is locked." };
}

/** Says where secrets are kept before anything is entered. `referenced` means one is already in the keyring. */
export async function explainSecretStorage(env: NodeJS.ProcessEnv, io: CommandIO, prompt: Waiting,
  referenced: boolean): Promise<SecretDestination> {
  const result = await destination(env, io, prompt);
  if (result.keyring) {
    io.stdout("Keys and tokens are kept in the system keyring; the rest stays in that file, shared across repositories. Changes apply on Save.\n");
    return result;
  }
  io.stdout(process.platform === "win32"
    ? "Plaintext storage limited by Windows ACLs to your account, SYSTEM and Administrators, shared across repositories. Changes apply on Save.\n"
    : "Personal plaintext, owner-only storage shared across repositories. Changes apply on Save.\n");
  io.stdout(`${result.reason} Keys and tokens you save now stay in that file.\n`);
  if (referenced) io.stdout("A saved login is in the system keyring and may not be readable here. A login that replaces it is saved in plaintext.\n");
  return result;
}

/** A review's line saying where the drafted secrets go. */
export function destinationLine(path: string, result: SecretDestination | undefined): string {
  const storage = result?.keyring ? "secrets in the system keyring" : "plaintext; private storage";
  return `Personal credential destination: ${safeDisplay(path)} (${storage}).\n`;
}
