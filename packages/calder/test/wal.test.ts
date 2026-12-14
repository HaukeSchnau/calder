import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

// A URL, not a joined path, so that CI's test step follows the script's imports into Db.ts and runs
// this test again when they change.
const script = fileURLToPath(new URL("./wal-bun.ts", import.meta.url));

describe("the controller's database", () => {
  // wal-bun.ts drives it under Bun, which has bun:sqlite and workers. No skip without Bun: the devshell
  // has it.
  it("shrinks its WAL file to 64 MiB after a larger transaction is checkpointed", () => {
    const ran = spawnSync("bun", [script], { encoding: "utf8", timeout: 25_000 });

    expect(ran.status, `${ran.error ?? ""} ${ran.stderr}`).toBe(0);
    const { written, after } = JSON.parse(ran.stdout.trim().split("\n").at(-1)!);
    expect(written).toBeGreaterThan(64 * 1024 * 1024);
    expect(after).toBeLessThanOrEqual(64 * 1024 * 1024);
  }, 30_000);
});
