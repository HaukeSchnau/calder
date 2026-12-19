import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";

// A URL, not a joined path, so that CI's test step follows the script's imports into the proxy.
const script = fileURLToPath(new URL("./bun/proxy-idle.ts", import.meta.url));

// Bun.serve ends a connection idle for 10 s (checked every few seconds), a request still waiting for its
// answer included. The controller can take longer than that to answer a worker's `/store` or `/git/`.
it("answers a worker whose request takes longer than Bun's idle timeout", () => {
  const ran = spawnSync("bun", [script], { encoding: "utf8", timeout: 60_000 });

  if (ran.status !== 0) throw new Error(`proxy-idle.ts failed: ${ran.error ?? ran.stderr}`);
  const got = JSON.parse(ran.stdout.trim().split("\n").at(-1)!);
  expect(got.store).toEqual({ status: 200, body: "late" });
  expect(got.push).toMatchObject({ status: 200 });
}, 90_000);
