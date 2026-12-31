import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { lookupBitbucketLogin } from "../src/app-pr/read";
import { applyAppConfig, createAppConfigReport, readAppConfig } from "../src/app-config/settings";
import { loadSavedBitbucketLogin, readBitbucketCredentialStore, withBitbucketCredentialSave } from "../src/bitbucket/credentials";
import { loadSavedCredentials, jiraDraft, readCredentialStore, withCredentialSave } from "../src/jira/credentials";
import { linearDraft, loadSavedLinearKey, readLinearCredentialStore, withLinearCredentialSave } from "../src/linear/credentials";
import { replaceKeyringBackend, keyringPending } from "../src/platform/keyring";
import type { KeyringBackend } from "../src/platform/keyring";
import { keyringRetryPath, runScheduledKeyringMoves } from "../src/platform/keyring-move";
import { keyringTransaction } from "../src/platform/keyring-transaction";
import { KeyringUnreadable } from "../src/platform/stored-secret";
import { createSetupHandler } from "../src/commands/setup";
import { createLinearSetupSession } from "../src/setup/linear";
import { SetupCancelled, SetupVisibilityError } from "../src/setup/types";
import type { SetupPrompt, SetupTarget } from "../src/setup/types";
import { fakeKeyring } from "./helpers/keyring";
import { repositoryFixture } from "./helpers/services";
import { posixTest } from "./helpers/platform";

const repoA = "/synthetic/repo-a/.git";
const jira = { siteUrl: "https://example.atlassian.net" };
const jiraPair = { email: "dev@example.invalid", token: "SYNTHETIC_JIRA" };
const bitbucket = { email: "dev@example.invalid", token: "SYNTHETIC_BITBUCKET" };

let restore: (() => void) | undefined;
afterEach(() => { restore?.(); restore = undefined; });

/** Installs a keyring for one test; without this the preload's unreachable one is used. */
function use<T extends KeyringBackend>(keyring: T, limits?: { lookupMs: number; writeMs: number }): T {
  restore?.();
  restore = replaceKeyringBackend(keyring, limits);
  return keyring;
}

interface Files { linear: string; jira: string; bitbucket: string }

async function fixture(run: (env: NodeJS.ProcessEnv, files: Files, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "timber-keyring-"));
  const env = { HOME: root, XDG_CONFIG_HOME: join(root, "config") };
  const file = (name: string) => join(root, "config/timber/credentials", `${name}.json`);
  try {
    // Earlier tests may have left moves noted for folders that are now gone.
    await runScheduledKeyringMoves();
    await run(env, { linear: file("linear"), jira: file("jira"), bitbucket: file("bitbucket") }, root);
  } finally { await rm(root, { recursive: true, force: true }); }
}

/** Plain files, as an earlier release wrote them. */
async function seed(env: NodeJS.ProcessEnv): Promise<void> {
  const linear = await readLinearCredentialStore(env);
  linear.set("SYNTHETIC_FIRST", "default");
  linear.set("SYNTHETIC_ACME", "acme");
  linear.associate(repoA, "acme");
  await withLinearCredentialSave(linear, async () => {});
  const jiraStore = await readCredentialStore(env);
  jiraStore.set(jira, jiraPair);
  await withCredentialSave(jiraStore, async () => {});
  const bitbucketStore = await readBitbucketCredentialStore(env);
  bitbucketStore.set(bitbucket);
  await withBitbucketCredentialSave(bitbucketStore, async () => {});
}

async function move(env: NodeJS.ProcessEnv): Promise<void> {
  await loadSavedLinearKey(env);
  await loadSavedCredentials(jira, env);
  await loadSavedBitbucketLogin(env);
  await runScheduledKeyringMoves();
}

const contents = async (files: Files) => (await Promise.all(Object.values(files).map(path => readFile(path, "utf8")))).join("");
const secrets = (keyring: { items: Map<string, string> }) => [...keyring.items.values()].sort();

test("a first use moves every saved secret and keeps logins, labels and selections working", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    const keyring = use(fakeKeyring());
    expect(await loadSavedLinearKey(env, undefined, repoA)).toBe("SYNTHETIC_ACME");
    expect(await loadSavedCredentials(jira, env)).toEqual(jiraPair);
    expect(await loadSavedBitbucketLogin(env)).toEqual(bitbucket);
    // Reading a plain login never calls the keyring, so a locked one cannot slow a lookup.
    expect(keyring.calls).toEqual([]);
    await runScheduledKeyringMoves();

    expect(await contents(files)).not.toContain("SYNTHETIC");
    expect(JSON.parse(await readFile(files.linear, "utf8")).version).toBe(3);
    expect(JSON.parse(await readFile(files.jira, "utf8")).version).toBe(3);
    expect(JSON.parse(await readFile(files.bitbucket, "utf8")).version).toBe(2);
    expect(secrets(keyring)).toEqual(["SYNTHETIC_ACME", "SYNTHETIC_BITBUCKET", "SYNTHETIC_FIRST", "SYNTHETIC_JIRA"]);
    expect((await readLinearCredentialStore(env)).labels()).toEqual(["default", "acme"]);
    expect(await loadSavedLinearKey(env, undefined, repoA)).toBe("SYNTHETIC_ACME");
    expect(await loadSavedLinearKey(env)).toBe("SYNTHETIC_FIRST");
    expect(await loadSavedCredentials(jira, env)).toEqual(jiraPair);
    expect(await loadSavedBitbucketLogin(env)).toEqual(bitbucket);
    expect(existsSync(keyringRetryPath(env))).toBe(false);
  });
});

test("a move that fails part way keeps the file, leaves no item and waits a day", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    const before = await readFile(files.linear, "utf8");
    let written = 0;
    const failing = use(fakeKeyring(items => ({ set: async (account, value) => {
      // The marker is claimed before the first keyring call.
      expect(existsSync(keyringRetryPath(env))).toBe(true);
      if (!account.startsWith("probe:") && ++written === 2) throw new Error("keyring full");
      items.set(account, value);
    } })));
    await loadSavedLinearKey(env);
    await runScheduledKeyringMoves();
    expect(await readFile(files.linear, "utf8")).toBe(before);
    expect(failing.items.size).toBe(0);
    expect(await loadSavedLinearKey(env, undefined, repoA)).toBe("SYNTHETIC_ACME");

    const later = use(fakeKeyring());
    await loadSavedLinearKey(env);
    await runScheduledKeyringMoves();
    expect(later.calls).toEqual([]);

    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(keyringRetryPath(env), dayAgo, dayAgo);
    await loadSavedLinearKey(env);
    await runScheduledKeyringMoves();
    expect(await readFile(files.linear, "utf8")).not.toContain("SYNTHETIC");
    expect(existsSync(keyringRetryPath(env))).toBe(false);
  });
});

test("a value that does not read back, or a locked keyring, leaves the files as they were", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    const before = await contents(files);
    const wrong = use(fakeKeyring(items => ({ get: async account => account.startsWith("probe:") ? items.get(account)! : "other" })));
    await move(env);
    expect(await contents(files)).toBe(before);
    expect(wrong.items.size).toBe(0);

    await rm(keyringRetryPath(env), { force: true });
    use(fakeKeyring(() => ({ set: async () => { throw new Error("locked"); }, get: async () => null, delete: async () => false })));
    await move(env);
    expect(await contents(files)).toBe(before);
    expect(await loadSavedCredentials(jira, env)).toEqual(jiraPair);
  });
});

test("CI, SSH and TIMBER_KEYRING=off never write to the keyring", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    const before = await contents(files);
    const keyring = use(fakeKeyring());
    for (const extra of [{ CI: "true" }, { SSH_CONNECTION: "synthetic" }, { SSH_TTY: "/dev/pts/9" }, { TIMBER_KEYRING: "off" }]) {
      await move({ ...env, ...extra });
      const store = await readLinearCredentialStore({ ...env, ...extra });
      store.set("SYNTHETIC_CHANGED", "acme");
      await withLinearCredentialSave(store, async () => {});
      const undo = await readLinearCredentialStore({ ...env, ...extra });
      undo.set("SYNTHETIC_ACME", "acme");
      await withLinearCredentialSave(undo, async () => {});
    }
    expect(keyring.calls).toEqual([]);
    expect(await contents(files)).toBe(before);
    expect(existsSync(keyringRetryPath(env))).toBe(false);
  });
});

test("a moved login the keyring does not give back says where it is, without any secret", async () => {
  await fixture(async env => {
    await seed(env);
    const keyring = use(fakeKeyring());
    await move(env);
    keyring.items.clear();

    const failure = await loadSavedLinearKey(env).catch((error: unknown) => error as Error);
    expect(failure).toBeInstanceOf(KeyringUnreadable);
    expect((failure as Error).message).toContain("service timber, account linear:");
    expect((failure as Error).message).toContain("LINEAR_API_KEY");
    expect((failure as Error).message).not.toContain("SYNTHETIC");

    const before = keyring.calls.length;
    await expect(loadSavedLinearKey({ ...env, TIMBER_KEYRING: "off" })).rejects.toThrow("TIMBER_KEYRING=off");
    expect(keyring.calls.length).toBe(before);

    // The pull request lookup passes the message on instead of asking for a new login.
    await expect(lookupBitbucketLogin({ login: async () => { throw failure; }, fetch: async () => new Response(), timeoutMs: 100 },
      new AbortController().signal)).rejects.toThrow("account linear:");
  });
});

test("a replaced or removed login loses its item only after the file is published", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    const keyring = use(fakeKeyring());
    await move(env);

    const replace = await readLinearCredentialStore(env);
    replace.set("SYNTHETIC_NEW", "acme");
    await withLinearCredentialSave(replace, async () => { expect(secrets(keyring)).toContain("SYNTHETIC_ACME"); });
    expect(secrets(keyring)).not.toContain("SYNTHETIC_ACME");
    expect(secrets(keyring)).toContain("SYNTHETIC_NEW");
    expect(await readFile(files.linear, "utf8")).not.toContain("SYNTHETIC");

    const remove = await readLinearCredentialStore(env);
    remove.set(null, "acme");
    await withLinearCredentialSave(remove, async () => {});
    expect(secrets(keyring)).not.toContain("SYNTHETIC_NEW");

    const bitbucketStore = await readBitbucketCredentialStore(env);
    bitbucketStore.set(null);
    await withBitbucketCredentialSave(bitbucketStore, async () => {});
    expect(secrets(keyring)).not.toContain("SYNTHETIC_BITBUCKET");
    expect(existsSync(files.bitbucket)).toBe(false);
  });
});

test("a failed publication keeps the old items and removes the new ones, with no lock held for the keyring", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    const locked: string[] = [];
    const lockHeld = () => ["linear", "jira"].filter(name => existsSync(join(dirname(files.linear), `.${name}.lock`)));
    const keyring = use(fakeKeyring(items => ({
      set: async (account, value) => { locked.push(...lockHeld()); items.set(account, value); },
    })));
    const before = await contents(files);
    const jiraStore = await readCredentialStore(env);
    jiraStore.set(jira, { ...jiraPair, token: "SYNTHETIC_JIRA_NEW" });
    const linear = await readLinearCredentialStore(env);
    linear.set("SYNTHETIC_LINEAR_NEW", "acme");
    await expect(keyringTransaction({}, async transaction => {
      await transaction.prepare(jiraDraft(jiraStore));
      await transaction.prepare(linearDraft(linear));
      await withCredentialSave(jiraStore, () => withLinearCredentialSave(linear,
        async () => { throw new SetupVisibilityError("visible"); }, undefined, { transaction }), undefined, { transaction });
    })).rejects.toThrow("visible");
    expect(await contents(files)).toBe(before);
    expect(keyring.items.size).toBe(0);
    expect(locked).toEqual([]);
  });
});

test("a keyring that fails for one file of a nested save loses nothing", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    const keyring = use(fakeKeyring(items => ({
      set: async (account, value) => { if (account.startsWith("linear:")) throw new Error("full"); items.set(account, value); },
    })));
    const warnings: string[] = [];
    const jiraStore = await readCredentialStore(env);
    jiraStore.set(jira, { ...jiraPair, token: "SYNTHETIC_JIRA_NEW" });
    const linear = await readLinearCredentialStore(env);
    linear.set("SYNTHETIC_LINEAR_NEW", "acme");
    await keyringTransaction({ warn: message => { warnings.push(message); } }, async transaction => {
      await transaction.prepare(jiraDraft(jiraStore));
      await transaction.prepare(linearDraft(linear));
      await withCredentialSave(jiraStore, () => withLinearCredentialSave(linear, async () => {}, undefined, { transaction }),
        undefined, { transaction });
    });
    expect(warnings.join()).toContain("Linear login stays in plaintext");
    expect(warnings.join()).not.toContain("SYNTHETIC");
    expect(await readFile(files.linear, "utf8")).toContain("SYNTHETIC_LINEAR_NEW");
    expect(await readFile(files.jira, "utf8")).not.toContain("SYNTHETIC");
    expect(secrets(keyring)).toEqual(["SYNTHETIC_JIRA_NEW"]);
  });
});

test("a locked file delays nothing and leaves no item behind", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    const before = await readFile(files.linear, "utf8");
    const keyring = use(fakeKeyring());
    const lock = join(dirname(files.linear), ".linear.lock");
    await writeFile(lock, "", { mode: 0o600 });
    await loadSavedLinearKey(env);
    await runScheduledKeyringMoves();
    expect(await readFile(files.linear, "utf8")).toBe(before);
    expect(keyring.items.size).toBe(0);
    expect(existsSync(keyringRetryPath(env))).toBe(false);
  });
});

posixTest("fileMode")("an incomplete rollback keeps the new item, and an unremovable old one is reported", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    const keyring = use(fakeKeyring(() => ({ delete: async () => false })));
    await move(env);

    const warnings: string[] = [];
    const replace = await readLinearCredentialStore(env);
    replace.set("SYNTHETIC_NEW", "acme");
    await withLinearCredentialSave(replace, async () => {}, undefined, { warn: message => { warnings.push(message); } });
    expect(warnings.join()).toContain("Could not confirm that the keyring entry was removed (service timber, account linear:");
    expect(await loadSavedLinearKey(env, undefined, repoA)).toBe("SYNTHETIC_NEW");

    const broken = await readLinearCredentialStore(env);
    broken.set("SYNTHETIC_BROKEN", "acme");
    await expect(withLinearCredentialSave(broken, async () => {
      await chmod(files.linear, 0o644);
      throw new Error("config publication failed");
    }, undefined, { warn: message => { warnings.push(message); } })).rejects.toThrow("rollback was incomplete");
    expect(secrets(keyring)).toContain("SYNTHETIC_BROKEN");
    expect(warnings.join()).toContain("could not be read back");
  });
});

test("an SSH session removes a login without asking the keyring to unlock", async () => {
  await fixture(async env => {
    await seed(env);
    const keyring = use(fakeKeyring());
    await move(env);
    keyring.calls.length = 0;
    const store = await readBitbucketCredentialStore({ ...env, SSH_TTY: "/dev/pts/9" });
    store.set(null);
    await withBitbucketCredentialSave(store, async () => {});
    expect(keyring.calls.map(call => call.split(" ")[0])).toEqual(["delete"]);
  });
});

test("a lookup rereads a replaced reference within one time budget", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    use(fakeKeyring());
    await move(env);
    const before = await readFile(files.linear, "utf8");
    const id = JSON.parse(before).entries[0].keyring as string;
    const next = "00000000-0000-4000-8000-000000000001";
    let delay = 0;
    use(fakeKeyring(() => ({ get: async account => {
      await new Promise(resolve => setTimeout(resolve, delay));
      if (account.endsWith(id)) { await writeFile(files.linear, before.replace(id, next)); return null; }
      return "SYNTHETIC_REPLACED";
    } })), { lookupMs: 2_000, writeMs: 2_000 });
    expect(await loadSavedLinearKey(env)).toBe("SYNTHETIC_REPLACED");

    // Each read alone is inside the limit; together they are not.
    await writeFile(files.linear, before);
    delay = 1_200;
    await expect(loadSavedLinearKey(env)).rejects.toBeInstanceOf(KeyringUnreadable);
  });
});

test("a write that answers after it was given up on is deleted again", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    const before = await readFile(files.linear, "utf8");
    let answer!: () => void;
    const held = new Promise<void>(resolve => { answer = resolve; });
    const late = use(fakeKeyring(items => ({ set: async (account, value) => {
      if (!account.startsWith("probe:")) await held;
      items.set(account, value);
    } })), { lookupMs: 100, writeMs: 100 });
    await loadSavedLinearKey(env);
    await runScheduledKeyringMoves();
    expect(await readFile(files.linear, "utf8")).toBe(before);
    expect(keyringPending()).toBe(true);
    answer();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(late.items.size).toBe(0);
    expect(keyringPending()).toBe(false);
  });
});

test("saved-login status comes from the files alone", async () => {
  await fixture(async (env, _files, root) => {
    await seed(env);
    const keyring = use(fakeKeyring());
    await move(env);
    keyring.calls.length = 0;
    await mkdir(join(root, "config/timber"), { recursive: true });
    await writeFile(join(root, "config/timber/config.toml"), `[jira]\nsite_url = "${jira.siteUrl}"\n`);
    const { credentials } = await readAppConfig("global", root, env);
    expect([credentials.jira.state, credentials.linear.state, credentials.bitbucket.state]).toEqual(["saved", "saved", "saved"]);
    expect(keyring.calls).toEqual([]);
  });
});

function prompt(answers: (string | boolean | null)[]): SetupPrompt {
  const next = async () => { if (!answers.length) throw new Error("Unexpected question"); return answers.shift()!; };
  return { select: next as SetupPrompt["select"], text: next as SetupPrompt["text"],
    secret: next as NonNullable<SetupPrompt["secret"]>, confirm: next as SetupPrompt["confirm"], close() {} };
}
function capture() {
  let output = "";
  return { io: { stdout(text: string) { output += text; }, stderr(text: string) { output += text; } }, output: () => output };
}

test("setup says keys go to the keyring, saves them there, and a cancelled setup writes nothing", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    const before = await readFile(files.linear, "utf8");
    const keyring = use(fakeKeyring());
    const cancelled = createLinearSetupSession(env);
    await expect(cancelled.edit(prompt(["add", "other", null]), capture().io)).rejects.toBeInstanceOf(SetupCancelled);
    await runScheduledKeyringMoves();
    expect(await readFile(files.linear, "utf8")).toBe(before);
    expect(keyring.items.size).toBe(0);

    const out = capture();
    const session = createLinearSetupSession(env);
    await session.edit(prompt(["replace:acme", "SYNTHETIC_TYPED", false]), out.io);
    session.review(out.io);
    expect(out.output()).toContain("Keys and tokens are kept in the system keyring");
    expect(out.output()).toContain("(secrets in the system keyring)");
    expect(out.output()).not.toContain("SYNTHETIC");
    await session.save(async () => {});
    expect(await readFile(files.linear, "utf8")).not.toContain("SYNTHETIC");
    expect(secrets(keyring)).toEqual(["SYNTHETIC_FIRST", "SYNTHETIC_TYPED"]);
  });
});

test("saving setup without changes still moves the plain keys it opened", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    use(fakeKeyring());
    const session = createLinearSetupSession(env);
    await session.edit(prompt(["keep", false]), capture().io);
    await session.save(async () => {});
    await runScheduledKeyringMoves();
    expect(await readFile(files.linear, "utf8")).not.toContain("SYNTHETIC");
  });
});

test("setup without a keyring says where the keys are and why", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    const out = capture();
    const session = createLinearSetupSession({ ...env, SSH_CONNECTION: "synthetic" });
    await session.edit(prompt(["keep", false]), out.io);
    expect(out.output()).toContain(files.linear);
    expect(out.output()).toMatch(/plaintext/iu);
    expect(out.output()).toContain("This is an SSH session");
    const unreachable = capture();
    await createLinearSetupSession(env).edit(prompt(["keep", false]), unreachable.io);
    expect(unreachable.output()).toContain("No usable system keyring was found");
  });
});

test("cancelling while the keyring is waiting ends the save with the file as it was", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    const before = await readFile(files.linear, "utf8");
    const controller = new AbortController();
    const keyring = use(fakeKeyring(items => ({ set: async (account, value) => {
      if (account.startsWith("probe:")) { items.set(account, value); return; }
      controller.abort();
      await new Promise(() => {});
    } })));
    const linear = await readLinearCredentialStore(env);
    linear.set("SYNTHETIC_CHANGED", "acme");
    await expect(keyringTransaction({ signal: controller.signal }, async transaction => {
      await transaction.prepare(linearDraft(linear));
    })).rejects.toBeInstanceOf(SetupCancelled);
    expect(await readFile(files.linear, "utf8")).toBe(before);
    expect(keyring.items.size).toBe(0);
  });
});

test("a retry marker dated far ahead does not hold moves back", async () => {
  await fixture(async (env, files) => {
    await seed(env);
    use(fakeKeyring());
    const marker = keyringRetryPath(env);
    await mkdir(dirname(marker), { recursive: true });
    await writeFile(marker, "");
    const ahead = new Date(Date.now() + 48 * 60 * 60 * 1000);
    await utimes(marker, ahead, ahead);
    await move(env);
    expect(await contents(files)).not.toContain("SYNTHETIC");
  });
});

/** Runs setup as `timber setup` does, with a screen that drops what it has not drawn when it closes. */
async function runSetup(env: NodeJS.ProcessEnv, root: string, answers: (string | boolean)[], refuseRepository = false) {
  const file = { path: join(root, "repo/.timber.toml"), source: null, values: {} };
  const scopes = { local: file, global: { path: join(root, "config/timber/config.toml"), source: null, values: {} } };
  const repository: SetupTarget = { scope: "repository", path: file.path, file, scopes,
    repository: repositoryFixture(), branches: ["main"], tracked: false, exclude: null };
  const machine: SetupTarget = { ...repository, scope: "global", path: scopes.global.path, file: scopes.global, repository: null };
  const after = capture();
  const shown: string[] = [];
  let open = true;
  const handler = createSetupHandler({
    inspectTarget: async global => global ? machine : repository,
    prompt: () => ({ ...prompt(answers), notice: message => { shown.push(message); },
      status: message => { shown.push(`status: ${message}`); }, close: () => { open = false; } }),
    checkExecutable: async () => true,
    linear: () => createLinearSetupSession(env),
    save: async target => { if (refuseRepository && target.scope === "repository") throw new SetupVisibilityError("visible"); },
  });
  await handler({ global: false }, { cwd: root, interactive: true, io: {
    stdout: text => { expect(open).toBe(false); after.io.stdout(text); },
    stderr: text => { expect(open).toBe(false); after.io.stderr(text); },
  } });
  expect(answers).toEqual([]);
  return { after: after.output(), shown: shown.join("") };
}

const replaceAcme = (value: string) => ["connections", "linear", "replace:acme", value, false, "back", "save"];
const referenced = async (files: Files) => (JSON.parse(await readFile(files.linear, "utf8")) as { entries: { keyring: string }[] })
  .entries.map(entry => `linear:${entry.keyring}`).sort();

test("saving setup puts the keys in the keyring and says so before it checks", async () => {
  await fixture(async (env, files, root) => {
    await seed(env);
    const keyring = use(fakeKeyring());
    const { shown, after } = await runSetup(env, root, replaceAcme("SYNTHETIC_TYPED"));
    expect(shown).toContain("status: Checking the system keyring");
    expect(await readFile(files.linear, "utf8")).not.toContain("SYNTHETIC");
    expect([...keyring.items.keys()].sort()).toEqual(await referenced(files));
    expect(secrets(keyring)).toEqual(["SYNTHETIC_FIRST", "SYNTHETIC_TYPED"]);
    expect(shown + after).not.toContain("SYNTHETIC");
  });
});

test("a keyring warning from Save is written after the screen closes", async () => {
  await fixture(async (env, files, root) => {
    await seed(env);
    use(fakeKeyring(items => ({ set: async (account, value) => {
      if (account.startsWith("linear:")) throw new Error("full");
      items.set(account, value);
    } })));
    const { after } = await runSetup(env, root, replaceAcme("SYNTHETIC_TYPED"));
    expect(after).toContain("Linear login stays in plaintext");
    expect(await readFile(files.linear, "utf8")).toContain("SYNTHETIC_TYPED");
  });
});

test("a refused repository save followed by machine defaults leaves no item without a file", async () => {
  await fixture(async (env, files, root) => {
    await seed(env);
    const keyring = use(fakeKeyring());
    await runSetup(env, root, [...replaceAcme("SYNTHETIC_REFUSED"), "global", ...replaceAcme("SYNTHETIC_KEPT")], true);
    expect([...keyring.items.keys()].sort()).toEqual(await referenced(files));
    expect(secrets(keyring)).toEqual(["SYNTHETIC_FIRST", "SYNTHETIC_KEPT"]);
  });
});

test("app settings save secrets to the keyring, and a failed save leaves no item", async () => {
  await fixture(async (env, files, root) => {
    await seed(env);
    const before = await contents(files);
    const keyring = use(fakeKeyring());
    const apply = async () => applyAppConfig("global", root, {
      schemaVersion: 1, revision: (await readAppConfig("global", root, env)).revision, values: {},
      credentials: { linear: { token: "SYNTHETIC_APP" }, bitbucket: { ...bitbucket, token: "SYNTHETIC_APP_BITBUCKET" } },
    }, { editTracked: false }, createAppConfigReport("global"), env);

    const lock = join(root, "config/timber/config.toml.lock");
    await writeFile(lock, "");
    await expect(apply()).rejects.toThrow("Setup is locked");
    expect(await contents(files)).toBe(before);
    expect(keyring.items.size).toBe(0);

    await rm(lock);
    await apply();
    expect(await readFile(files.linear, "utf8")).not.toContain("SYNTHETIC");
    expect(await readFile(files.bitbucket, "utf8")).not.toContain("SYNTHETIC");
    expect(secrets(keyring)).toEqual(["SYNTHETIC_ACME", "SYNTHETIC_APP", "SYNTHETIC_APP_BITBUCKET"]);
  });
});
