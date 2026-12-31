import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "./git";
import { fakeAuthorship } from "./github-pr";
import { listBranches } from "../../src/git/branches";
import type { ReviewAuthorshipReader } from "../../src/review/authorship";
import type { ReviewCommandServices } from "../../src/commands/review";
import { loadRepositoryConfig } from "../../src/config";
import { discoverRepository } from "../../src/git/repository";
import type { ReviewLogin } from "../../src/review/login";
import type { CommandContext } from "../../src/services";

export const branch = "feature/login";
export const examplePath = new URL("../../docs/review/example-review.json", import.meta.url);
export const exampleFile = fileURLToPath(examplePath);
export const example = async () => JSON.parse(await readFile(examplePath, "utf8"));

interface ReviewFixture { directory: string; remote: string; a: string; b: string }

const commitArgs = ["-c", "user.name=Timber Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m"];

/** A bare remote and two clones on feature/login, as two teammates' machines. */
export async function withReviewRepositories(run: (fixture: ReviewFixture) => Promise<void>): Promise<void> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "timber review ")));
  try {
    const remote = join(directory, "remote.git");
    const a = join(directory, "machine a"), b = join(directory, "machine b");
    await git(directory, "init", "-q", "--bare", "-b", "main", remote);
    await git(directory, "init", "-q", "-b", "main", a);
    await git(a, "config", "maintenance.auto", "false");
    await git(a, ...commitArgs, "initial");
    await git(a, "remote", "add", "origin", remote);
    await git(a, "checkout", "-q", "-b", branch);
    await git(a, "push", "-q", "origin", "main", branch);
    await git(directory, "clone", "-q", "-b", branch, remote, b);
    await git(b, "config", "maintenance.auto", "false");
    await run({ directory, remote, a, b });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

interface Captured { context: CommandContext; stdout: string[]; stderr: string[] }

export function capture(cwd: string): Captured {
  const stdout: string[] = [], stderr: string[] = [];
  return { stdout, stderr, context: { cwd, io: { stdout: text => { stdout.push(text); }, stderr: text => { stderr.push(text); } } } };
}

export function services(login: ReviewLogin = { login: "alice" }, readAuthorship: ReviewAuthorshipReader = fakeAuthorship({})): ReviewCommandServices {
  return { discoverRepository: cwd => discoverRepository(cwd), loadConfig: repository => loadRepositoryConfig(repository, {}),
    readLogin: async () => login, readAuthorship, listBranches: repository => listBranches(repository) };
}

/** Make the remote unreachable from one clone while `run` runs. */
export async function offline<T>(clone: string, run: () => Promise<T>): Promise<T> {
  const url = await git(clone, "remote", "get-url", "origin");
  await git(clone, "remote", "set-url", "origin", join(clone, "..", "missing.git"));
  try { return await run(); } finally { await git(clone, "remote", "set-url", "origin", url); }
}

export async function refs(cwd: string): Promise<string> {
  return git(cwd, "for-each-ref", "--format=%(refname) %(objectname)");
}
