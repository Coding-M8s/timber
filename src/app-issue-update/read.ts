import { knownSecrets, safeAppDiagnostic } from "../app-config/input";
import { IssueReadFailure } from "../app-issue/trackers";
import type { IssueTrackerRuntime } from "../app-issue/trackers";
import { checkName, maxLabelLength } from "../app-issues/read";
import { NotConfigured } from "../app-issues/lists";
import { cleanLine, isSafeText } from "../bots/text";
import type { LinkedTracker } from "../git/issue-link";
import type { GithubRepository } from "../github/repository";
import { isJiraTicketKey } from "../jira/branch";
import type { RepositoryConfig, RepositoryContext } from "../types";
import { updateGithub } from "./github";
import { updateJira } from "./jira";
import { updateLinear } from "./linear";
import type { FieldCheck, UpdateContext, UpdateInput, UpdatePlan } from "./plan";

export type IssueUpdateReason = "offline" | "sign-in-needed" | "not-configured" | "not-found" | "forbidden" | "failed";
export type StatusOutcome = "moved" | "already-there" | "already-further" | "no-transition" | "not-asked" | "not-attempted";
export type FieldOutcome = "set" | "unknown-field" | "unsupported-type" | "unknown-user" | "not-attempted";

export interface IssueUpdateRecord {
  schemaVersion: 1;
  /** The key as checked (a GitHub number without `#`, a Jira or Linear key in upper case), or the given text cleaned and cut short. */
  key: string;
  /** Null when no tracker was named and none is configured, or the tracker named is unknown. */
  tracker: LinkedTracker | null;
  outcome: "updated" | "failed";
  /** `name` is the tracker's spelling of the asked status when known, else the name as given; null when not asked. */
  status: { outcome: StatusOutcome; name: string | null };
  /** Labels whose write the tracker accepted. */
  labels: { added: string[]; removed: string[] };
  comment: "added" | "not-asked" | "not-attempted";
  /** One entry per `--field`, in the order given. */
  fields: { name: string; outcome: FieldOutcome }[];
  reason: IssueUpdateReason | null;
  diagnostic: string | null;
}

export interface IssueUpdateOptions {
  tracker?: string; status?: string; close?: boolean; comment?: string;
  /** Repeated options, in the order given. */
  addLabel?: readonly string[]; removeLabel?: readonly string[]; field?: readonly string[];
}

/** Local reads are real Git; tracker access is the seam. `timeoutMs` bounds the login read and every request together. */
export interface IssueUpdateServices {
  discoverRepository(cwd: string): Promise<RepositoryContext>;
  loadConfig(repository: RepositoryContext): Promise<RepositoryConfig>;
  githubRepository(repository: RepositoryContext, config: RepositoryConfig): Promise<GithubRepository>;
  trackers: Omit<IssueTrackerRuntime, "secret">;
  timeoutMs: number;
}

/** Reads and writes in one update can take ten requests on Jira, so the limit is longer than a list's. */
export const defaultUpdateTimeoutMs = 30_000;
/** Longest comment or field value, in characters (code points), as in a bot file. */
export const maxTextLength = 4_000;
/** Most `--field` options, and most labels added and removed each, in one call. */
export const maxFields = 20;
export const maxLabels = 20;

const trackers: readonly LinkedTracker[] = ["github", "jira", "linear"];

class InvalidInput extends Error {}

function checkText(option: string, value: string): void {
  if ([...value].length > maxTextLength || !isSafeText(value)) {
    throw new InvalidInput(`${option} takes at most ${maxTextLength} characters, with no control or invisible characters other than line breaks and tabs.`);
  }
}

/** Repeated values without repeats, keeping the first spelling. */
const unique = (values: readonly string[]) => [...new Set(values)];

function parseInput(key: string, options: IssueUpdateOptions, tracker: LinkedTracker): UpdateInput {
  let checked: string;
  if (tracker === "github") {
    if (!/^#?[1-9][0-9]{0,9}$/u.test(key)) throw new InvalidInput("A GitHub issue is its number, such as 12 or #12.");
    checked = key.replace(/^#/u, "");
  } else {
    checked = key.toUpperCase();
    if (!isJiraTicketKey(checked)) throw new InvalidInput(`A ${tracker === "jira" ? "Jira" : "Linear"} issue is its key, such as ENG-12.`);
  }
  const wrap = (check: () => void) => { try { check(); } catch (error) { throw new InvalidInput((error as Error).message); } };
  if (options.status !== undefined) wrap(() => checkName("--status", options.status!, "a status name"));
  if (options.close === true && options.status === undefined) throw new InvalidInput("--close needs --status.");
  const addLabels = unique(options.addLabel ?? []);
  const removeLabels = unique(options.removeLabel ?? []);
  if (addLabels.length > maxLabels || removeLabels.length > maxLabels) {
    throw new InvalidInput(`At most ${maxLabels} labels can be added, and ${maxLabels} removed, in one call.`);
  }
  for (const [option, labels] of [["--add-label", addLabels], ["--remove-label", removeLabels]] as const) {
    for (const label of labels) {
      wrap(() => checkName(option, label, "a label name"));
      if (tracker === "jira" && /\s/u.test(label)) throw new InvalidInput("Jira labels cannot hold spaces.");
    }
  }
  if (addLabels.some(label => removeLabels.some(other => other.toLowerCase() === label.toLowerCase()))) {
    throw new InvalidInput("A label cannot be both added and removed.");
  }
  if (options.comment !== undefined) {
    if (options.comment.trim().length === 0) throw new InvalidInput("--comment needs text, not only spaces.");
    checkText("--comment", options.comment);
  }
  const given = options.field ?? [];
  if (given.length > maxFields) throw new InvalidInput(`At most ${maxFields} --field options are allowed.`);
  const fields = given.map(field => {
    const split = field.indexOf("=");
    if (split === -1) throw new InvalidInput("--field takes <name>=<value>; an empty value clears the field.");
    const name = field.slice(0, split);
    wrap(() => checkName("--field", name, "a field name before ="));
    const value = field.slice(split + 1);
    checkText("A --field value", value);
    return { name, value };
  });
  if (new Set(fields.map(field => field.name.toLowerCase())).size < fields.length) throw new InvalidInput("A field can be named only once.");
  if (options.status === undefined && addLabels.length === 0 && removeLabels.length === 0 && options.comment === undefined && fields.length === 0) {
    throw new InvalidInput("Nothing to change. Pass --status, --add-label, --remove-label, --field or --comment.");
  }
  // Only a GitHub status leaves an issue open; elsewhere a done status closes it, so --close changes nothing.
  return { key: checked, status: options.status ?? null, close: options.close === true && tracker === "github", addLabels, removeLabels,
    comment: options.comment ?? null, fields };
}

/** Field names as given, for a record about input that was refused. */
function givenFieldNames(options: IssueUpdateOptions): string[] {
  // A field without `=` may be all value, so none of it is echoed.
  return (options.field ?? []).slice(0, maxFields).map(field => field.includes("=") ? cleanLine(field.split("=")[0]!.slice(0, maxLabelLength)) : "");
}

/**
 * Updates one issue for app consumers, in the order status, labels, fields,
 * comment. Everything is read and checked first, so a status no transition
 * reaches, or a field Timber cannot write, changes nothing. A failed write
 * stops the later parts, and the record keeps what already ran. A move the
 * issue does not need (already there, or further along) is not a failure.
 * Never prompts, fetches or changes a ref, and writes no file.
 */
export async function updateIssue(cwd: string, key: string, options: IssueUpdateOptions,
  services: IssueUpdateServices): Promise<IssueUpdateRecord> {
  const record: IssueUpdateRecord = { schemaVersion: 1, key: cleanLine(key.slice(0, 80)), tracker: null, outcome: "failed",
    status: { outcome: options.status === undefined ? "not-asked" : "not-attempted", name: options.status === undefined ? null : cleanLine(options.status.slice(0, maxLabelLength)) },
    labels: { added: [], removed: [] }, comment: options.comment === undefined ? "not-asked" : "not-attempted",
    fields: givenFieldNames(options).map(name => ({ name, outcome: "not-attempted" })), reason: null, diagnostic: null };
  const secrets = knownSecrets(services.trackers.env);
  const fail = (reason: IssueUpdateReason, error: unknown, fallback = "") => Object.assign(record, { outcome: "failed", reason,
    diagnostic: safeAppDiagnostic(error, [...secrets].sort((a, b) => b.length - a.length), fallback) });

  let repository: RepositoryContext;
  let config: RepositoryConfig;
  try {
    repository = await services.discoverRepository(cwd);
    config = await services.loadConfig(repository);
  } catch (error) {
    return fail("failed", error, "Cannot read this repository's settings.");
  }
  if (options.tracker !== undefined && !trackers.includes(options.tracker as LinkedTracker)) {
    return fail("failed", new Error("Unknown tracker. Use github, jira or linear."));
  }
  const fallback = config.defaultTracker === undefined || config.defaultTracker === "none" ? null : config.defaultTracker;
  const tracker = (options.tracker as LinkedTracker | undefined) ?? fallback;
  if (tracker === null) {
    return fail("not-configured", new Error("No tracker named and no default tracker configured. Pass --tracker, or set default_tracker."));
  }
  record.tracker = tracker;
  let input: UpdateInput;
  try { input = parseInput(key, options, tracker); } catch (error) { return fail("failed", error); }
  Object.assign(record, { key: input.key, status: { ...record.status, name: input.status },
    fields: input.fields.map(field => ({ name: field.name, outcome: "not-attempted" })) });

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing = false;
  const late = () => new IssueReadFailure("offline", writing
    ? "The issue tracker did not answer in time; the last change may or may not have been made, and nothing after it was tried."
    : "The issue tracker did not answer in time; nothing was changed. Check connectivity and try again.");
  // The race keeps the time limit even if a request ignores its abort signal.
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(late()); }, services.timeoutMs);
  });
  let selected: Promise<GithubRepository> | undefined;
  const context: UpdateContext = {
    runtime: { ...services.trackers, secret: value => { if (value) secrets.push(value); } },
    signal: controller.signal,
    jira: config.jira,
    settings: config.issueLists ?? { jira: {}, github: {}, linear: {} },
    githubRepository: async () => {
      try { return await (selected ??= services.githubRepository(repository, config)); }
      catch { throw new IssueReadFailure("failed", "The selected remote is not a github.com repository. Check the remote setting or the origin fetch URL."); }
    },
    input,
  };
  const step = <T>(run: () => Promise<T>) => Promise.race([run(), deadline]);
  const failure = (error: unknown) => {
    if (error instanceof NotConfigured) return fail("not-configured", error);
    if (error instanceof IssueReadFailure) return fail(error.reason, error);
    if (controller.signal.aborted) return fail("offline", late());
    return fail("failed", new Error(writing ? "The issue update failed; nothing after the failed change was tried." : "The issue update failed; nothing was changed."));
  };
  try {
    let plan: UpdatePlan;
    try {
      plan = await step(() => ({ github: updateGithub, jira: updateJira, linear: updateLinear })[tracker](context));
    } catch (error) { return failure(error); }
    if (plan.status.name !== null) record.status.name = plan.status.name;
    const bad = (check: FieldCheck) => check !== "ready";
    // Problems found by the reads are reported together, and nothing is written.
    record.fields = input.fields.map((field, index) => ({ name: field.name, outcome: bad(plan.fields[index]!) ? plan.fields[index] as FieldOutcome : "not-attempted" }));
    if (plan.status.outcome === "no-transition") {
      record.status.outcome = "no-transition";
      return fail("failed", new Error(tracker === "jira"
        ? "No Jira workflow transition from the issue's status reaches the --status name, or the project has no such status; nothing was changed."
        : tracker === "github" ? "The Status field of the GitHub project at [github].project has no option with the --status name; nothing was changed."
          : "The issue's Linear team has no workflow state with the --status name; nothing was changed."));
    }
    if (plan.fields.some(bad)) {
      return fail("failed", new Error("A --field cannot be written, as each field's outcome says; nothing was changed."));
    }
    try {
      writing = true;
      if (plan.status.outcome === "move") {
        await step(plan.move);
        record.status.outcome = "moved";
      } else if (plan.status.outcome !== "not-asked") record.status.outcome = plan.status.outcome;
      if (input.addLabels.length > 0 || input.removeLabels.length > 0) {
        await step(() => plan.labels(record.labels));
      }
      if (input.fields.length > 0) {
        await step(plan.setFields);
        record.fields = input.fields.map(field => ({ name: field.name, outcome: "set" }));
      }
      if (input.comment !== null) {
        await step(plan.comment);
        record.comment = "added";
      }
    } catch (error) { return failure(error); }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return Object.assign(record, { outcome: "updated" });
}
