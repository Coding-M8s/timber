import { resolve } from "node:path";
import { z } from "zod";
import { CrewExit, fail, printable, readText, throughApp, type CrewCommand, type CrewDependencies } from "./app-crew";
import { jsonDisplay, safeDiagnostic, safeDisplay } from "./display";
import { resolveIssueInput, type IssueInput } from "./issue-input";
import { normalizeTicketKey } from "./jira/branch";
import type { CommandContext, CrewRequest } from "./services";

/**
 * What each `timber crew` command checks, sends and prints. The contract is in
 * docs/ide-contract.md, "Crew commands".
 */

/** The most a plan, brief, message or question file may hold, in bytes. */
const FILE_LIMIT = 16 * 1024;
/** The most characters a role, agent or model name may have. */
const NAME_LIMIT = 128;
/** The most workers one `land` may name. */
const LAND_LIMIT = 20;

const jsonLine = (value: unknown) => `${jsonDisplay(value)}\n`;
const worker = z.string();
const nullable = z.string().nullable();

// Unknown fields pass through: whoever reads the output ignores the ones it does not know.
const event = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("question"), worker, questionId: z.string(), text: z.string() }),
  z.looseObject({ type: z.enum(["opened", "ready", "stuck", "finished", "failed"]), worker, text: z.string() }),
]);
const status = z.looseObject({
  schemaVersion: z.literal(1),
  workers: z.array(z.looseObject({ worker, state: z.enum(["queued", "running", "waiting", "opened", "ready", "stuck", "merged", "closed", "finished", "failed"]),
    role: nullable, agent: nullable, model: nullable, questionId: nullable })),
  queue: z.array(z.looseObject({ worker })),
  pullRequests: z.array(z.looseObject({ worker, number: z.number().int(), url: z.string(),
    state: z.enum(["open", "draft", "merged", "closed"]) })),
  checks: z.array(z.looseObject({ worker, state: z.enum(["pending", "passed", "failed"]) })),
  limits: z.array(z.looseObject({ agent: z.string(), usedPercent: z.number(), resetsAt: nullable })),
});

/** How a landing ended. The envelope is dropped; everything else is printed, fields a newer app added included. */
const landing = z.looseObject({
  schemaVersion: z.literal(1), id: z.string(), outcome: z.literal("answered"),
  result: z.enum(["ready", "failed", "stopped"]),
  branch: nullable,
  landed: z.array(worker),
  setAside: z.array(z.looseObject({ worker, reason: z.string(), with: z.array(worker).optional(), text: z.string() })),
  text: z.string(),
}).transform(({ schemaVersion, id, outcome, ...result }) => ({ stdout: jsonLine(result) }));

const accepted = z.object({}).transform(() => ({ stdout: "The Timber app accepted it.\n" }));
const MAY_BE_ACCEPTED = "The app may already have accepted it: check timber crew status --json before running it again.";

type Replies = Pick<CrewCommand, "answer" | "notYet" | "noted" | "kept" | "unreadable">;

/** What the person at the app decided, printed as one JSON object. */
const decision = z.object({ decision: z.enum(["approved", "changed", "rejected"]), text: z.string() })
  .transform(reply => ({ stdout: jsonLine(reply) }));

const replies: Record<CrewRequest["command"], Replies> = {
  propose: {
    answer: decision,
    notYet: "No decision yet.", kept: "plan", unreadable: "Running the command again proposes the plan anew.",
  },
  delegate: { answer: accepted, notYet: "Not accepted yet.", noted: true, kept: "task", unreadable: MAY_BE_ACCEPTED },
  wait: {
    answer: z.object({ event }).transform(reply => ({ stdout: jsonLine(reply.event) })),
    notYet: "Nothing yet.", kept: "request",
    unreadable: "An event may have been lost: check timber crew status --json.",
  },
  send: { answer: accepted, notYet: "Not accepted yet.", noted: true, kept: "message", unreadable: MAY_BE_ACCEPTED },
  status: {
    answer: z.object({ status }).transform(reply => ({ stdout: jsonLine(reply.status) })),
    notYet: "No status yet.", kept: "request", unreadable: "Run the command again.",
  },
  add: {
    answer: decision, notYet: "No decision yet.", kept: "request",
    unreadable: "The person may already have decided: ask them to check the Orchestration board before running it again.",
  },
  land: {
    answer: landing, notYet: "The landing has not finished.", kept: "request",
    unreadable: "The landing may have run: check the app before running it again.",
  },
  ask: {
    answer: z.object({ from: z.enum(["person", "orchestrator"]), text: z.string() }).transform(({ from, text }) => {
      const answer = printable(text);
      return { stdout: answer.endsWith("\n") ? answer : `${answer}\n`,
        note: `Answered by the ${from === "person" ? "person in the Timber app" : "orchestrator"}.\n` };
    }),
    notYet: "No answer yet.", kept: "question", unreadable: "Run the command again to ask anew.",
  },
};

/**
 * The name a worker is sent under. An issue keeps one name however it is typed,
 * so `gh-12`, `GH-12` and `github:12` are one worker.
 */
function workerName(input: string): string {
  if (/^worker:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(input)) return input;
  const key = normalizeTicketKey(input);
  // GH-012 is the same GitHub issue as GH-12.
  if (key !== null) return key.replace(/^GH-0+(?=[0-9])/u, "GH-");
  let issue: IssueInput;
  try {
    issue = resolveIssueInput(input, {});
  } catch (error) {
    throw fail((error as Error).message);
  }
  if (issue.kind === "github") return `GH-${issue.number}`;
  if (issue.kind !== "literal") return `${issue.kind}:${issue.key}`;
  throw fail(`${safeDisplay(input)} is not a worker. Use an issue (GH-12, ENG-42, github:12) or worker:<name>.`);
}

/** A role, agent or model name, or null when the option was not given. */
function optionName(option: string, value: string | undefined): string | null {
  if (value === undefined) return null;
  if (value.trim() === "" || value.length > NAME_LIMIT || safeDiagnostic(value) !== value) {
    throw fail(`${option} needs a name of at most ${NAME_LIMIT} characters, without control characters.`);
  }
  return value;
}

/**
 * Sent with `wait` and `status`: this Timber reads the events and states of a
 * worker's pull request. Without it the app keeps to `finished`, which an
 * older Timber can read.
 */
const READS = "pull-states";

/** The record's fields for the options that were given. */
function given(fields: Record<string, string | null>): Record<string, string> {
  return Object.fromEntries(Object.entries(fields).filter((field): field is [string, string] => field[1] !== null));
}

/** The text of the file a command names, refused here so that nothing unusable is sent. */
async function fileText(shown: string, cwd: string): Promise<string> {
  let text: string | null;
  try {
    text = await readText(resolve(cwd, shown), FILE_LIMIT, true);
  } catch (error) {
    if (error instanceof CrewExit) throw error;
    throw fail(`Could not read ${safeDisplay(shown)} (${(error as NodeJS.ErrnoException).code}).`);
  }
  if (text === null) throw fail(`There is no file ${safeDisplay(shown)}.`);
  if (text.trim() === "") throw fail(`${safeDisplay(shown)} is empty.`);
  return text;
}

/** Who a task goes to: a role, or an agent with an optional model, or neither. */
function assignee(request: Extract<CrewRequest, { command: "delegate" }>): Record<"role" | "agent" | "model", string | null> {
  const role = optionName("--role", request.role);
  const agent = optionName("--agent", request.agent);
  const model = optionName("--model", request.model);
  if (role !== null && (agent !== null || model !== null)) {
    throw fail("Use --role, or --agent with an optional --model, not both.");
  }
  if (model !== null && agent === null) throw fail("--model needs --agent.");
  return { role, agent, model };
}

/** The workers to land, sorted and once each, so that the same set of them finds the same request. */
function landWorkers(inputs: string[]): string[] {
  const workers = [...new Set(inputs.map(workerName))].sort();
  if (workers.length === 0 || workers.length > LAND_LIMIT) throw fail(`land takes 1 to ${LAND_LIMIT} workers.`);
  return workers;
}

/** The arguments to hash and the record's own fields, once everything the command names is usable. */
async function sent(request: CrewRequest, cwd: string): Promise<Pick<CrewCommand, "hashed" | "fields">> {
  switch (request.command) {
    case "wait":
    case "status":
      return { hashed: [], fields: { reads: READS } };
    case "ask":
    case "propose": {
      const text = await fileText(request.file, cwd);
      return { hashed: [text], fields: { text } };
    }
    case "delegate": {
      const name = workerName(request.worker);
      const { role, agent, model } = assignee(request);
      const text = await fileText(request.file, cwd);
      return { hashed: [name, role, agent, model, text], fields: { ...given({ worker: name, role, agent, model }), text } };
    }
    case "land": {
      const workers = landWorkers(request.workers);
      return { hashed: workers, fields: { workers } };
    }
    case "add": {
      const name = workerName(request.worker);
      const text = request.file === undefined ? null : await fileText(request.file, cwd);
      return { hashed: [name, text], fields: given({ worker: name, text }) };
    }
    case "send": {
      const name = workerName(request.worker);
      const questionId = request.question ?? null;
      if (questionId !== null && !/^[0-9a-f]{32}$/u.test(questionId)) {
        throw fail("--question needs the questionId that timber crew wait printed.");
      }
      const text = await fileText(request.file, cwd);
      return { hashed: [name, questionId, text], fields: { ...given({ worker: name, questionId }), text } };
    }
  }
}

/** Run one `timber crew` command and answer its exit status. */
export function runCrewCommand(request: CrewRequest, context: CommandContext, dependencies: CrewDependencies): Promise<number> {
  const name = request.command;
  return throughApp(name, async () => ({ name, ...replies[name], ...await sent(request, context.cwd) }), context, dependencies);
}
