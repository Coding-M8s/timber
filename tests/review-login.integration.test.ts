import { expect, test } from "bun:test";
import { git, withRepository } from "./helpers/git";
import { discoverRepository } from "../src/git/repository";
import { defaultReviewLogin } from "../src/review/login";

const githubToken = "ghp_SECRET_TOKEN_review";
const bitbucketEnv = { BITBUCKET_EMAIL: "dev@example.invalid", BITBUCKET_API_TOKEN: "ATATT_SECRET_review" };

/** A repository whose origin points at `url`, and the login read through a stub host. */
async function login(url: string, env: NodeJS.ProcessEnv, answer: (url: URL) => Response) {
  let result: Promise<unknown> = Promise.resolve();
  const seen: URL[] = [];
  await withRepository(async primary => {
    await git(primary, "remote", "add", "origin", url);
    const repository = await discoverRepository(primary);
    const send = (async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      seen.push(parsed);
      return answer(parsed);
    }) as typeof fetch;
    result = defaultReviewLogin(env, send)(repository, "origin").then(value => ({ value }), (error: Error) => ({ error: error.message }));
    await result;
  });
  return { outcome: await result, seen };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("a github.com remote names decisions by the GitHub login", async () => {
  const { outcome, seen } = await login("git@github.com:acme/app.git", { GH_TOKEN: githubToken }, () => json({ login: "OctoCat" }));
  expect(outcome).toEqual({ value: { login: "OctoCat" } });
  expect(seen.map(url => url.href)).toEqual(["https://api.github.com/user"]);
});

test("a bitbucket.org remote names decisions by the Bitbucket account ID, with the display name", async () => {
  const { outcome, seen } = await login("https://bitbucket.org/acme/app.git", bitbucketEnv,
    () => json({ account_id: "557058:0a1b2c3d", display_name: "Dev Example", nickname: "dev" }));
  expect(outcome).toEqual({ value: { login: "557058:0a1b2c3d", name: "Dev Example" } });
  expect(seen.map(url => url.pathname)).toEqual(["/2.0/user"]);
});

test("a Bitbucket token without read:user:bitbucket, or a refused login, says what to fix", async () => {
  expect((await login("https://bitbucket.org/acme/app.git", bitbucketEnv, () => json({}, 403))).outcome)
    .toEqual({ error: "The Bitbucket API token cannot read your account; give it the read:user:bitbucket scope." });
  expect((await login("https://bitbucket.org/acme/app.git", bitbucketEnv, () => json({}, 401))).outcome)
    .toEqual({ error: "Bitbucket did not accept the login; check the Atlassian account email and the API token." });
});

test("a remote on neither host is refused without contacting anything", async () => {
  const { outcome, seen } = await login("https://git.example.invalid/acme/app.git", { GH_TOKEN: githubToken }, () => json({}));
  expect(outcome).toEqual({ error: 'Decisions are named by your GitHub or Bitbucket login, and the remote "origin" is on neither github.com nor bitbucket.org.' });
  expect(seen).toEqual([]);
});
