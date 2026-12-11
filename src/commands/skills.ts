import { version } from "../../package.json";
import { safeDisplay } from "../display";
import type { CommandContext } from "../services";
import { folderExists, removeStub, stubState, unsafeReason, writeStub, type StubState } from "../skills/stub";
import { findTopic, skillTopics, topicMarkdown } from "../skills/topics";
import { homeDirectory, isSkillAgent, skillAgents, skillTargets, type SkillAgent, type SkillScope, type SkillTarget } from "../skills/targets";

export interface SkillsDependencies {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** Current user id; absent on platforms without POSIX ownership. */
  uid: number | undefined;
  /** The current worktree's root, for --local. Throws outside a repository. */
  worktreeRoot(cwd: string): Promise<string>;
}

interface ScopeOptions { global?: boolean; local?: boolean }

export function defaultSkillsDependencies(): SkillsDependencies {
  return {
    env: process.env,
    platform: process.platform,
    uid: process.getuid?.(),
    worktreeRoot: async cwd => (await (await import("../git/repository")).discoverRepository(cwd)).currentWorktreeRoot,
  };
}

function topicNames(): string {
  return skillTopics.map(topic => topic.name).join(", ");
}

export function runSkillsGet(name: string, options: { json?: boolean }, context: CommandContext,
  env: NodeJS.ProcessEnv = process.env): number {
  const topic = findTopic(name);
  if (topic === undefined) {
    context.io.stderr(`error: Unknown topic ${safeDisplay(name)}. Topics: ${topicNames()}. Run timber skills list.\n`);
    return 1;
  }
  const markdown = topicMarkdown(topic, env);
  context.io.stdout(options.json === true
    ? JSON.stringify({ schemaVersion: 1, timberVersion: version, topic: topic.name, description: topic.description, markdown }) + "\n"
    : markdown.endsWith("\n") ? markdown : markdown + "\n");
  return 0;
}

export function runSkillsList(options: { json?: boolean }, context: CommandContext): number {
  context.io.stdout(options.json === true
    ? JSON.stringify({ schemaVersion: 1, topics: skillTopics.map(({ name, description }) => ({ name, description })) }) + "\n"
    : skillTopics.map(topic => `${topic.name}  ${topic.description}\n`).join(""));
  return 0;
}

function scopeOf(options: ScopeOptions): SkillScope {
  if (options.global === true && options.local === true) throw new Error("Use only one of --global or --local.");
  return options.local === true ? "local" : "global";
}

async function resolveTargets(options: ScopeOptions, context: CommandContext, dependencies: SkillsDependencies) {
  const scope = scopeOf(options);
  let root: string;
  if (scope === "global") root = homeDirectory(dependencies);
  else {
    try { root = await dependencies.worktreeRoot(context.cwd); }
    catch { throw new Error("--local needs a Git repository: run it inside the worktree that should get the skill."); }
  }
  return { scope, root, targets: skillTargets(scope, root, dependencies) };
}

async function detected(target: SkillTarget): Promise<boolean> {
  return target.marker === null || await folderExists(target.marker);
}

function parseAgents(values: readonly string[]): Set<SkillAgent> {
  const unknown = values.filter(value => !isSkillAgent(value));
  if (unknown.length > 0) {
    throw new Error(`Unknown agent ${safeDisplay(unknown[0]!)}. Agents: ${skillAgents.join(", ")}.`);
  }
  return new Set(values as SkillAgent[]);
}

/** A symlink, non-plain entry or another user's file: never written or removed, even with --force. */
async function refuseUnsafe(target: SkillTarget, context: CommandContext, uid: number | undefined): Promise<boolean> {
  const reason = await unsafeReason(target, uid);
  if (reason !== null) context.io.stderr(`Refusing to change the Timber skill: ${safeDisplay(reason)}. Nothing was changed there.\n`);
  return reason !== null;
}

const leftAlone = (path: string, verb: string) =>
  `Left alone: ${safeDisplay(path)} was edited or is not Timber's stub. Rerun with --force to ${verb} it.\n`;

/** --agent names the agents to install for; without it, every agent found on this machine. */
async function chooseTargets(targets: readonly SkillTarget[], agents: ReadonlySet<SkillAgent>): Promise<SkillTarget[]> {
  const chosen: SkillTarget[] = [];
  for (const target of targets) {
    const named = target.agents.some(agent => agents.has(agent));
    if (target.id === "shared" || (agents.size > 0 ? named : await detected(target))) chosen.push(target);
  }
  return chosen;
}

async function installTarget(target: SkillTarget, force: boolean, context: CommandContext, uid: number | undefined): Promise<"wrote" | "kept" | "refused"> {
  if (await refuseUnsafe(target, context, uid)) return "refused";
  const state = await stubState(target, uid);
  if (state === "current") { context.io.stdout(`Up to date: ${safeDisplay(target.file)}\n`); return "kept"; }
  if (state === "modified" && !force) { context.io.stderr(leftAlone(target.file, "replace")); return "kept"; }
  await writeStub(target, uid);
  context.io.stdout(`Wrote ${safeDisplay(target.file)}\n`);
  return "wrote";
}

export async function runSkillsInstall(options: ScopeOptions & { agent?: string[]; force?: boolean }, context: CommandContext,
  dependencies: SkillsDependencies = defaultSkillsDependencies()): Promise<number> {
  const agents = parseAgents(options.agent ?? []);
  const { scope, targets } = await resolveTargets(options, context, dependencies);
  const results: string[] = [];
  for (const target of await chooseTargets(targets, agents)) {
    results.push(await installTarget(target, options.force === true, context, dependencies.uid));
  }
  if (scope === "local" && results.includes("wrote")) {
    context.io.stdout("Commit these files so every worktree and teammate gets the skill; until then they are untracked and timber done keeps the worktree.\n");
  }
  return results.includes("refused") ? 1 : 0;
}

export async function runSkillsRemove(options: ScopeOptions & { force?: boolean }, context: CommandContext,
  dependencies: SkillsDependencies = defaultSkillsDependencies()): Promise<number> {
  const { targets } = await resolveTargets(options, context, dependencies);
  let refused = false;
  let removed = 0;
  for (const target of targets) {
    if (await refuseUnsafe(target, context, dependencies.uid)) { refused = true; continue; }
    const state = await stubState(target, dependencies.uid);
    if (state === "missing") continue;
    if (state === "modified" && options.force !== true) { context.io.stderr(leftAlone(target.file, "remove")); refused = true; continue; }
    await removeStub(target, dependencies.uid);
    removed++;
    context.io.stdout(`Removed ${safeDisplay(target.file)}\n`);
  }
  if (removed === 0 && !refused) context.io.stdout("No Timber skill is installed here.\n");
  return refused ? 1 : 0;
}

interface SkillStatusTarget {
  id: SkillTarget["id"];
  agents: readonly SkillAgent[];
  path: string;
  detected: boolean;
  state: StubState;
  installed: boolean;
  current: boolean;
}

export async function runSkillsStatus(options: ScopeOptions & { json?: boolean }, context: CommandContext,
  dependencies: SkillsDependencies = defaultSkillsDependencies()): Promise<number> {
  const { scope, root, targets } = await resolveTargets(options, context, dependencies);
  const rows: SkillStatusTarget[] = [];
  for (const target of targets) {
    const state = await stubState(target, dependencies.uid);
    rows.push({ id: target.id, agents: target.agents, path: target.file, detected: await detected(target), state,
      installed: state !== "missing", current: state === "current" });
  }
  if (options.json === true) {
    context.io.stdout(JSON.stringify({ schemaVersion: 1, timberVersion: version, scope, root, targets: rows }) + "\n");
  } else {
    for (const row of rows) {
      context.io.stdout(`${row.id}  ${row.state}${row.detected ? "" : " (agent not found)"}  ${safeDisplay(row.path)}\n`);
    }
  }
  return 0;
}
