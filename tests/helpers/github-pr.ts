import type { GithubRuntime } from "../../src/github/client";
import type { RemoteReader } from "../../src/github/repository";
import { githubAuthorship } from "../../src/review/authorship";
import type { ReviewAuthorshipReader } from "../../src/review/authorship";

/** One GraphQL pull request node as GitHub returns it, opened by alice from acme's own branch unless overridden. */
export function pr(number: number, branch: string, extra: Record<string, unknown> = {}, owner = "acme") {
  return {
    number, url: `https://github.com/acme/widgets/pull/${number}`, title: `Change ${number}`, state: "OPEN", isDraft: false,
    baseRefName: "trunk", body: `Body ${number}`, reviewDecision: null, headRefName: branch, headRefOid: "0".repeat(40),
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
  return githubAuthorship({ token: async () => "ghp_test", fetch: graphqlFetch(byBranch), timeoutMs: 5_000, ...runtime },
    realRemotes ? undefined : githubRemote);
}
