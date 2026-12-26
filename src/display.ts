const terminalControl = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const terminalControls = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;
const extendedControls = /[\u007f-\u009f\u2028\u2029]/gu;

function codePointEscape(character: string): string {
  return `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`;
}

/** JSON rendering is readable for paths while explicitly escaping DEL, C1 and line separators. */
export function jsonDisplay(value: unknown): string {
  return JSON.stringify(value).replace(extendedControls, codePointEscape);
}

export function safeDisplay(value: string): string {
  return terminalControl.test(value) ? jsonDisplay(value) : value;
}

function diagnosticEscape(character: string): string {
  if (character === "\b") return "\\b";
  if (character === "\t") return "\\t";
  if (character === "\n") return "\\n";
  if (character === "\f") return "\\f";
  if (character === "\r") return "\\r";
  return codePointEscape(character);
}

function bashByteEscapes(character: string): string {
  return [...new TextEncoder().encode(character)]
    .map(byte => `\\${byte.toString(8).padStart(3, "0")}`)
    .join("");
}

/** Keep service errors on one safe display line without changing ordinary punctuation. */
export function safeDiagnostic(value: string): string {
  return value.replace(terminalControls, diagnosticEscape);
}

/** A diagnostic whose newlines are intentional layout; the CLI keeps them and escapes other controls. */
export class FormattedError extends Error {}

export function bashAnsiCQuote(value: string): string {
  const contents = [...value].map(character => {
    if (character === "\\") return "\\\\";
    if (character === "'") return "\\'";
    if (character === "\b") return "\\b";
    if (character === "\t") return "\\t";
    if (character === "\n") return "\\n";
    if (character === "\f") return "\\f";
    if (character === "\r") return "\\r";
    if (character === "\v") return "\\v";
    if (character === "!" || terminalControl.test(character)) return bashByteEscapes(character);
    return character;
  }).join("");
  return `$'${contents}'`;
}

/** Quote one retry argument without exposing terminal controls or evaluating shell text. */
export function shellQuoteForDisplay(value: string): string {
  if (process.platform === "win32") return powershellQuote(value);
  return terminalControl.test(value) ? bashAnsiCQuote(value) : "'" + value.replaceAll("'", "'\\''") + "'";
}

export function powershellQuote(value: string): string {
  if (terminalControl.test(value)) {
    return "(" + value.split("").map((character, index) => `${index === 0 ? "[string]" : ""}[char]${character.charCodeAt(0)}`).join(" + ") + ")";
  }
  return "'" + value.replaceAll("'", "''") + "'";
}

const hashLike = /^[0-9a-f]{7,64}$/u;

/**
 * A saved or validated base ref as people read it: `refs/remotes/origin/main` as `origin/main` and
 * `refs/heads/main` as `main`. A local name that could be misread keeps its full ref: one that starts
 * with a configured remote's name and a slash, one that starts with `refs/`, or one that looks like a
 * commit hash. A remote ref whose remote is no longer configured also keeps its full ref, since its
 * short name could be a local branch. Other values, such as commit hashes, are returned unchanged.
 * The result is raw text: shorten first, then escape it for the terminal.
 */
export function baseRefDisplay(ref: string, remotes: readonly { name: string }[]): string {
  const underRemote = (name: string) => remotes.some(remote => name.startsWith(`${remote.name}/`));
  if (ref.startsWith("refs/remotes/")) {
    const name = ref.slice("refs/remotes/".length);
    return underRemote(name) ? name : ref;
  }
  if (!ref.startsWith("refs/heads/")) return ref;
  const name = ref.slice("refs/heads/".length);
  return name.startsWith("refs/") || hashLike.test(name) || underRemote(name) ? ref : name;
}

/** `timber base --set` for one worktree; `ref` is already quoted, or a `<ref>` placeholder. */
export function baseRetry(path: string, ref: string): string {
  return `timber base --set ${ref} -- ${shellQuoteForDisplay(path)}`;
}

/** Ordinary paths keep their POSIX-quoted retry; control characters need a printable Bash command. */
export function retryForDisplay(path: string, ordinaryRetry: string, options = "", command = "open"): string {
  if (process.platform === "win32") return `timber ${command} ${options ? options + " " : ""}-- ${powershellQuote(path)}`;
  return terminalControl.test(path)
    ? `timber ${command} ${options ? options + " " : ""}-- ${bashAnsiCQuote(path)}`
    : ordinaryRetry;
}

/** Workflows are not remembered, so a retry has to name the one its invocation used. */
export function workflowRetryFlag(workflow: string | null | undefined): string {
  return workflow ? ` --workflow ${workflow}` : "";
}

/** Repeat the invocation's workflow in a launcher's retry command. */
export function retryNamingWorkflow<T extends { message: string; retryCommand: string }>(
  failure: T, workflow: string | null | undefined,
): T {
  if (!workflow) return failure;
  const retryCommand = failure.retryCommand.replace(" -- ", () => `${workflowRetryFlag(workflow)} -- `);
  return { ...failure, message: failure.message.replace(failure.retryCommand, () => retryCommand), retryCommand };
}

/** Render a launch failure so its retry command stays pasteable even for control-character paths. */
export function failureWithRetry(message: string, retryCommand: string, path: string, options = ""): string {
  const retry = retryForDisplay(path, retryCommand, options);
  return safeDiagnostic(message.includes(retryCommand)
    ? message.replace(retryCommand, () => retry)
    : `${message} Retry with: ${retry}`);
}
