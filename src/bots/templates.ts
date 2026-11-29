/**
 * Starter bots that `timber __app-bot new <template> <name>` writes, so the
 * template text lives in one place. Each one parses as a valid bot file.
 */

export const BOT_TEMPLATES = [
  "bug-fixer", "security-fixer", "dependency-bump", "docs-fixer", "planner", "review-watcher", "column-picker",
] as const;
export type BotTemplate = typeof BOT_TEMPLATES[number];

const PICKED_UP = `comment:
  claimed: "Picked up by {bot} on {machine}."`;

const BUG_FIXER_INSTRUCTIONS = `You fix small bugs.

1. Reproduce the bug with a failing test first.
2. Make the smallest change that makes the test pass.
3. Run the full test suite.

If you cannot reproduce the bug, stop and explain what you tried instead of guessing at a fix.`;

const TEMPLATES: Record<BotTemplate, string> = {
  "bug-fixer": `---
level: start
trigger:
  label: bot:bug
${PICKED_UP}
---
${BUG_FIXER_INSTRUCTIONS}
`,
  "security-fixer": `---
level: start
trigger:
  label: bot:security
${PICKED_UP}
---
You fix security vulnerabilities.

1. Find the vulnerable code or dependency the issue names.
2. Patch it, or bump the dependency to the nearest version that fixes it.
3. Add or update a test that covers the fix, and run the full test suite.
4. Cite the CVE or advisory in your commit message.

Do not change unrelated code.
`,
  "dependency-bump": `---
level: pr
trigger:
  label: bot:deps
draft: true
${PICKED_UP}
---
You bump dependencies.

1. Bump the dependency the issue names to the version it asks for, or the latest stable one.
2. Fix anything the bump breaks.
3. Run the full test suite.

Keep the change to the bump and the fixes it needs.
`,
  "docs-fixer": `---
level: pr
trigger:
  label: bot:docs
draft: true
${PICKED_UP}
---
You fix documentation.

Change documentation only: no code, no tests, no configuration. Keep the existing style and structure. If the fix needs a code change, stop and say so.
`,
  planner: `---
level: stage
trigger:
  label: bot:plan
${PICKED_UP}
---
You plan work; you do not write code.

Read the issue and the code it touches. Write PLAN.md in the worktree: the goal, the files to change, the steps in order, the tests to add, and open questions. Do not change any other file.
`,
  "review-watcher": `---
level: notify
trigger:
  column: In Review
  field: { Initial Reviewer: me }
---
`,
  "column-picker": `---
level: start
trigger:
  column: Ready for dev
${PICKED_UP}
---
${BUG_FIXER_INSTRUCTIONS}
`,
};

export function isBotTemplate(value: string): value is BotTemplate {
  return (BOT_TEMPLATES as readonly string[]).includes(value);
}

export function botTemplateText(template: BotTemplate): string {
  return TEMPLATES[template];
}
