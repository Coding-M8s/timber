import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, posix, resolve } from "node:path";
import { coverage, type Os, platformFiles, smokeFiles } from "../tests/platforms";

/** A source or helper file that more test files than this import directly is too shared to run them all locally. */
export const sharedLimit = 25;

/** Repository-relative paths with forward slashes, on every OS. */
export type Files = ReadonlySet<string>;

const slashes = (path: string) => path.replaceAll("\\", "/");
export const isTestFile = (path: string) => /^tests\/[^/]+\.test\.ts$/u.test(path);
const matches = (pattern: string, path: string) => new Bun.Glob(pattern).match(path);

/** Why a test file does not run on this OS, or null when it does. */
export function skipReason(file: string, os: NodeJS.Platform): string | null {
  const rule = platformFiles[file];
  return rule && !rule.os.includes(os as Os) ? rule.reason : null;
}

/** Every test file for this OS. */
export function filesForOs(files: Files, os: NodeJS.Platform): string[] {
  return [...files].filter(file => isTestFile(file) && skipReason(file, os) === null).sort();
}

/**
 * Turn typed names into test files. A name or pattern that finds nothing is an error, so a
 * mistyped or empty name can never widen the run.
 */
export function namedFiles(names: readonly string[], files: Files, os: NodeJS.Platform): string[] {
  const found = new Set<string>();
  for (const name of names) {
    const path = posix.normalize(slashes(name));
    const hits = name.trim() === "" ? [] : [...files].filter(file => isTestFile(file) && (file === path || matches(path, file)));
    if (hits.length === 0) throw new Error(`No test file matches ${JSON.stringify(name)}. Name files such as tests/done.test.ts.`);
    const runnable = hits.filter(file => skipReason(file, os) === null);
    if (runnable.length === 0) throw new Error(`${hits[0]} does not run on ${os}: ${skipReason(hits[0]!, os)}`);
    for (const file of runnable) found.add(file);
  }
  return [...found].sort();
}

/** Relative imports of each TypeScript file, static and dynamic, without type-only imports. */
export function importGraph(root: string, files: Files): Map<string, string[]> {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const graph = new Map<string, string[]>();
  for (const file of files) {
    if (!file.endsWith(".ts") || file.endsWith(".d.ts") || !existsSync(resolve(root, file))) continue;
    const imports = transpiler.scanImports(readFileSync(resolve(root, file), "utf8").replace(/^#!.*/u, ""))
      .filter(item => item.path.startsWith("."))
      .map(item => posix.join(posix.dirname(file), item.path))
      .flatMap(path => [path, `${path}.ts`, `${path}/index.ts`].find(candidate => files.has(candidate)) ?? []);
    graph.set(file, imports);
  }
  return graph;
}

export interface Selection {
  files: string[];
  /** Changed files whose tests are left to CI, except the smoke files, with the number of tests left out. */
  shared: { file: string; tests: number }[];
  /** Changed code that no test names, imports or covers. */
  untested: string[];
}

/**
 * The tests closest to a change: changed tests, tests that import or name a changed file, tests
 * that cover it through the CLI, and for code that no test touches directly, the tests of its
 * nearest importers. Tests that only reach the change through other modules are left to CI.
 */
export function relatedFiles(root: string, changed: readonly string[], files: Files, os: NodeJS.Platform): Selection {
  const graph = importGraph(root, files);
  const importers = new Map<string, string[]>();
  for (const [file, imports] of graph) for (const path of imports) importers.set(path, [...importers.get(path) ?? [], file]);
  const texts = new Map([...files].filter(isTestFile).filter(file => existsSync(resolve(root, file)))
    .map(file => [file, readFileSync(resolve(root, file), "utf8")]));
  const selected = new Set<string>();
  const shared: Selection["shared"] = [];
  const untested: string[] = [];

  const direct = (path: string): string[] => {
    // Source is reached by import; scripts, fixtures and the installer are started by name.
    const named = path.startsWith("src/") ? [] : [...texts].filter(([, text]) => text.includes(basename(path))).map(([file]) => file);
    const covering = Object.entries(coverage)
      .filter(([, sources]) => sources.some(source => matches(source, path)))
      .flatMap(([tests]) => [...files].filter(file => isTestFile(file) && matches(tests, file)));
    return [...new Set([...(importers.get(path) ?? []).filter(isTestFile), ...named, ...covering])];
  };
  const nearest = (path: string): string[] => {
    const seen = new Set([path]);
    for (let level = [path]; level.length > 0;) {
      const tests = [...new Set(level.flatMap(direct))];
      if (tests.length > 0) return tests;
      level = [...new Set(level.flatMap(item => importers.get(item) ?? []))].filter(item => !seen.has(item));
      for (const item of level) seen.add(item);
    }
    return [];
  };

  for (const path of new Set(changed.map(slashes))) {
    if (isTestFile(path)) { if (files.has(path)) selected.add(path); continue; }
    if (path.endsWith(".md") && !path.startsWith("src/")) continue;
    if (["package.json", "bun.lock", "bunfig.toml", ".bun-version", "tsconfig.json"].includes(path)) {
      for (const file of smokeFiles) selected.add(file);
      continue;
    }
    const tests = nearest(path);
    if (tests.length > sharedLimit) {
      shared.push({ file: path, tests: tests.length });
      for (const file of smokeFiles) selected.add(file);
    } else if (tests.length > 0) for (const file of tests) selected.add(file);
    else if (/^(src|scripts|tests|vscode-extension)\//u.test(path) || path === "install.sh") untested.push(path);
  }
  return { files: [...selected].filter(file => skipReason(file, os) === null).sort(), shared, untested };
}

export const repositoryRoot = resolve(dirname(import.meta.path), "..");
