/** The most a log excerpt holds, in UTF-8 bytes, newlines between its lines included. */
export const excerptBytes = 16 * 1024;
/** A line longer than this, before cleaning, is not kept; only its start is, to see whether it is an error. */
const longestRawLine = 1024 * 1024;
const keptOfLongLine = 4096;

// OSC, then CSI, in their 7-bit and 8-bit forms, then any other escape. Each stops at the next escape, so matching stays linear.
const escapeSequences = /(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?|(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]?|\u001b[ -/]*[0-~]?/gu;
const controls = /[\p{Cc}\u2028\u2029]/gu;
/** An Actions error command at the start of a line, after the timestamp GitHub puts there. */
const errorLine = /^(?:\S+Z )?##\[error\]/u;

export interface LogExcerpt {
  /** Whole lines joined with newlines; empty when the line it has to end with is longer than the limit. */
  log: string;
  /** True when earlier lines were left out. */
  truncated: boolean;
}

/**
 * The end of a log, up to its last `##[error]` line or else its last line, without
 * escape sequences or control characters and with `hidden` blanked out. Reads the
 * whole stream while holding only the lines that can still be returned. Null for
 * a log with no lines.
 */
export async function excerptLog(chunks: AsyncIterable<Uint8Array>, hidden: string): Promise<LogExcerpt | null> {
  const lines: { text: string; bytes: number }[] = [];
  let total = 0, dropped = false, seen = false;
  let atError: { lines: typeof lines; dropped: boolean } | null = null;
  let pending = "", tooLong = false;

  const endLine = () => {
    seen = true;
    // Clean first, so an escape sequence cannot split the token or the error marker.
    let text = pending.replace(escapeSequences, "").replaceAll("\t", " ").replace(controls, "");
    if (hidden !== "") text = text.replaceAll(hidden, "[hidden]");
    const bytes = Buffer.byteLength(text);
    if (tooLong || bytes > excerptBytes) {
      // Lines are never cut, so nothing before this one can be joined to what follows.
      lines.length = 0;
      total = 0;
      dropped = true;
    } else {
      lines.push({ text, bytes });
      total += bytes + 1;
      while (total - 1 > excerptBytes) {
        total -= lines.shift()!.bytes + 1;
        dropped = true;
      }
    }
    if (errorLine.test(text)) atError = { lines: [...lines], dropped };
    pending = "";
    tooLong = false;
  };

  const append = (part: string) => {
    if (tooLong) return;
    pending += part;
    if (pending.length > longestRawLine) {
      pending = pending.slice(0, keptOfLongLine);
      tooLong = true;
    }
  };

  const decoder = new TextDecoder();
  for await (const chunk of chunks) {
    const text = decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      append(text.slice(start, end));
      endLine();
      start = end + 1;
    }
    append(text.slice(start));
  }
  append(decoder.decode());
  if (pending !== "") endLine();
  if (!seen) return null;
  // The assignment happens inside endLine, which the compiler does not follow.
  const last = atError as { lines: typeof lines; dropped: boolean } | null ?? { lines, dropped };
  return { log: last.lines.map(line => line.text).join("\n"), truncated: last.dropped };
}
