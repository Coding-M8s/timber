import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { branch, capture, exampleFile, offline, services, withReviewRepositories } from "./helpers/review";
import { readAppReview } from "../src/commands/app-review";
import type { AppReviewServices } from "../src/commands/app-review";
import { runReviewPublish } from "../src/commands/review";
import { discoverRepository } from "../src/git/repository";
import { listWorktreeInventory } from "../src/git/worktrees";
import { loadRepositoryConfig } from "../src/config";

const fixtures = new URL("../docs/review/", import.meta.url);
// Regenerate the documented fixtures with TIMBER_UPDATE_FIXTURES=1 after an intended record change.
const update = process.env.TIMBER_UPDATE_FIXTURES === "1";

function appServices(login = "alice", fail = false): AppReviewServices {
  return {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository, {}),
    listWorktreeInventory: repository => listWorktreeInventory(repository),
    readLogin: async () => { if (fail) throw new Error("No usable GitHub login. Sign in with gh auth login."); return { login }; },
    env: {},
  };
}

/** Paths and times differ per run; the documented fixtures use stable stand-ins. */
function normalize(record: unknown, directory: string): unknown {
  const commit = (record as { commit: string | null }).commit;
  // The commit's ID depends on the time it was written.
  const stable = commit === null ? record : { ...(record as object), commit: "0".repeat(40) };
  return JSON.parse(JSON.stringify(stable).replaceAll(JSON.stringify(directory).slice(1, -1), "/home/me/code")
    .replace(/\/home\/me\/code[^"]*/gu, path => path.replaceAll("\\\\", "/"))
    .replace(/"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"/gu, "\"2026-03-01T12:00:00.000Z\""));
}

async function matchesFixture(name: string, record: unknown, directory: string): Promise<void> {
  const actual = normalize(record, directory);
  const path = new URL(name, fixtures);
  if (update) await writeFile(path, JSON.stringify(actual, null, 2) + "\n");
  expect(actual).toEqual(JSON.parse(await readFile(path, "utf8")));
}

test("read, decide and sync answer with the documented records", async () => {
  await withReviewRepositories(async ({ directory, a, b }) => {
    const none = await readAppReview(a, "read", a, {}, appServices());
    expect(none).toMatchObject({ outcome: "none", rounds: [], review: null, shared: true, remote: "origin" });

    const shot = join(directory, "sync-output.png");
    await writeFile(shot, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    expect(await runReviewPublish({ file: exampleFile, shot: [shot] }, capture(a).context, services())).toBe(0);

    const decided = await readAppReview(b, "decide", b, { finding: "push-moves-ref", pick: "retry", note: "Cheaper for now." }, appServices("bob"));
    await matchesFixture("app-review-decide.json", decided, directory);

    // Offline, the decision is still saved, and the record says it is not shared yet.
    const local = await offline(a, () => readAppReview(a, "decide", branch, { question: "offline-mode", answer: "Keep it." }, appServices()));
    expect(local).toMatchObject({ outcome: "saved", shared: false, me: { login: "alice" }, reason: null });
    expect(local.warnings.at(-1)).toContain("The decision is saved locally; run timber review sync to share it.");

    // read uses no network: B's decision is not seen until sync.
    const read = await readAppReview(a, "read", a, {}, appServices());
    expect(read).toMatchObject({ outcome: "found", shared: false, me: null });
    expect(read.decisions.map(entry => entry.login)).toEqual(["alice"]);

    const synced = await readAppReview(a, "sync", a, {}, appServices());
    await matchesFixture("app-review-sync.json", synced, directory);
    await matchesFixture("app-review-read.json", await readAppReview(a, "read", a, {}, appServices()), directory);
  });
});

test("failures answer with a failed record and a reason", async () => {
  await withReviewRepositories(async ({ directory, a }) => {
    const missing = await readAppReview(a, "read", join(directory, "nowhere"), {}, appServices());
    await matchesFixture("app-review-failed.json", missing, directory);
    expect(await readAppReview(a, "decide", a, { finding: "x", pick: "fix" }, appServices("alice", true)))
      .toMatchObject({ outcome: "failed", reason: "sign-in-needed", diagnostic: "No usable GitHub login. Sign in with gh auth login." });
    expect(await readAppReview(a, "decide", a, { finding: "x", pick: "fix" }, appServices()))
      .toMatchObject({ outcome: "failed", reason: "refused", diagnostic: 'No review has been published for "feature/login".' });
    expect(await offline(a, () => readAppReview(a, "sync", a, {}, appServices())))
      .toMatchObject({ outcome: "failed", reason: "offline" });
  });
});
