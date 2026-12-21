// Runs the real CLI entry with a stand-in keyring and no network, for tests that need a whole process.
import { replaceKeyringBackend } from "../../src/platform/keyring";
import { fakeKeyring } from "../helpers/keyring";

const never = () => new Promise<never>(() => {});
replaceKeyringBackend(process.env.TEST_KEYRING === "silent" ? { get: never, set: never, delete: never } : fakeKeyring(),
  { lookupMs: 200, writeMs: 200 });

const issue = { identifier: "TIM-7", title: "Keyring", url: "https://linear.app/w/issue/TIM-7", trashed: null, state: { type: "started" } };
globalThis.fetch = (async () => new Response(JSON.stringify({ data: { issue } }))) as unknown as typeof fetch;

// Output already queued when the command ends, as a large listing would leave it.
if (process.env.TEST_FILL) process.stdout.write("x".repeat(Number(process.env.TEST_FILL)) + "\n");

await import("../../src/index");
