import { knownSecrets, safeAppDiagnostic } from "../app-config/input";
import { checkIssueKey, InvalidIssueInput, pickTracker } from "../app-issue/key";
import { IssueReadFailure } from "../app-issue/trackers";
import type { IssueTrackerRuntime } from "../app-issue/trackers";
import { checkName, maxLabelLength, milestoneIdPatterns } from "../app-issues/read";
import { NotConfigured } from "../app-issues/lists";
import { cleanLine, isSafeText } from "../bots/text";
import type { LinkedTracker } from "../git/issue-link";
import type { GithubRepository } from "../github/repository";
import type { RepositoryConfig, RepositoryContext } from "../types";
import { updateGithub } from "./github";
import { updateJira } from "./jira";
import { updateLinear } from "./linear";
import type { FieldCheck, PartPlan, UpdateContext, UpdateInput, UpdatePlan } from "./plan";

export type IssueUpdateReason = "offline" | "sign-in-needed" | "not-configured" | "not-found" | "forbidden" | "failed";
export type StatusOutcome = "moved" | "already-there" | "already-further" | "no-transition" | "not-asked" | "not-attempted";
export type FieldOutcome = "set" | "unknown-field" | "unsupported-type" | "unknown-user" | "not-attempted";
/** A part resolved before any write: set, a problem the read found, or never run. */
export type PartOutcome<Problem extends string> = "set" | Problem | "not-asked" | "not-attempted";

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
  /** `id` is the person ID asked for, `me` resolved once read; null for `none` or when not asked. */
  assignee: { outcome: PartOutcome<"unknown-person">; id: string | null };
  /** `name` is the tracker's spelling when known, else as given; null when not asked. */
  priority: { outcome: PartOutcome<"unknown-priority">; name: string | null };
  /** `name` is the current sprint's name once read; null for `none`, before the read, or when not asked. */
  sprint: { outcome: PartOutcome<"no-sprint">; name: string | null };
  /** `id` as given, null for `none` or when not asked; `name` once read. */
  milestone: { outcome: PartOutcome<"unknown-milestone">; id: string | null; name: string | null };
  reason: IssueUpdateReason | null;
  diagnostic: string | null;
}

export interface IssueUpdateOptions {
  tracker?: string; status?: string; close?: boolean; comment?: string;
  /** Repeated options, in the order given. */
  addLabel?: readonly string[]; removeLabel?: readonly string[]; field?: readonly string[];
  anyDirection?: boolean; assignee?: string; priority?: string; sprint?: string; milestone?: string;
}

/** Local reads are real Git; tracker access is the seam. `timeoutMs` bounds the login read and every request together. */
export interface IssueUpdateServices {
  discoverRepository(cwd: string): Promise<RepositoryContext>;
  loadConfig(repository: RepositoryContext): Promise<RepositoryConfig>;
  githubRepository(repository: RepositoryContext, config: RepositoryConfig): Promise<GithubRepository>;
  trackers: Omit<IssueTrackerRuntime, "secret">;
  timeoutMs: number;
  /** Today, for a GitHub iteration; the clock when absent. */
  now?: () => Date;
}

/** Reads and writes in one update can take ten requests on Jira, so the limit is longer than a list's. */
export const defaultUpdateTimeoutMs = 30_000;
/** Longest comment or field value, in characters (code points), as in a bot file. */
export const maxTextLength = 4_000;
/** Most `--field` options, and most labels added and removed each, in one call. */
export const maxFields = 20;
export const maxLabels = 20;

function checkText(option: string, value: string): void {
  if ([...value].length > maxTextLength || !isSafeText(value)) {
    throw new InvalidIssueInput(`${option} takes at most ${maxTextLength} characters, with no control or invisible characters other than line breaks and tabs.`);
  }
}

/** A person ID as each tracker spells it: a GitHub login, a Jira account ID or a Linear user ID (a UUID). */
const personIdPatterns: Record<LinkedTracker, RegExp> = {
  // Enterprise managed user logins add `_` and a short code, so the shape is loose; GitHub checks the rest.
  github: /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/u,
  jira: /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/u,
  linear: milestoneIdPatterns.linear,
};

/** Repeated values without repeats, keeping the first spelling. */
const unique = (values: readonly string[]) => [...new Set(values)];

function parseInput(key: string, options: IssueUpdateOptions, tracker: LinkedTracker): UpdateInput {
  const checked = checkIssueKey(key, tracker);
  const changes = checkChanges(options, tracker);
  if (changes.status === null && changes.addLabels.length === 0 && changes.removeLabels.length === 0 && changes.comment === null
    && changes.fields.length === 0 && changes.assignee === null && changes.priority === null && changes.sprint === null && changes.milestone === null) {
    throw new InvalidIssueInput("Nothing to change. Pass --status, --add-label, --remove-label, --assignee, --priority, --sprint, --milestone, --field or --comment.");
  }
  return { key: checked, ...changes };
}

/** Checks every change option for `tracker`, before any login is read; the key is checked separately. */
export function checkChanges(options: IssueUpdateOptions, tracker: LinkedTracker): Omit<UpdateInput, "key"> {
  const wrap = (check: () => void) => { try { check(); } catch (error) { throw new InvalidIssueInput((error as Error).message); } };
  if (options.status !== undefined) wrap(() => checkName("--status", options.status!, "a status name"));
  if (options.close === true && options.status === undefined) throw new InvalidIssueInput("--close needs --status.");
  if (options.anyDirection === true && options.status === undefined) throw new InvalidIssueInput("--any-direction needs --status.");
  if (options.assignee !== undefined && options.assignee !== "me" && options.assignee !== "none" && !personIdPatterns[tracker].test(options.assignee)) {
    throw new InvalidIssueInput(`--assignee needs me, none or a person ID from people: ${{ github: "a GitHub login",
      jira: "a Jira account ID", linear: "a Linear user ID" }[tracker]}.`);
  }
  if (options.priority !== undefined) wrap(() => checkName("--priority", options.priority!, "a priority name"));
  if (options.sprint !== undefined && options.sprint !== "current" && options.sprint !== "none") {
    throw new InvalidIssueInput("--sprint takes current or none.");
  }
  if (options.milestone !== undefined && options.milestone !== "none" && !milestoneIdPatterns[tracker].test(options.milestone)) {
    throw new InvalidIssueInput(`--milestone needs none or a milestone ID from milestones: ${{ github: "a GitHub milestone number such as 3",
      jira: "a Jira version ID such as 10042", linear: "a Linear project ID" }[tracker]}.`);
  }
  const addLabels = unique(options.addLabel ?? []);
  const removeLabels = unique(options.removeLabel ?? []);
  if (addLabels.length > maxLabels || removeLabels.length > maxLabels) {
    throw new InvalidIssueInput(`At most ${maxLabels} labels can be added, and ${maxLabels} removed, in one call.`);
  }
  for (const [option, labels] of [["--add-label", addLabels], ["--remove-label", removeLabels]] as const) {
    for (const label of labels) {
      wrap(() => checkName(option, label, "a label name"));
      if (tracker === "jira" && /\s/u.test(label)) throw new InvalidIssueInput("Jira labels cannot hold spaces.");
    }
  }
  if (addLabels.some(label => removeLabels.some(other => other.toLowerCase() === label.toLowerCase()))) {
    throw new InvalidIssueInput("A label cannot be both added and removed.");
  }
  if (options.comment !== undefined) {
    if (options.comment.trim().length === 0) throw new InvalidIssueInput("--comment needs text, not only spaces.");
    checkText("--comment", options.comment);
  }
  const given = options.field ?? [];
  if (given.length > maxFields) throw new InvalidIssueInput(`At most ${maxFields} --field options are allowed.`);
  const fields = given.map(field => {
    const split = field.indexOf("=");
    if (split === -1) throw new InvalidIssueInput("--field takes <name>=<value>; an empty value clears the field.");
    const name = field.slice(0, split);
    wrap(() => checkName("--field", name, "a field name before ="));
    const value = field.slice(split + 1);
    checkText("A --field value", value);
    return { name, value };
  });
  if (new Set(fields.map(field => field.name.toLowerCase())).size < fields.length) throw new InvalidIssueInput("A field can be named only once.");
  // Only a GitHub status leaves an issue open; elsewhere a done status closes it, so --close changes nothing.
  return { status: options.status ?? null, close: options.close === true && tracker === "github", addLabels, removeLabels,
    comment: options.comment ?? null, fields, anyDirection: options.anyDirection === true, assignee: options.assignee ?? null,
    priority: options.priority ?? null, sprint: (options.sprint as UpdateInput["sprint"]) ?? null, milestone: options.milestone ?? null };
}

/** Field names as given, for a record about input that was refused. */
function givenFieldNames(options: IssueUpdateOptions): string[] {
  // A field without `=` may be all value, so none of it is echoed.
  return (options.field ?? []).slice(0, maxFields).map(field => field.includes("=") ? cleanLine(field.split("=")[0]!.slice(0, maxLabelLength)) : "");
}

/** Why a part found by the reads stops every write. */
const partProblems = {
  "unknown-person": "The --assignee person cannot be assigned this issue.",
  "unknown-priority": "The tracker has no priority with the --priority name.",
  "no-sprint": "There is no single current sprint for --sprint current.",
  "unknown-milestone": "The --milestone ID names no milestone this issue can take.",
} as const;

/**
 * Updates one issue for app consumers, in the order status, labels, assignee,
 * priority, sprint, milestone, fields, comment. Everything is read and checked first, so a status no transition
 * reaches, or a field Timber cannot write, changes nothing. A failed write
 * stops the later parts, and the record keeps what already ran. A move the
 * issue does not need (already there, or further along without
 * `--any-direction`) is not a failure.
 * Never prompts, fetches or changes a ref, and writes no file.
 */
export async function updateIssue(cwd: string, key: string, options: IssueUpdateOptions,
  services: IssueUpdateServices): Promise<IssueUpdateRecord> {
  const record: IssueUpdateRecord = { schemaVersion: 1, key: cleanLine(key.slice(0, 80)), tracker: null, outcome: "failed",
    status: { outcome: options.status === undefined ? "not-asked" : "not-attempted", name: options.status === undefined ? null : cleanLine(options.status.slice(0, maxLabelLength)) },
    labels: { added: [], removed: [] }, comment: options.comment === undefined ? "not-asked" : "not-attempted",
    fields: givenFieldNames(options).map(name => ({ name, outcome: "not-attempted" })),
    assignee: { outcome: options.assignee === undefined ? "not-asked" : "not-attempted", id: null },
    priority: { outcome: options.priority === undefined ? "not-asked" : "not-attempted", name: null },
    sprint: { outcome: options.sprint === undefined ? "not-asked" : "not-attempted", name: null },
    milestone: { outcome: options.milestone === undefined ? "not-asked" : "not-attempted", id: null, name: null },
    reason: null, diagnostic: null };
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
  let tracker: LinkedTracker | null;
  try { tracker = pickTracker(options.tracker, config); } catch (error) { return fail("failed", error); }
  if (tracker === null) {
    return fail("not-configured", new Error("No tracker named and no default tracker configured. Pass --tracker, or set default_tracker."));
  }
  record.tracker = tracker;
  let input: UpdateInput;
  try { input = parseInput(key, options, tracker); } catch (error) { return fail("failed", error); }
  Object.assign(record, { key: input.key, status: { ...record.status, name: input.status },
    fields: input.fields.map(field => ({ name: field.name, outcome: "not-attempted" })) });
  // Values are echoed only once checked, so refused text never reaches the record.
  if (input.assignee !== null && input.assignee !== "none") record.assignee.id = input.assignee;
  if (input.priority !== null) record.priority.name = input.priority;
  if (input.milestone !== null && input.milestone !== "none") record.milestone.id = input.milestone;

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
    now: services.now ?? (() => new Date()),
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
    const parts = [
      ["--assignee", record.assignee, plan.assignee], ["--priority", record.priority, plan.priority],
      ["--sprint", record.sprint, plan.sprint], ["--milestone", record.milestone, plan.milestone],
    ] as const;
    for (const [, part, found] of parts) {
      if (found.outcome === "not-asked") continue;
      if (found.outcome !== "ready") (part as { outcome: string }).outcome = found.outcome;
    }
    if (plan.assignee.name !== null) record.assignee.id = plan.assignee.name;
    if (plan.priority.name !== null) record.priority.name = plan.priority.name;
    if (plan.sprint.name !== null) record.sprint.name = plan.sprint.name;
    if (plan.milestone.name !== null) record.milestone.name = plan.milestone.name;
    if (plan.status.outcome === "no-transition") {
      record.status.outcome = "no-transition";
      return fail("failed", new Error(tracker === "jira"
        ? "No Jira workflow transition from the issue's status reaches the --status name, or the project has no such status; nothing was changed."
        : tracker === "github" ? "The Status field of the GitHub project at [github].project has no option with the --status name; nothing was changed."
          : "The issue's Linear team has no workflow state with the --status name; nothing was changed."));
    }
    const refused: string[] = parts.flatMap(([, , found]) => found.outcome in partProblems ? [partProblems[found.outcome as keyof typeof partProblems]] : []);
    if (plan.fields.some(bad)) refused.push("A --field cannot be written, as each field's outcome says.");
    if (refused.length === 1 && plan.fields.some(bad)) return fail("failed", new Error("A --field cannot be written, as each field's outcome says; nothing was changed."));
    if (refused.length > 0) return fail("failed", new Error(`${refused.join(" ")} Nothing was changed.`));
    try {
      writing = true;
      if (plan.status.outcome === "move") {
        await step(plan.move);
        record.status.outcome = "moved";
      } else if (plan.status.outcome !== "not-asked") record.status.outcome = plan.status.outcome;
      if (input.addLabels.length > 0 || input.removeLabels.length > 0) {
        await step(() => plan.labels(record.labels));
      }
      const run = async <Problem extends string>(found: PartPlan<Problem>, part: { outcome: string }) => {
        if (found.outcome === "not-asked") return;
        await step(found.write);
        part.outcome = "set";
      };
      await run(plan.assignee, record.assignee);
      await run(plan.priority, record.priority);
      await run(plan.sprint, record.sprint);
      await run(plan.milestone, record.milestone);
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
