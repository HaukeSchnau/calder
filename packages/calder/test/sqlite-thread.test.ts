import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

// A URL, not a joined path, so that CI's test step follows the script's imports into Sqlite.ts and runs
// this test again when they change.
const script = fileURLToPath(new URL("./bun/sqlite.ts", import.meta.url));

describe("the controller's SQLite client", () => {
  // bun/sqlite.ts drives it under Bun, which has bun:sqlite and workers. No skip without Bun: the
  // devshell has it.
  it("runs statements beside the event loop, one at a time, and rolls back a failed transaction", () => {
    const ran = spawnSync("bun", [script], {
      encoding: "utf8",
      timeout: 60_000,
    });

    expect(ran.status, `${ran.error ?? ""} ${ran.stderr}`).toBe(0);
    const result = JSON.parse(ran.stdout.trim().split("\n").at(-1)!);
    expect(result.n).toBe(3000000);
    // A client on the event loop's thread runs no timer while a statement does.
    expect(result.ticks).toBeGreaterThan(0);
    // The log names what the others waited for.
    expect(result.logged).toContainEqual(
      expect.stringMatching(
        /^a statement held the database for \d+ ms: with recursive .* as n from c$/,
      ),
    );
    expect(result.reason).toBe("UniqueViolation");
    // The insert outside the rolled-back transaction stays.
    expect(result.rows).toEqual(["c"]);
    // One may run already, and one may have asked before.
    expect(result.overtaken).toBeLessThanOrEqual(2);
  }, 30_000);
});
