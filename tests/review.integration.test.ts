import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "./helpers/git";
import { branch, capture, example, examplePath, offline, refs, services, withReviewRepositories } from "./helpers/review";
import { runReviewDecide, runReviewDecisions, runReviewPublish, runReviewShow, runReviewSync } from "../src/commands/review";
import { ReviewSession } from "../src/review/service";
import { readAppReview } from "../src/commands/app-review";
import { discoverRepository } from "../src/git/repository";
import { listWorktreeInventory } from "../src/git/worktrees";
import { loadRepositoryConfig } from "../src/config";

const ref = `refs/timber/reviews/${branch}`;
const shot = async (directory: string) => {
  const path = join(directory, "sync-output.png");
  await writeFile(path, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
  return path;
};
const publish = async (cwd: string, file: string, extra: Record<string, unknown> = {}) => {
  const out = capture(cwd);
  const code = await runReviewPublish({ file, ...extra }, out.context, services());
  return { code, ...out };
};
const decide = async (cwd: string, login: string, options: Record<string, string>) => {
  const out = capture(cwd);
  const code = await runReviewDecide(options, out.context, services({ login }));
  return { code, ...out };
};
const decisionsOf = async (cwd: string) => {
  const out = capture(cwd);
  expect(await runReviewDecisions({ json: true }, out.context, services())).toBe(0);
  return JSON.parse(out.stdout.join("")).decisions as { login: string; picks: Record<string, string>; notes: Record<string, string>; answers: Record<string, string> }[];
};

test("publish pushes a round to the hidden ref only; show reads it on another machine; normal fetch and push are unchanged", async () => {
  await withReviewRepositories(async ({ directory, remote, a, b }) => {
    const fetchConfig = await git(a, "config", "--get-all", "remote.origin.fetch");
    const published = await publish(a, examplePath.pathname, { shot: [await shot(directory)] });
    expect(published).toMatchObject({ code: 0, stderr: [] });
    expect(published.stdout.join("")).toBe(`Published round 1 of ${branch} to origin (${ref}).\n`);
    expect(await git(remote, "ls-tree", "-r", "--name-only", ref)).toBe("rounds/1/review.json\nrounds/1/shots/sync-output.png");
    // Shots are stored byte for byte.
    expect((await git(remote, "cat-file", "-s", `${ref}:rounds/1/shots/sync-output.png`)).trim()).toBe("11");
    expect(await git(a, "config", "--get-all", "remote.origin.fetch")).toBe(fetchConfig);

    // A plain fetch and push never carry review refs.
    await git(b, "fetch", "-q", "origin");
    expect(await refs(b)).not.toContain("refs/timber");
    await git(b, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "work");
    await git(b, "push", "-q", "origin", branch);
    expect(await git(remote, "for-each-ref", "--format=%(refname)", "refs/timber")).toBe(ref);

    const shown = capture(b);
    expect(await runReviewShow({}, shown.context, services())).toBe(0);
    expect(shown.stdout.join("")).toContain("Review of feature/login, round 1 of 1 (shared through origin)\nVerdict: changes: ");
    expect(shown.stdout.join("")).toContain("Score: 78/100\n  -15 push-moves-ref: A failed push leaves the local ref moved.\n  -7 missing-push-test: ");
    const json = capture(b);
    expect(await runReviewShow({ json: true }, json.context, services())).toBe(0);
    expect(JSON.parse(json.stdout.join(""))).toMatchObject({ schemaVersion: 1, branch, remote: "origin", ref, round: 1, rounds: [1],
      shots: ["sync-output.png"], problem: null, review: { verdict: { state: "changes" }, score: { deductions: [{ finding: "push-moves-ref" }, { finding: "missing-push-test" }] } } });
    expect(await git(b, "status", "--porcelain")).toBe("");
  });
});

test("a refused or offline publish changes no ref, index or file", async () => {
  await withReviewRepositories(async ({ directory, remote, a }) => {
    const before = [await refs(a), await refs(remote), await git(a, "status", "--porcelain")];
    // Evidence names a shot that was not passed.
    await expect(publish(a, examplePath.pathname)).rejects.toThrow('evidence names "sync-output.png"; pass it with --shot.');
    const wrong = await example();
    wrong.target.branch = "main";
    await writeFile(join(directory, "wrong.json"), JSON.stringify(wrong));
    await expect(publish(a, join(directory, "wrong.json"))).rejects.toThrow('target.branch is "main"');
    await expect(publish(a, join(directory, "wrong.json"), { round: "2" })).rejects.toThrow('target.branch is "main"');
    await expect(offline(a, async () => publish(a, examplePath.pathname, { shot: [await shot(directory)] })))
      .rejects.toThrow('Could not read the remote "origin"');
    expect([await refs(a), await refs(remote), await git(a, "status", "--porcelain")]).toEqual(before);
    await expect(publish(a, examplePath.pathname, { shot: [await shot(directory)], round: "2" })).rejects.toThrow("There is no round 2 to replace; the review has no rounds.");
  });
});

test("two logins decide at once with no conflict; one login on two machines merges per finding", async () => {
  await withReviewRepositories(async ({ directory, remote, a, b }) => {
    await publish(a, examplePath.pathname, { shot: [await shot(directory)] });
    // Alice decides on machine A while offline: saved locally, not pushed.
    const local = await offline(a, () => decide(a, "alice", { finding: "push-moves-ref", pick: "fix" }));
    expect(local.code).toBe(1);
    expect(local.stderr.join("")).toContain("Saved fix on finding push-moves-ref for alice locally, but it is not pushed; run timber review sync.");
    // Meanwhile Bob, and Alice on machine B, push their own decisions.
    expect((await decide(b, "bob", { finding: "push-moves-ref", pick: "retry" })).code).toBe(0);
    expect((await decide(b, "Alice", { finding: "push-moves-ref", pick: "leave", note: "later" })).code).toBe(0);
    // Back on A, Alice answers a question, offline again: this file is now newest overall.
    await offline(a, () => decide(a, "alice", { question: "offline-mode", answer: "Keep the local copy." }));

    // Reading a diverged review twice builds the same merge, so polling writes no new objects.
    const reader = new ReviewSession(a, branch, "origin");
    await reader.git.fetch("origin", ref, reader.fetched);
    const first = await reader.readOffline();
    expect(first.commit).not.toBeNull();
    expect((await reader.readOffline()).commit).toBe(first.commit);

    const out = capture(a);
    expect(await runReviewSync({}, out.context, services())).toBe(0);
    expect(out.stdout.join("")).toBe("Review of feature/login is in sync with origin: 1 round, decisions by 2 people.\n");
    const merged = await decisionsOf(a);
    expect(merged.map(entry => entry.login)).toEqual(["alice", "bob"]);
    // B's pick on push-moves-ref is newer than A's, though A's file is newer overall.
    expect(merged[0]).toMatchObject({ picks: { "push-moves-ref": "leave" }, notes: { "push-moves-ref": "later" },
      answers: { "offline-mode": "Keep the local copy." } });
    expect(merged[1]).toMatchObject({ picks: { "push-moves-ref": "retry" } });
    expect(await decisionsOf(b)).toEqual(merged);
    expect(await git(a, "ls-tree", "--name-only", `${ref}:decisions`)).toBe("alice.json\nbob.json");
    expect(await git(a, "rev-parse", ref)).toBe(await git(remote, "rev-parse", ref));
  });
});

test("a new round warns about slugs that vanished, naming who decided on them; a replaced round keeps its number", async () => {
  await withReviewRepositories(async ({ directory, a, b }) => {
    const shotPath = await shot(directory);
    await publish(a, examplePath.pathname, { shot: [shotPath] });
    await decide(b, "bob", { finding: "long-name", pick: "leave" });
    const next = await example();
    next.findings = next.findings.filter((item: { slug: string }) => item.slug !== "long-name");
    delete next.questions;
    await writeFile(join(directory, "round2.json"), JSON.stringify(next));
    const second = await publish(a, join(directory, "round2.json"), { shot: [shotPath] });
    expect(second.stdout.join("")).toContain("Published round 2 of");
    expect(second.stderr.join("")).toBe(
      'warning: Slug "long-name" from round 1 is not in this round; decisions on it by bob are now orphaned.\n'
      + 'warning: Slug "offline-mode" from round 1 is not in this round.\n'
      + "warning: A missing slug is expected when its finding was fixed or left as is. Reuse the old slug only when this round has the same problem under another one.\n");
    // Decisions on a vanished slug are kept and marked.
    const marked = capture(a);
    await runReviewDecisions({}, marked.context, services());
    expect(marked.stdout.join("")).toContain("  long-name: leave (not in the latest round)\n");
    const json = capture(a);
    await runReviewDecisions({ json: true }, json.context, services());
    expect(JSON.parse(json.stdout.join("")).decisions[0]).toMatchObject({ login: "bob", orphaned: ["long-name"] });
    const replaced = await publish(b, examplePath.pathname, { shot: [shotPath], round: "2" });
    expect(replaced.stdout.join("")).toContain("Published round 2 of");
    expect(replaced.stderr).toEqual([]);
    const shown = capture(a);
    await runReviewShow({ json: true }, shown.context, services());
    expect(JSON.parse(shown.stdout.join(""))).toMatchObject({ round: 2, rounds: [1, 2] });
    const text = capture(a);
    await runReviewDecisions({}, text.context, services());
    expect(text.stdout.join("")).toContain("bob, updated ");
    // Round 2 was replaced by one that has long-name again, so nothing is orphaned now.
    expect(text.stdout.join("")).toContain("  long-name: leave\n");
  });
});

test("damaged content on the ref is skipped with a warning, not trusted", async () => {
  await withReviewRepositories(async ({ directory, a }) => {
    await publish(a, examplePath.pathname, { shot: [await shot(directory)] });
    const session = new ReviewSession(a, branch, "origin");
    const tree = new Map([...(await session.git.tree((await session.git.resolve(ref))!))].map(([path, entry]) => [path, entry.id]));
    tree.set("decisions/mallory.json", await session.git.hash("{\"version\":1}"));
    tree.set("decisions/eve.json", await session.git.hash(JSON.stringify({ version: 1, login: "bob", picks: {}, notes: {}, answers: {}, updated: {}, updatedAt: "2026-01-01T00:00:00.000Z" })));
    tree.set("rounds/2/review.json", await session.git.hash("{\"version\":1}"));
    const head = (await session.git.resolve(ref))!;
    await session.git.swap(ref, await session.git.commit(tree, [head], "damage"), head);
    const state = await session.readOffline();
    expect(state.decisions).toEqual([]);
    expect(state.warnings).toContain("Skipped decisions/mallory.json: it is not a valid decisions file.");
    expect(state.warnings).toContain("Skipped decisions/eve.json: it is not a valid decisions file.");
    expect(state.warnings.some(line => line.startsWith("Round 2 cannot be shown: (document)") || line.startsWith("Round 2 cannot be shown: verdict"))).toBe(true);
    await expect(decide(a, "alice", { finding: "long-name", pick: "fix" })).rejects.toThrow("Round 2 cannot be read");
  });
});

// Timber 0.5.5 and older meet a deduction's `finding` as this Timber meets a key it does not know.
test("a deduction key this Timber does not know makes only that round unreadable, and publish refuses it", async () => {
  await withReviewRepositories(async ({ directory, a }) => {
    await publish(a, examplePath.pathname, { shot: [await shot(directory)] });
    const newer = await example();
    newer.score.deductions[0].later = "x";
    const file = join(directory, "newer.json");
    await writeFile(file, JSON.stringify(newer));
    const before = await refs(a);
    const problem = 'score.deductions[0]: Unrecognized key: "later"';
    await expect(publish(a, file, { shot: [await shot(directory)] })).rejects.toThrow(problem);
    expect(await refs(a)).toBe(before);

    const session = new ReviewSession(a, branch, "origin");
    const head = (await session.git.resolve(ref))!;
    const tree = new Map([...(await session.git.tree(head))].map(([path, entry]) => [path, entry.id]));
    tree.set("rounds/2/review.json", await session.git.hash(JSON.stringify(newer)));
    const commit = await session.git.commit(tree, [head], "newer");
    expect(await session.git.push("origin", commit, ref)).toBe("pushed");

    await expect(runReviewShow({}, capture(a).context, services())).rejects.toThrow(`Round 2 cannot be shown: ${problem}`);
    const json = capture(a);
    expect(await runReviewShow({ json: true }, json.context, services())).toBe(0);
    expect(JSON.parse(json.stdout.join(""))).toMatchObject({ round: 2, rounds: [1, 2], review: null, problem });
    const first = capture(a);
    expect(await runReviewShow({ round: "1" }, first.context, services())).toBe(0);
    await expect(decide(a, "alice", { finding: "long-name", pick: "fix" })).rejects.toThrow("Round 2 cannot be read");
    const record = await readAppReview(a, "read", a, {}, { discoverRepository: cwd => discoverRepository(cwd),
      loadConfig: repository => loadRepositoryConfig(repository, {}), listWorktreeInventory: repository => listWorktreeInventory(repository),
      readLogin: async () => ({ login: "alice" }), env: {} });
    expect(record).toMatchObject({ outcome: "found", round: 2, review: null, problem });
  });
});

test("a push over a remote that moved meanwhile is rejected, not forced, and changes nothing", async () => {
  await withReviewRepositories(async ({ directory, remote, a, b }) => {
    await publish(a, examplePath.pathname, { shot: [await shot(directory)] });
    const session = new ReviewSession(a, branch, "origin");
    const stale = (await session.git.resolve(ref))!;
    await decide(b, "bob", { finding: "long-name", pick: "fix" });
    const moved = await git(remote, "rev-parse", ref);
    const tree = new Map([...(await session.git.tree(stale))].map(([path, entry]) => [path, entry.id]));
    const late = await session.git.commit(tree, [stale], "late");
    expect(await session.git.push("origin", late, ref)).toBe("moved");
    expect(await git(remote, "rev-parse", ref)).toBe(moved);
    expect(await session.git.resolve(ref)).toBe(stale);
  });
});

test("hostile text on the ref reaches the terminal escaped, and unknown paths are not carried forward", async () => {
  await withReviewRepositories(async ({ directory, a }) => {
    const hostile = await example();
    hostile.verdict.text = "fine\u001b[31m\nerror: forged";
    hostile.findings[0].problem = "line one\nline two\u0007";
    await writeFile(join(directory, "hostile.json"), JSON.stringify(hostile));
    await publish(a, join(directory, "hostile.json"), { shot: [await shot(directory)] });
    const session = new ReviewSession(a, branch, "origin");
    const head = (await session.git.resolve(ref))!;
    const tree = new Map([...(await session.git.tree(head))].map(([path, entry]) => [path, entry.id]));
    tree.set("rounds/2/review.json", await session.git.hash(JSON.stringify({ ...hostile, "\u001b[31mEVIL\nfake": 1 })));
    tree.set("notes/extra.txt", await session.git.hash("not Timber's"));
    await session.git.swap(ref, await session.git.commit(tree, [head], "hostile"), head);

    const shown = capture(a);
    await runReviewShow({ round: "1" }, shown.context, services());
    const out = shown.stdout.join("") + shown.stderr.join("");
    expect(out).not.toContain("\u001b");
    expect(out).not.toContain("\u0007");
    expect(out).toContain("Verdict: changes: fine\\u001b[31m\n  error: forged\n");
    expect(out).toContain("    Problem: line one\n      line two\\u0007\n");
    expect(shown.stderr.join("")).toContain("warning: Round 2 cannot be shown: (document): Unrecognized key: \"\\u001b[31mEVIL\\nfake\"");

    await session.git.push("origin", (await session.git.resolve(ref))!, ref);
    // The app record escapes the same text.
    const record = await readAppReview(a, "read", a, {}, { discoverRepository: cwd => discoverRepository(cwd),
      loadConfig: repository => loadRepositoryConfig(repository, {}), listWorktreeInventory: repository => listWorktreeInventory(repository),
      readLogin: async () => ({ login: "alice" }), env: {} });
    expect([record.problem, ...record.warnings].join("\n")).not.toContain("\u001b");
    expect(record.problem).toContain("\\u001b[31mEVIL\\nfake");
    await expect(decide(a, "alice", { finding: "long-name", pick: "fix" })).rejects.toThrow("Round 2 cannot be read");
    // A rewrite carries only the paths Timber reads.
    await publish(a, examplePath.pathname, { shot: [await shot(directory)], round: "2" });
    expect(await git(a, "ls-tree", "--name-only", ref)).toBe("rounds");
  });
});

test("a push the remote refuses for another reason fails with the remote's reason, not a retry loop", async () => {
  await withReviewRepositories(async ({ directory, remote, a }) => {
    await publish(a, examplePath.pathname, { shot: [await shot(directory)] });
    const hook = join(remote, "hooks", "pre-receive");
    await writeFile(hook, "#!/bin/sh\necho 'review refs are frozen' >&2\nexit 1\n", { mode: 0o755 });
    const before = await refs(a);
    await expect(decide(a, "alice", { finding: "long-name", pick: "fix" })).resolves.toMatchObject({ code: 1 });
    await expect(new ReviewSession(a, branch, "origin").sync()).rejects.toThrow('The remote "origin" refused the review push: [remote rejected] (pre-receive hook declined)');
    expect(await git(remote, "ls-tree", "--name-only", ref)).toBe("rounds");
    expect(await refs(a)).not.toBe(before);
  });
});

test("--branch names another branch; a detached HEAD needs it; --round shows one round", async () => {
  await withReviewRepositories(async ({ directory, a }) => {
    await publish(a, examplePath.pathname, { shot: [await shot(directory)] });
    await git(a, "checkout", "-q", "--detach");
    await expect(runReviewShow({}, capture(a).context, services())).rejects.toThrow("This worktree has a detached HEAD; name the branch with --branch <branch>.");
    const shown = capture(a);
    expect(await runReviewShow({ branch, round: "1" }, shown.context, services())).toBe(0);
    expect(shown.stdout.join("")).toContain("Review of feature/login, round 1 of 1");
    await expect(runReviewShow({ branch, round: "3" }, capture(a).context, services())).rejects.toThrow("There is no round 3.");
    const other = capture(a);
    expect(await runReviewShow({ branch: "main" }, other.context, services())).toBe(0);
    expect(other.stdout.join("")).toBe("No review has been published for main.\n");
  });
});

test("a review deleted on the remote stays deleted: sync, decide and show in a clone that fetched it drop its local refs", async () => {
  await withReviewRepositories(async ({ directory, remote, a, b }) => {
    await publish(a, examplePath.pathname, { shot: [await shot(directory)] });
    expect((await decide(b, "bob", { finding: "push-moves-ref", pick: "retry" })).code).toBe(0);
    // An unsynced decision in B: its local ref is ahead of the fetched copy.
    await offline(b, () => decide(b, "bob", { question: "offline-mode", answer: "Keep it." }));
    const local = await git(b, "rev-parse", ref);
    const copy = await git(b, "rev-parse", `refs/timber/review-remotes/origin/${branch}`);
    expect(local).not.toBe(copy);
    await git(remote, "update-ref", "-d", ref);

    const out = capture(b);
    expect(await runReviewSync({}, out.context, services())).toBe(0);
    expect(out.stderr.join("")).toContain(`The review of ${branch} was deleted on origin, so its local refs were deleted too: ${ref} (was ${local}), refs/timber/review-remotes/origin/${branch} (was ${copy}).`);
    expect(out.stdout.join("")).toBe(`No review exists for ${branch} on origin.\n`);
    expect(await git(remote, "for-each-ref", "refs/timber")).toBe("");
    expect(await git(b, "for-each-ref", "refs/timber")).toBe("");

    // A decision in a clone that still holds the deleted review is refused and does not bring it back.
    const decided = decide(a, "alice", { finding: "push-moves-ref", pick: "fix" });
    await expect(decided).rejects.toThrow(`The review of ${branch} was deleted on origin`);
    await expect(decided).rejects.toThrow("No decision was recorded;");
    expect(await git(remote, "for-each-ref", "refs/timber")).toBe("");
    expect(await git(a, "for-each-ref", "refs/timber")).toBe("");

    // A new publish starts a fresh review at round 1.
    expect((await publish(b, examplePath.pathname, { shot: [await shot(directory)] })).code).toBe(0);
    expect(await git(remote, "ls-tree", "-r", "--name-only", ref)).toBe("rounds/1/review.json\nrounds/1/shots/sync-output.png");
  });
});

test("a review show in a clone that fetched a deleted review drops its local refs too", async () => {
  await withReviewRepositories(async ({ directory, remote, a }) => {
    await publish(a, examplePath.pathname, { shot: [await shot(directory)] });
    await git(remote, "update-ref", "-d", ref);
    const state = await new ReviewSession(a, branch, "origin").read();
    expect(state.rounds).toEqual([]);
    expect(state.warnings[0]).toContain("was deleted on origin");
    expect(await git(a, "for-each-ref", "refs/timber")).toBe("");
  });
});

test("a local review that was never pushed, with no fetched copy, is still pushed by sync", async () => {
  await withReviewRepositories(async ({ directory, remote, a }) => {
    await publish(a, examplePath.pathname, { shot: [await shot(directory)] });
    const commit = await git(a, "rev-parse", ref);
    await git(remote, "update-ref", "-d", ref);
    await git(a, "update-ref", "-d", `refs/timber/review-remotes/origin/${branch}`);
    const out = capture(a);
    expect(await runReviewSync({}, out.context, services())).toBe(0);
    expect(await git(remote, "rev-parse", ref)).toBe(commit);
    expect(await git(a, "rev-parse", `refs/timber/review-remotes/origin/${branch}`)).toBe(commit);
  });
});

test("a review deleted and published again before a clone syncs drops that clone's old review instead of merging it in", async () => {
  await withReviewRepositories(async ({ directory, remote, a, b }) => {
    await publish(a, examplePath.pathname, { shot: [await shot(directory)] });
    expect((await decide(b, "bob", { finding: "push-moves-ref", pick: "retry" })).code).toBe(0);
    const old = await git(b, "rev-parse", ref);
    await git(remote, "update-ref", "-d", ref);
    expect((await publish(a, examplePath.pathname, { shot: [await shot(directory)] })).code).toBe(0);
    const fresh = await git(remote, "rev-parse", ref);
    const out = capture(b);
    expect(await runReviewSync({}, out.context, services())).toBe(0);
    expect(out.stderr.join("")).toContain(`The review of ${branch} was deleted on origin and published again, so its local ref was deleted too: ${ref} (was ${old}),`);
    expect(await git(remote, "rev-parse", ref)).toBe(fresh);
    expect(await git(remote, "ls-tree", "-r", "--name-only", ref)).not.toContain("decisions/");
    expect(await git(b, "rev-parse", ref)).toBe(fresh);
  });
});

test("show and decide in a clone that fetched a review deleted and published again drop the old review, then work on the new one", async () => {
  await withReviewRepositories(async ({ directory, remote, a, b }) => {
    await publish(a, examplePath.pathname, { shot: [await shot(directory)] });
    expect((await decide(b, "bob", { finding: "push-moves-ref", pick: "retry" })).code).toBe(0);
    await git(remote, "update-ref", "-d", ref);
    expect((await publish(a, examplePath.pathname, { shot: [await shot(directory)] })).code).toBe(0);
    const fresh = await git(remote, "rev-parse", ref);
    const state = await new ReviewSession(b, branch, "origin").read();
    expect(state.warnings.join(" ")).toContain("was deleted on origin and published again");
    expect(state.decisions).toEqual([]);
    expect(await git(b, "for-each-ref", "--format=%(refname)", "refs/timber/reviews")).toBe("");
    expect((await decide(b, "bob", { finding: "push-moves-ref", pick: "fix" })).code).toBe(0);
    expect(await git(remote, "ls-tree", "--name-only", `${ref}:decisions`)).toBe("bob.json");
    expect(await git(remote, "rev-parse", `${ref}^`)).toBe(fresh);
  });
});
