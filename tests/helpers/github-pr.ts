import type { BitbucketRuntime } from "../../src/bitbucket/client";
import type { GithubRuntime } from "../../src/github/client";
import type { RemoteReader } from "../../src/github/repository";
import { reviewAuthorship } from "../../src/review/authorship";
import type { ReviewAuthorshipReader } from "../../src/review/authorship";

/** One GraphQL pull request node as GitHub returns it, opened by alice from acme's own branch unless overridden. */
export function pr(number: number, branch: string, extra: Record<string, unknown> = {}, owner = "acme") {
  return {
    number, url: `https://github.com/acme/widgets/pull/${number}`, title: `Change ${number}`, state: "OPEN", isDraft: false,
    baseRefName: "trunk", body: `Body ${number}`, reviewDecision: null, headRefName: branch, headRefOid: "0".repeat(40), mergeable: "MERGEABLE",
    author: { login: "alice" }, viewerDidAuthor: false,
    headRepositoryOwner: { login: owner }, commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
    reviewRequests: { pageInfo: { hasNextPage: false }, nodes: [] }, reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] }, ...extra,
  };
}

/** A GraphQL endpoint answering pull requests by head branch name from `byBranch`; `seen` collects each request's variables. */
function graphqlFetch(byBranch: Record<string, unknown[]>, seen: Record<string, string>[] = []): GithubRuntime["fetch"] {
  return async (_url, init) => {
    const body = JSON.parse(String(init.body)) as { variables: Record<string, string> };
    seen.push(body.variables);
    const repository: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body.variables)) {
      if (/^h\d+$/u.test(key)) repository[key] = { nodes: byBranch[value] ?? [] };
    }
    return Response.json({ data: { repository } });
  };
}

/** Every remote reads as github.com/acme/widgets, while Git still talks to the local bare repository. */
const githubRemote: RemoteReader = async () => ["https://github.com/acme/widgets.git"];

/**
 * Authorship read from a faked GitHub; `runtime` overrides the token or fetch to fail.
 * With `realRemotes`, remote URLs are read from Git, so a local bare remote is not GitHub.
 */
export function fakeAuthorship(byBranch: Record<string, unknown[]>, runtime: Partial<GithubRuntime> = {},
  realRemotes = false): ReviewAuthorshipReader {
  return reviewAuthorship({ github: { token: async () => "ghp_test", fetch: graphqlFetch(byBranch), timeoutMs: 5_000, ...runtime },
    bitbucket: unusedBitbucket }, realRemotes ? undefined : githubRemote);
}

const unusedBitbucket: BitbucketRuntime = { timeoutMs: 5_000, login: async () => { throw new Error("must not read Bitbucket"); },
  fetch: async () => { throw new Error("must not read Bitbucket"); } };

/** The account ID Bitbucket reports for the signed-in user in `fakeBitbucketAuthorship`. */
const bitbucketViewer = "557058:0a1b2c3d-viewer";

/** One Bitbucket pull request as its list returns it, opened by the signed-in account from acme/widgets unless overridden. */
export function bitbucketPr(id: number, branch: string, hash: string, extra: Record<string, unknown> = {}) {
  return { id, title: `Change ${id}`, state: "MERGED", draft: false, description: "",
    source: { branch: { name: branch }, repository: { full_name: "acme/widgets" }, commit: { hash } },
    destination: { branch: { name: "trunk" } }, author: { account_id: bitbucketViewer }, participants: [], ...extra };
}

/**
 * Authorship read from a faked Bitbucket at bitbucket.org/acme/widgets: every list request
 * answers `pullRequests`, and /user answers `user` (a status code fails it, "hang" never answers).
 * `paths` collects request paths.
 */
export function fakeBitbucketAuthorship(pullRequests: unknown[], user: number | "hang" | Record<string, unknown> = { account_id: bitbucketViewer },
  paths: string[] = [], timeoutMs = 5_000): ReviewAuthorshipReader {
  const fetch: BitbucketRuntime["fetch"] = async url => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path === "/2.0/user" && user === "hang") return new Promise<Response>(() => {});
    if (path === "/2.0/user") return typeof user === "number" ? Response.json({ type: "error" }, { status: user }) : Response.json(user);
    return Response.json({ values: pullRequests });
  };
  return reviewAuthorship({ github: { token: async () => { throw new Error("must not read GitHub"); }, fetch: async () => { throw new Error("must not read GitHub"); }, timeoutMs: 5_000 },
    bitbucket: { timeoutMs, login: async () => ({ email: "dev@example.com", token: "SYNTHETIC_TOKEN" }), fetch } },
  async () => ["git@bitbucket.org:acme/widgets.git"]);
}
