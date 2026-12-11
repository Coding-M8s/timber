import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { withArena, arenaConfig } from "./helpers/arena";
import { git } from "./helpers/git";
import { runAppArena, type AppArenaServices } from "../src/commands/app-arena";
import { discoverRepository } from "../src/git/repository";
import { discoverArenaModels, type ArenaModelCatalog } from "../src/arena/models";
import type { ArenaTool } from "../src/arena/types";
import type { CommandContext } from "../src/services";
import type { RepositoryConfig } from "../src/types";

const presets: RepositoryConfig = { ...arenaConfig, arena: { agents: {
  "codex-new": { tool: "codex", command: "codex", args: [], model: "gpt-custom" },
  "codex-args": { tool: "codex", command: "codex", args: ["--model", "gpt-from-args"] },
  "codex-dup": { tool: "codex", command: "codex", args: [], model: "gpt-5.3-codex" },
  "codex-default": { tool: "codex", command: "codex", args: [] },
  "claude-one": { tool: "claude", command: "claude", args: [], model: "opus" },
  wrapped: { tool: "wrapper", command: "./agent.sh", args: [] },
} } };

const codexCatalog: ArenaModelCatalog = { models: [
  { value: "gpt-5.3-codex", label: "GPT-5.3 Codex (gpt-5.3-codex)", efforts: ["low", "medium", "high"] },
  { value: "gpt-mini", label: "GPT Mini (gpt-mini)", efforts: [] },
] };

async function snapshot(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files[relative(root, path)] = createHash("sha256").update(await readFile(path)).digest("hex");
    }
  };
  await walk(root);
  return files;
}

function app(cwd: string, overrides: Partial<AppArenaServices> = {}) {
  const calls: { discover: ArenaTool[]; loadConfig: number; checkExecutable: number } = { discover: [], loadConfig: 0, checkExecutable: 0 };
  let stdout = "", stderr = "";
  const context: CommandContext = { cwd, io: { stdout(s) { stdout += s; }, stderr(s) { stderr += s; } } };
  const services: AppArenaServices = {
    discoverRepository,
    loadConfig: async () => { calls.loadConfig++; return presets; },
    checkExecutable: async () => { calls.checkExecutable++; return true; },
    discoverModels: async tool => { calls.discover.push(tool); return tool === "codex" ? codexCatalog : { models: [] }; },
    ...overrides,
  };
  return {
    calls,
    run: async (tool?: string, options: { attempt?: string } = {}) => {
      stdout = ""; stderr = "";
      const code = await runAppArena("models", tool, options, context, services);
      return { code, record: JSON.parse(stdout), stdout, stderr };
    },
  };
}

test("models lists discovered models, then the tool's saved presets, and changes nothing", async () => {
  await withArena(async f => {
    const before = { files: await snapshot(f.directory), refs: await git(f.primary, "show-ref") };
    const subject = app(f.primary);
    const { code, record, stderr } = await subject.run("codex");
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(record).toEqual({ schemaVersion: 1, tool: "codex", warning: null, models: [
      { value: "gpt-5.3-codex", label: "GPT-5.3 Codex (gpt-5.3-codex)", efforts: ["low", "medium", "high"], source: "discovered" },
      { value: "gpt-mini", label: "GPT Mini (gpt-mini)", efforts: [], source: "discovered" },
      { value: "gpt-custom", label: "gpt-custom (saved preset)", source: "preset" },
      { value: "gpt-from-args", label: "gpt-from-args (saved preset)", source: "preset" },
    ] });
    expect(subject.calls).toEqual({ discover: ["codex"], loadConfig: 1, checkExecutable: 0 });
    expect({ files: await snapshot(f.directory), refs: await git(f.primary, "show-ref") }).toEqual(before);
  });
});

test("models offers only a Cursor variant's own effort level", async () => {
  await withArena(async f => {
    const discoverModels = async () => ({ models: [
      { value: "gpt-5-high", label: "GPT 5 High (gpt-5-high)", effort: "high", efforts: ["low", "high"], variants: { low: "gpt-5-low", high: "gpt-5-high" } },
      { value: "auto", label: "Auto (auto)" },
    ] });
    const { code, record } = await app(f.primary, { discoverModels }).run("cursor");
    expect(code).toBe(0);
    expect(record.models).toEqual([
      { value: "gpt-5-high", label: "GPT 5 High (gpt-5-high)", efforts: ["high"], source: "discovered" },
      { value: "auto", label: "Auto (auto)", source: "discovered" },
    ]);
  });
});

test("models passes a discovery warning through and keeps Claude presets for Claude only", async () => {
  await withArena(async f => {
    const discoverModels = async () => ({ models: [{ value: "sonnet", label: "sonnet (native alias)" }], warning: "Claude effort unknown.\u001b[31m" });
    const { code, record } = await app(f.primary, { discoverModels }).run("claude");
    expect(code).toBe(0);
    expect(record.models.map((m: { value: string; source: string }) => [m.value, m.source])).toEqual([["sonnet", "discovered"], ["opus", "preset"]]);
    expect(record.warning).toStartWith("Claude effort unknown.");
    expect(record.warning).not.toContain("\u001b");
  });
});

test("models outside a repository lists discovered models only and reads no config", async () => {
  const outside = await mkdtemp(join(tmpdir(), "timber-app-arena-models-"));
  try {
    const subject = app(outside, { discoverRepository: async () => { throw new Error("not a repository"); } });
    const { code, record } = await subject.run("codex");
    expect(code).toBe(0);
    expect(record.warning).toBeNull();
    expect(record.models.map((m: { source: string }) => m.source)).toEqual(["discovered", "discovered"]);
    expect(subject.calls.loadConfig).toBe(0);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("models still lists discovered models when the repository config cannot be read", async () => {
  await withArena(async f => {
    const { code, record } = await app(f.primary, { loadConfig: async () => { throw new Error("bad toml"); } }).run("codex");
    expect(code).toBe(0);
    expect(record.models).toHaveLength(2);
    expect(record.warning).toBe("Saved arena presets could not be read; check the repository configuration.");
  });
});

test("models for a tool without discovery, or after failed discovery, is empty with exit 0", async () => {
  await withArena(async f => {
    for (const tool of ["gemini", "grok", "opencode", "copilot", "qwen", "amp", "pi"]) {
      // The real discovery reads nothing for these tools.
      const { code, record } = await app(f.primary, { discoverModels: discoverArenaModels }).run(tool);
      expect([tool, code, record]).toEqual([tool, 0, { schemaVersion: 1, tool, models: [], warning: null }]);
    }
    const failed = async () => ({ models: [], warning: "Model discovery unavailable. Use native default, a saved preset, or an exact custom model ID." });
    const { code, record } = await app(f.primary, { discoverModels: failed, loadConfig: async () => arenaConfig }).run("cursor");
    expect(code).toBe(0);
    expect(record).toEqual({ schemaVersion: 1, tool: "cursor", models: [], warning: "Model discovery unavailable. Use native default, a saved preset, or an exact custom model ID." });
  });
});

test("models rejects a missing or unknown tool before any discovery", async () => {
  await withArena(async f => {
    const subject = app(f.primary);
    await expect(subject.run()).rejects.toThrow(/requires a tool/);
    for (const tool of ["manual", "wrapper", "Codex", "cod", "nope"]) await expect(subject.run(tool)).rejects.toThrow(/Unknown arena tool/);
    await expect(subject.run("codex", { attempt: "codex-1" })).rejects.toThrow(/--attempt/);
    expect(subject.calls).toEqual({ discover: [], loadConfig: 0, checkExecutable: 0 });
  });
});

test("models antigravity reports each model's own effort levels", async () => {
  const { parseAntigravityModels } = await import("../src/arena/models");
  await withArena(async f => {
    const listing = "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n";
    const { code, record } = await app(f.primary, { discoverModels: async () => ({ models: parseAntigravityModels(listing) }) }).run("antigravity");
    expect(code).toBe(0);
    expect(record).toEqual({ schemaVersion: 1, tool: "antigravity", warning: null, models: [
      { value: "gemini-4-neon-high", label: "Gemini 4 Neon (High) (gemini-4-neon-high)", efforts: ["high"], source: "discovered" },
      { value: "gemini-pro-orchestrator", label: "Orchestrator (Carbon) (gemini-pro-orchestrator)", efforts: ["none", "low", "medium", "high", "xhigh", "max"], source: "discovered" },
    ] });
  });
});
