import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vite-plus/test";

interface Stopped {
  readonly socket: { readonly ms: number; readonly code: number };
  readonly download: { readonly ms: number; readonly body: string };
}

// A URL, not a joined path, so that CI's test step follows the script's imports into the controller and
// runs this test again when they change.
const script = fileURLToPath(new URL("./bun/http-stop.ts", import.meta.url));

// Every srv-2 switch restarts the controller, and until 14 Dec each stop waited 20 s for agents'
// WebSockets, which never end on their own, while agents could reach no controller.
describe("a stopping controller's HTTP server", () => {
  let stopped: Stopped;

  // The server is Bun's, which vitest's Node lacks. No skip without Bun: the devshell has it.
  beforeAll(() => {
    const ran = spawnSync("bun", [script], { encoding: "utf8", timeout: 60_000 });

    if (ran.status !== 0) throw new Error(`http-stop.ts failed: ${ran.error ?? ran.stderr}`);
    stopped = JSON.parse(ran.stdout.trim().split("\n").at(-1)!) as Stopped;
  }, 90_000);

  it("closes an agent's WebSocket at once, as going away, so the agent moves to the next controller", () => {
    expect(stopped.socket.ms).toBeLessThan(1_000);
    expect(stopped.socket.code).toBe(1001);
  });

  it("lets a download in flight finish first", () => {
    expect(stopped.download.body).toBe("first second");
    expect(stopped.download.ms).toBeLessThan(3_000);
  });
});
