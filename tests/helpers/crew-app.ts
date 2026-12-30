import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCrewCommand } from "../../src/app-crew-commands";
import type { CrewTiming } from "../../src/app-crew";
import type { CrewRequest } from "../../src/services";

export const session = "session-1";
const quick: CrewTiming = { pollMs: 5, silenceMs: 10_000, waitMs: 5_000 };

/** The app's side of one session folder. */
export async function fakeApp(commands: string[] = ["ask"], version = 1) {
  const root = await mkdtemp(join(tmpdir(), "timber crew "));
  const folder = join(root, "app");
  await mkdir(folder, { mode: 0o700 });
  await chmod(folder, 0o700);
  const write = async (name: string, value: unknown) => {
    const temporary = join(folder, `.${name}.tmp`);
    await writeFile(temporary, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
    await rename(temporary, join(folder, name));
  };
  const start = () => write("app", { schemaVersion: version, session, commands });
  await start();
  const requests = async () => (await readdir(folder)).filter(name => name.endsWith(".request.json"));
  const request = async (): Promise<{ id: string; text: string; session: string; command: string }> => {
    for (let attempt = 0; attempt < 2000; attempt++) {
      const [name] = await requests();
      if (name !== undefined) return JSON.parse(await readFile(join(folder, name), "utf8"));
      await Bun.sleep(5);
    }
    throw new Error("No request arrived.");
  };
  /** Answer the waiting request with these reply fields. */
  const reply = async (fields: Record<string, unknown>) => {
    const { id } = await request();
    await write(`${id}.reply.json`, { schemaVersion: 1, id, outcome: "answered", ...fields });
  };
  const answer = (text: string, from = "person") => reply({ from, text });
  /** Leave the note on why the waiting request waits. */
  const note = async (reason: string) => {
    const { id } = await request();
    await write(`${id}.note.json`, { schemaVersion: 1, id, reason });
  };
  const question = join(root, "question.md");
  await writeFile(question, "Which port?\n");
  return { root, folder, question, write, start, requests, request, reply, answer, note,
    remove: () => rm(root, { recursive: true, force: true }) };
}

export async function withApp(run: (app: Awaited<ReturnType<typeof fakeApp>>) => Promise<void>, ...options: Parameters<typeof fakeApp>) {
  const app = await fakeApp(...options);
  try {
    await run(app);
  } finally {
    await app.remove();
  }
}

/** Run one crew command against the environment, collecting what it prints. */
export function crew(request: CrewRequest, env: Record<string, string | undefined>, timing: Partial<CrewTiming> = {},
  deliver?: (text: string) => Promise<void>) {
  const output = { stdout: "", stderr: "" };
  const status = runCrewCommand(request, { cwd: "/", io: {
    stdout: text => { output.stdout += text; }, stderr: text => { output.stderr += text; },
  } }, { env, uid: process.getuid?.(), timing: { ...quick, ...timing },
    deliver: deliver ?? (async text => { output.stdout += text; }) });
  return { output, status };
}
