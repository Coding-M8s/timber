import type { EditorConfig } from "../types";

/**
 * Check what the VS Code integration needs before any worktree exists, so a missing prerequisite
 * leaves the repository unchanged. Orca is checked only at readiness, after creation.
 */
export async function preflightEditorTerminals(editor: EditorConfig, cwd: string): Promise<void> {
  if (editor.integration !== "vscode") return;
  const { checkVscode } = await import("./vscode");
  try { await checkVscode(editor, cwd); }
  catch (error) {
    throw new Error(`${error instanceof Error ? error.message : "VS Code is not ready."} No worktree was created.`);
  }
}
