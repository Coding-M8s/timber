/**
 * Text rules for repository text that the Timber app shows and then sends to
 * a terminal. `isSafeText`, `isSafeLine`, and `cleanSessionName` match the
 * app's chop text rules (timber-app src/shared/safe-text.ts and
 * cleanSessionName in src/shared/terminal.ts), so a bot file Timber accepts is
 * one the app can show and paste as it is. `cleanLine` is stricter than the
 * app's: it also replaces tabs, since it only cleans names for records.
 */

/**
 * Line breaks and tabs only: every other control character (C0, DEL, C1),
 * every invisible format character (`\p{Cf}`) except the zero-width joiner
 * that emoji are made with, and the line and paragraph separators.
 */
const FORBIDDEN_IN_TEXT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]|(?!\u200d)\p{Cf}/u;
/** The same, and no line breaks or tabs either, for one line. */
const FORBIDDEN_IN_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|(?!\u200d)\p{Cf}/u;
const FORBIDDEN_IN_LINE_ALL = new RegExp(FORBIDDEN_IN_LINE.source, "gu");

/** The longest session name the app shows, in code points. */
export const SESSION_NAME_LIMIT = 40;

/** Whether text holds only line breaks, tabs, and visible characters, with no lone surrogate. */
export function isSafeText(text: string): boolean {
  return !FORBIDDEN_IN_TEXT.test(text) && text.isWellFormed();
}

/** Whether one line holds only visible characters: no line break, no tab, no lone surrogate. */
export function isSafeLine(text: string): boolean {
  return !FORBIDDEN_IN_LINE.test(text) && text.isWellFormed();
}

/** One line of someone else's text made safe to show: every character `isSafeLine` refuses, tabs included, becomes U+FFFD. */
export function cleanLine(text: string): string {
  return text.toWellFormed().replace(FORBIDDEN_IN_LINE_ALL, "\ufffd");
}

/**
 * A name made fit for an app session chip, as the app does: invisible format
 * characters dropped, control characters and runs of white space made one
 * space, ends trimmed, cut to `SESSION_NAME_LIMIT` code points. Null when
 * nothing is left.
 */
export function cleanSessionName(name: string): string | null {
  const clean = Array.from(name.replace(/\p{Cf}+/gu, "").replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, " ").trim())
    .slice(0, SESSION_NAME_LIMIT).join("").trim();
  return clean === "" ? null : clean;
}
