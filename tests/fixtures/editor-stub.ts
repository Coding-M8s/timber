import { rename, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";

const [mode, capturePath, heartbeatPath, ...args] = process.argv.slice(2);
if (!mode || !capturePath || !heartbeatPath) throw new Error("invalid test fixture input");

// Publish only complete JSON to readers polling for the capture file.
const pendingCapture = `${capturePath}.${process.pid}.tmp`;
await writeFile(pendingCapture, JSON.stringify({ args, cwd: process.cwd() }));
await rename(pendingCapture, capturePath);

if (mode === "late-failure") {
  process.on("exit", () => writeFileSync(heartbeatPath, "late-failure-exited"));
  await Bun.sleep(100);
  process.exit(7);
}

if (mode === "linger") {
  const parentPid = Number(args.find((argument) => argument.startsWith("--parent-pid="))?.slice("--parent-pid=".length) ?? 0);
  let heartbeat = parentPid === 0 ? "alive" : "parent-alive";
  // A parent that waits for its editor never exits, so it is still alive at the deadline.
  for (const deadline = Date.now() + 8_000; heartbeat === "parent-alive" && Date.now() < deadline;) {
    try { process.kill(parentPid, 0); await Bun.sleep(20); }
    catch { heartbeat = "parent-exited"; }
  }
  await writeFile(heartbeatPath, heartbeat);
  await writeFile(`${heartbeatPath}.finished`, "finished");
}
