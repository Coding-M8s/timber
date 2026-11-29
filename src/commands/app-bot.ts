import { readAppBotList, writeAppBotNew, type AppBotServices } from "../app-bot/read";
import { discoverRepository } from "../git/repository";
import type { CommandContext } from "../services";

export type { AppBotServices } from "../app-bot/read";

export const defaultAppBotServices = (): AppBotServices => ({ discoverRepository: cwd => discoverRepository(cwd) });

/**
 * Experimental bot transport for app consumers. Prints one JSON record to
 * stdout; exits 1 only when the record reports a failure.
 */
export async function runAppBot(
  action: string, operands: string[], context: CommandContext, services: AppBotServices = defaultAppBotServices(),
): Promise<number> {
  if (action === "list") {
    if (operands.length > 0) throw new Error("__app-bot list takes no arguments.");
    const record = await readAppBotList(context.cwd, services);
    context.io.stdout(JSON.stringify(record) + "\n");
    return record.outcome === "failed" ? 1 : 0;
  }
  if (action === "new") {
    if (operands.length !== 2) throw new Error("Use __app-bot new <template> <name>.");
    const record = await writeAppBotNew(context.cwd, operands[0]!, operands[1]!, services);
    context.io.stdout(JSON.stringify(record) + "\n");
    return record.outcome === "failed" ? 1 : 0;
  }
  throw new Error("Unknown __app-bot action. Use list or new.");
}
