import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { parseConfigSource } from "../src/config";
import {
  arenaTaskPrompt, buildArenaAgentCommand, configuredArenaEffort, configuredArenaModel, resolveArenaGroups, validateParticipant,
} from "../src/arena/participants";
import { arenaAgentLaunch } from "../src/arena/launch";
import { recoverArenaParticipant } from "../src/arena/recovery";
import { normalizeArenaGroups } from "../src/arena/selection";
import { parseAntigravityModels, type ModelDiscovery } from "../src/arena/models";
import { nativeArenaToolSpecs } from "../src/arena/tools";
import { readAppArenaTools } from "../src/app-arena/read";
import { arenaConfig } from "./helpers/arena";
import type { ArenaAttemptGroup, ArenaManifestV2, ArenaParticipantConfig, PlannedParticipant } from "../src/arena/types";

const task = "/private/task ' $x.txt";
const prompt = arenaTaskPrompt(task);
const handoff = `--prompt-interactive=${prompt}`;

// Shaped like `agy models` stdout from agy 1.5.29.
const listing = [
  "gemini-4-neon-high\tGemini 4 Neon (High)",
  "gemini-4-neon-low\tGemini 4 Neon (Low)",
  "gemini-pro-orchestrator\tOrchestrator (Carbon)",
  "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
  "",
].join("\n");
const catalog: ModelDiscovery = async () => ({ models: parseAntigravityModels(listing) });

function participant(group: ArenaAttemptGroup, config = arenaConfig): PlannedParticipant {
  return resolveArenaGroups(config, [group, { kind: "harness", harness: "manual", model: null, count: 1 }])[0]!;
}
function argv(group: ArenaAttemptGroup, config = arenaConfig): string[] {
  const command = buildArenaAgentCommand(participant(group, config), task)!;
  return [command.command, ...command.args];
}
const preset = (args: string[], extra: Partial<ArenaParticipantConfig> = {}): ArenaParticipantConfig =>
  ({ tool: "antigravity", command: "agy", args, ...extra });
const toml = (fields: string) => `[arena.agents.g]\ntool="antigravity"\n${fields}`;

test("antigravity is a native tool that starts agy with effort, listed for the app", () => {
  expect(readAppArenaTools().tools.find(t => t.tool === "antigravity"))
    .toEqual({ tool: "antigravity", label: "Antigravity CLI", executable: "agy", effort: true, interactive: true });
});

test("the built-in passes the task through --prompt-interactive and the model through --model", () => {
  expect(argv({ kind: "harness", harness: "antigravity", model: null, count: 1 })).toEqual(["agy", handoff]);
  expect(argv({ kind: "harness", harness: "antigravity", model: "exact model;$(x)", count: 1 }))
    .toEqual(["agy", "--model", "exact model;$(x)", handoff]);
});

test("effort is passed as agy's --effort after the model", async () => {
  const groups = await normalizeArenaGroups(
    [{ kind: "harness", harness: "antigravity", model: "gemini-pro-orchestrator", effort: "xhigh", count: 2 }], arenaConfig, catalog);
  const run = resolveArenaGroups(arenaConfig, groups!)[0]!;
  expect([run.model, run.effort]).toEqual(["gemini-pro-orchestrator", "xhigh"]);
  const command = buildArenaAgentCommand(run, task)!;
  expect([command.command, ...command.args]).toEqual(["agy", "--model", "gemini-pro-orchestrator", "--effort", "xhigh", handoff]);
});

test("effort needs a listed model, and a model that names a level accepts only that level", async () => {
  const one = (group: Partial<Extract<ArenaAttemptGroup, { kind: "harness" }>>, defaultEffort?: string) =>
    normalizeArenaGroups([{ kind: "harness", harness: "antigravity", model: null, count: 2, ...group }], arenaConfig, catalog, undefined, defaultEffort);
  await expect(one({ effort: "high" })).rejects.toThrow(/Effort is not supported/);
  await expect(one({ model: "unlisted", effort: "high" })).rejects.toThrow(/Effort is not supported/);
  await expect(one({ model: "gemini-4-neon-high", effort: "low" })).rejects.toThrow(/Effort is not supported/);
  expect((await one({ model: "gemini-4-neon-high", effort: "high" }))?.[0]?.effort).toBe("high");
  // An arena-wide default applies to Antigravity, so a model-less group needs --effort default.
  await expect(one({}, "high")).rejects.toThrow(/Effort is not supported/);
  expect((await one({ effort: "default" }, "high"))?.[0]?.effort).toBeNull();
  // agy does not take Timber's minimal or ultra.
  await expect(one({ model: "gemini-pro-orchestrator", effort: "ultra" })).rejects.toThrow(/Effort is not supported/);
});

test("agy models output becomes choices with the levels each model accepts", () => {
  const levels = ["none", "low", "medium", "high", "xhigh", "max"];
  expect(parseAntigravityModels(`${listing}gemini-4-neon-high\tDuplicate\nnot a line\n-bad\tBad\n`)).toEqual([
    { value: "gemini-4-neon-high", label: "Gemini 4 Neon (High) (gemini-4-neon-high)", efforts: ["high"] },
    { value: "gemini-4-neon-low", label: "Gemini 4 Neon (Low) (gemini-4-neon-low)", efforts: ["low"] },
    { value: "gemini-pro-orchestrator", label: "Orchestrator (Carbon) (gemini-pro-orchestrator)", efforts: levels },
    { value: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium) (claude-opus-5-5-medium)", efforts: ["medium"] },
  ]);
  // A level suffix the label does not confirm leaves the levels unknown, so no effort is accepted.
  expect(parseAntigravityModels("tier-max\tTier Max\nb-high\tB (Extra High)\n").map(m => m.efforts)).toEqual([undefined, undefined]);
});

const allowed: [string[], string | null, string | null][] = [
  [["--model", "gemini-4-neon-high", "--mode", "accept-edits", "--sandbox"], "gemini-4-neon-high", null],
  [["--model=claude-opus-5-5-high", "--effort=high", "--mode=plan"], "claude-opus-5-5-high", "high"],
  [["--effort", "none"], null, "none"],
  [["--mode", "auto"], null, null],
];
for (const [args, model, effort] of allowed) test(`a preset accepts ${JSON.stringify(args)}`, () => {
  expect(() => validateParticipant(preset(args))).not.toThrow();
  expect(configuredArenaModel(preset(args))).toBe(model);
  expect(configuredArenaEffort(preset(args))).toBe(effort);
  const config = { ...arenaConfig, arena: { agents: { worker: preset(args) } } };
  expect(argv({ kind: "preset", preset: "worker", count: 1 }, config)).toEqual(["agy", ...args, handoff]);
});

// The flags that would turn agy into a model backend for another loop (Antigravity terms, item 6).
const backend: string[][] = [
  ["--input-format", "stream-json"], ["--input-format=text"],
  ["--output-format", "stream-json"], ["--output-format=stream-json"], ["--output-format=json"],
  ["--json-schema", "schema.json"], ["--json-schema={}"],
  ["--remote-agent"], ["--remote-control"],
  ["--settings", "{}"], ["--settings=/elsewhere/settings.json"],
];
const refused: string[][] = [
  ...backend,
  // Go's flag package also reads single-dash long flags; the allow-list matches exact spellings only.
  ["-settings={}"], ["-output-format=stream-json"], ["-model", "m"], ["-effort=high"],
  ["--dangerously-skip-permissions"], ["--sandbox=true"],
  ["-p", "other"], ["--print"], ["--prompt", "other"], ["-i", "other"], ["--prompt-interactive=other"],
  ["-c"], ["--continue"], ["-r", "id"], ["--resume", "id"], ["--conversation", "id"],
  ["--add-dir", "/elsewhere"], ["--project", "p"], ["--new-project"], ["--log-file", "/tmp/log"], ["--print-timeout", "1s"],
  ["--disable-slash-commands"], ["--agent", "a"], ["login"], ["models"], ["extra prompt"],
  // agy only warns about an unknown --mode after it starts, so Timber checks the value.
  ["--mode", "yolo"], ["--mode=bypass"], ["--mode", "plan", "--mode=auto-edits"],
  ["--mode", "--dangerously-skip-permissions"], ["--model", "a", "extra"],
];
for (const args of refused) test(`a preset refuses ${JSON.stringify(args)}`, () => {
  expect(() => validateParticipant(preset(args))).toThrow();
  expect(() => parseConfigSource(toml(`command="agy"\nargs=${JSON.stringify(args)}`), "/config")).toThrow(/args/);
});

test("only agy found on PATH is started, never another name or path", () => {
  for (const command of ["/usr/local/bin/agy", "/opt/patched/agy", "antigravity", "gemini"]) {
    expect(() => validateParticipant(preset([], { command }))).toThrow(/runs only as agy/);
    expect(() => parseConfigSource(toml(`command=${JSON.stringify(command)}`), "/config")).toThrow(/command/);
  }
  expect(() => parseConfigSource(toml('command="agy"\nmodel="gemini-4-neon-high"\neffort="high"'), "/config")).not.toThrow();
});

test("effort is checked against agy's own levels, in either field, and given once", () => {
  for (const level of ["minimal", "ultra"]) {
    expect(() => validateParticipant(preset([], { effort: level }))).toThrow(/effort levels are none, low, medium, high, xhigh, max/);
    expect(() => validateParticipant(preset(["--effort", level]))).toThrow(/effort levels/);
    expect(() => parseConfigSource(toml(`command="agy"\neffort="${level}"`), "/config")).toThrow(/effort/);
  }
  expect(() => validateParticipant(preset(["--effort", "high"], { effort: "high" }))).toThrow(/once/);
  expect(() => validateParticipant(preset(["--model", "a"], { model: "b" }))).toThrow(/once/);
});

test("built arguments and environment never carry a credential, token or account selection", () => {
  const runs = [
    participant({ kind: "harness", harness: "antigravity", model: null, count: 1 }),
    participant({ kind: "harness", harness: "antigravity", model: "gemini-pro-orchestrator", effort: "max", count: 1 }),
    participant({ kind: "preset", preset: "worker", count: 1 },
      { ...arenaConfig, arena: { agents: { worker: preset(["--model", "m", "--effort", "low", "--mode", "plan", "--sandbox"]) } } }),
  ];
  for (const run of runs) {
    const launch = arenaAgentLaunch(run, {
      arena: "demo", attempt: run.label, taskPath: task, repositoryRoot: "/repo", worktreePath: "/trees/a", branch: "arena/demo/a",
    })!;
    expect(launch.command.command).toBe("agy");
    // Every flag is one Timber allows.
    const flags = launch.command.args.filter(arg => arg.startsWith("-")).map(arg => arg.split("=")[0]);
    expect(flags.every(flag => ["--model", "--effort", "--mode", "--sandbox", "--prompt-interactive"].includes(flag!))).toBe(true);
    // No argument, flag or value, names a credential, token, account, profile or home folder.
    for (const arg of launch.command.args)
      expect(/token|credential|oauth|api[-_ ]?key|account|login|profile|keyring|home|\.gemini/iu.test(arg)).toBe(false);
    // The environment is Timber's own task context only: no HOME, profile or token variable.
    expect(Object.keys(launch.environment).sort()).toEqual([
      "TIMBER_ARENA", "TIMBER_ATTEMPT", "TIMBER_BRANCH", "TIMBER_REPO", "TIMBER_TASK_FILE", "TIMBER_TASK_ID", "TIMBER_WORKFLOW", "TIMBER_WORKTREE",
    ]);
  }
});

test("recovery replays a recorded Antigravity attempt with its model and effort", async () => {
  const groups = await normalizeArenaGroups(
    [{ kind: "harness", harness: "antigravity", model: "gemini-4-neon-high", effort: "high", count: 2 }], arenaConfig, catalog);
  const planned = resolveArenaGroups(arenaConfig, groups!);
  const manifest: ArenaManifestV2 = {
    version: 2, id: randomUUID(), name: "demo", primaryWorktreeRoot: "/repo", commonGitDir: "/repo/.git",
    base: { ref: "refs/heads/trunk", commit: "a".repeat(40), source: "explicit" },
    source: { kind: "local", selector: "refs/heads/trunk", provenance: "explicit", ticketBranchMissing: false },
    task: { file: "task.txt", sha256: "b".repeat(64) },
    attempts: planned.map(p => ({
      id: p.id, label: p.label, preset: p.preset, tool: p.tool, harness: p.tool, model: p.model ?? null, effort: p.effort ?? null,
      configSource: p.configSource!, configFingerprint: p.configFingerprint,
      branch: `arena/demo/${p.label}`, path: `/trees/${p.label}`, worktreeGitDir: `/repo/.git/worktrees/${p.label}`, stage: "ready",
    })),
  };
  const recovered = recoverArenaParticipant(manifest, manifest.attempts[0]!.id, arenaConfig);
  expect(recovered.command).toEqual({ command: "agy", args: ["--model", "gemini-4-neon-high", "--effort", "high"] });
});

test("tool queries reach Antigravity by its name or its program", async () => {
  const resolve = (harness: string) => normalizeArenaGroups([{ kind: "harness", harness, model: null, count: 2 }], arenaConfig, catalog);
  expect((await resolve("antigravity"))?.[0]).toMatchObject({ harness: "antigravity" });
  expect((await resolve("anti"))?.[0]).toMatchObject({ harness: "antigravity" });
  expect((await resolve("agy"))?.[0]).toMatchObject({ harness: "antigravity" });
  expect(nativeArenaToolSpecs.antigravity.efforts).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
});

test("the ordinary agent handoff to Antigravity keeps the same rules", async () => {
  const { collectParticipants } = await import("../src/arena/prompt");
  const run = async (command: string) => {
    const config = { ...arenaConfig, agent: { command, args: ["--mode", "plan"], enabled: true } };
    const selections = ["configured", "antigravity", "custom"], texts = ["2"];
    const prompt = {
      select: async () => selections.shift()!, text: async () => texts.shift() ?? null,
      confirm: async () => false, close() {},
    };
    return collectParticipants(config, prompt, catalog);
  };
  const runs = await run("agy");
  expect(runs?.map(r => [r.tool, r.command?.command, r.command?.args])).toEqual([
    ["antigravity", "agy", ["--mode", "plan"]], ["antigravity", "agy", ["--mode", "plan"]],
  ]);
  await expect(run("/opt/agy")).rejects.toThrow(/runs only as agy/);
});

test("the wizard offers the levels the chosen Antigravity model accepts", async () => {
  const { collectParticipants } = await import("../src/arena/prompt");
  const selections = ["antigravity", "model:gemini-4-neon-high", "high", "custom"], texts = ["2"];
  let offered: string[] = [];
  const prompt = {
    select: async (message: string, choices: readonly { value: string }[]) => {
      if (/effort/i.test(message)) offered = choices.map(c => c.value);
      return selections.shift()!;
    },
    text: async () => texts.shift() ?? null, confirm: async () => false, close() {},
  };
  const runs = await collectParticipants(arenaConfig, prompt, catalog);
  expect(offered).toContain("high");
  expect(offered).not.toContain("low");
  expect(runs?.map(r => [r.tool, r.model, r.effort, r.command?.args])).toEqual([
    ["antigravity", "gemini-4-neon-high", "high", ["--model", "gemini-4-neon-high", "--effort", "high"]],
    ["antigravity", "gemini-4-neon-high", "high", ["--model", "gemini-4-neon-high", "--effort", "high"]],
  ]);
});
