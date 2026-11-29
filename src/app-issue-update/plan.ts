import { IssueReadFailure, json, names } from "../app-issue/trackers";
import type { IssueStatus, IssueTrackerRuntime, MissingWording } from "../app-issue/trackers";
import type { LinkedTracker } from "../git/issue-link";
import type { GithubRepository } from "../github/repository";
import type { IssueListSettings, JiraConfig } from "../types";

/** One `--field <name>=<value>`; an empty value clears the field. */
export interface FieldInput { name: string; value: string }

/** A checked update. Labels and fields keep the order given, without repeats. */
export interface UpdateInput {
  /** The GitHub number without `#`, or the Jira or Linear key in upper case. */
  key: string;
  status: string | null;
  /** GitHub only: also close the issue with the status move. */
  close: boolean;
  addLabels: string[];
  removeLabels: string[];
  comment: string | null;
  fields: FieldInput[];
}

export interface UpdateContext {
  runtime: IssueTrackerRuntime;
  /** Aborted when the time limit runs out; every request shares it. */
  signal: AbortSignal;
  jira: JiraConfig | undefined;
  settings: IssueListSettings;
  /** The github.com repository of the selected remote; read lazily so other trackers never need one. */
  githubRepository: () => Promise<GithubRepository>;
  input: UpdateInput;
}

/** What a read before any write found for one field; `ready` fields are written. */
export type FieldCheck = "ready" | "unknown-field" | "unsupported-type" | "unknown-user";

/**
 * What a tracker found before writing anything, and the writes left to run, in
 * the order status, labels, fields, comment. A write runs only when its part was
 * asked for; each resolves once the tracker accepted it.
 */
export interface UpdatePlan {
  status: { outcome: "move" | "already-there" | "already-further" | "no-transition" | "not-asked"; name: string | null };
  /** One entry per `input.fields`, in order. */
  fields: FieldCheck[];
  move: () => Promise<void>;
  /** Records each label as the tracker accepts it, so a later failure keeps those already changed. */
  labels: (done: { added: string[]; removed: string[] }) => Promise<void>;
  setFields: () => Promise<void>;
  comment: () => Promise<void>;
}

export type Updater = (ctx: UpdateContext) => Promise<UpdatePlan>;

/** Status categories in the order work moves through them; a bot never moves an issue to a lower one. */
export const categoryRank: Record<IssueStatus["category"], number> = { open: 0, "in-progress": 1, closed: 2 };

/** The tracker's own spelling of `wanted` among `known`: exact first, then the one differing only in case. */
export function pickName<T>(known: readonly T[], wanted: string, name: (item: T) => string): T | undefined {
  const lower = wanted.toLowerCase();
  return known.find(item => name(item) === wanted) ?? known.find(item => name(item).toLowerCase() === lower);
}

/** Wording for a refused write: 400 or 422 (`rejected`), 403 and 404. */
export interface WriteWording extends MissingWording { rejected: string }

/**
 * Checks a write's answer. A success body is read only when `read` is set, so a
 * 204 with no body is fine; every error body is discarded unread, and the
 * message is Timber's own wording.
 */
export async function written(tracker: LinkedTracker, response: Response, wording: WriteWording, read = false): Promise<unknown> {
  if (response.ok) {
    if (read) return json(tracker, response, undefined, wording);
    void response.body?.cancel().catch(() => {});
    return null;
  }
  if (response.status === 400 || response.status === 422) {
    void response.body?.cancel().catch(() => {});
    throw new IssueReadFailure("failed", wording.rejected);
  }
  return json(tracker, response, undefined, { redirected: `${names[tracker]} redirected the change; nothing more was written.`, ...wording });
}
