import type { GithubRuntime } from "./client";
import { githubStatusFailure, PullRequestLookupFailure } from "./pull-requests";
import type { GithubRepository } from "./repository";

/**
 * The job ID in a GitHub Actions job link of `repository`, or null for any other
 * link: another repository, another app's check, a commit status or no URL at all.
 */
export function githubJobOfUrl(input: string, repository: GithubRepository): string | null {
  let url: URL;
  try { url = new URL(input); } catch { return null; }
  if (url.protocol !== "https:" || url.host !== "github.com" || url.username !== "" || url.password !== "") return null;
  const match = /^\/([^/]+)\/([^/]+)\/actions\/runs\/[0-9]+\/job\/([0-9]+)$/u.exec(url.pathname);
  if (!match) return null;
  const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
  return same(match[1]!, repository.owner) && same(match[2]!, repository.name) ? match[3]! : null;
}

// Every message here is fixed: a fetch error or a header can quote the signed download URL.
const unreachable = () => new PullRequestLookupFailure("offline", "Cannot reach GitHub; check connectivity and try again.");
const interrupted = () => new PullRequestLookupFailure("offline", "The job log download was interrupted; check connectivity and try again.");

const discard = (response: Response) => void response.body?.cancel().catch(() => {});

/** One GET that never follows a redirect by itself. */
async function get(url: string, headers: Record<string, string>, runtime: GithubRuntime, signal: AbortSignal): Promise<Response> {
  try { return await runtime.fetch(url, { method: "GET", redirect: "manual", signal, headers }); }
  catch { throw unreachable(); }
}

/** The body's chunks; a read that fails is reported in Timber's words, and `signal` ends the download. */
async function* chunks(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  const stop = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      let part: Awaited<ReturnType<typeof reader.read>>;
      try { part = await reader.read(); } catch { throw interrupted(); }
      // Cancelling ends the read as if the log were complete.
      if (signal.aborted) throw interrupted();
      if (part.done) return;
      yield part.value;
    }
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}

/**
 * The log of one Actions job as it downloads, or null when GitHub holds none: the
 * job has no log yet or any more. GitHub answers with one redirect to a signed
 * download URL, which is followed over https without the token.
 */
export async function openGithubJobLog(repository: GithubRepository, job: string, token: string,
  runtime: GithubRuntime, signal: AbortSignal): Promise<AsyncIterable<Uint8Array> | null> {
  const api = `https://api.github.com/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "timber" };
  const answer = await get(`${api}/actions/jobs/${job}/logs`, headers, runtime, signal);
  discard(answer);
  if (answer.status === 410) return null;
  if (answer.status === 404) {
    // GitHub also says 404 for a repository the login cannot see, which is a failure and not a missing log.
    const found = await get(api, headers, runtime, signal);
    discard(found);
    if (found.ok) return null;
    if (found.status === 404) throw new PullRequestLookupFailure("failed",
      `GitHub repository ${repository.owner}/${repository.name} is missing or inaccessible to the selected account.`);
    throw githubStatusFailure(found.status);
  }
  if (answer.status === 301 || answer.status === 307 || answer.status === 308) {
    throw new PullRequestLookupFailure("failed",
      "GitHub redirected the job log request; check that the remote URL uses the repository's current name.");
  }
  if (answer.status !== 302) throw githubStatusFailure(answer.status);
  let location: URL | null = null;
  try { location = new URL(answer.headers.get("location") ?? ""); } catch { /* reported below */ }
  if (location?.protocol !== "https:") {
    throw new PullRequestLookupFailure("failed", "GitHub did not name a secure download for the job log.");
  }
  const download = await get(location.href, { "User-Agent": "timber" }, runtime, signal);
  if (download.status === 200 && download.body !== null) return chunks(download.body, signal);
  discard(download);
  if (download.status === 404 || download.status === 410 || download.status === 200) return null;
  // No login was sent here, so a refusal is never a reason to sign in again.
  throw new PullRequestLookupFailure("failed", `The job log download failed with status ${download.status}; try again later.`);
}
