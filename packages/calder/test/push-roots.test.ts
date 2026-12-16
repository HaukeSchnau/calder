import { describe, expect, it } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const hasBun = spawnSync("bun", ["--version"]).status === 0;

describe("an evaluation's push through its agent", () => {
  // The agent serves the job's socket with Bun's, which vitest's Node lacks: bun/push-roots.ts pushes
  // through it as the job's worker would, with a stand-in `nix`.
  it.skipIf(!hasBun)(
    "holds roots of what it copies until the copy ended, which the job's end waits for",
    { timeout: 90_000 },
    () => {
      const ran = spawnSync("bun", [join(import.meta.dirname, "bun", "push-roots.ts")], {
        encoding: "utf8",
        timeout: 90_000,
      });

      expect(ran.status, ran.stderr).toBe(0);
      const found = JSON.parse(ran.stdout.trim().split("\n").at(-1)!);
      // So the worker may drop its own roots whenever it stops, and streams its pushes.
      expect(found.probed).toMatch(/^200 /);
      // It copies nothing it can't root.
      expect(found.unrootable).toMatch(/^502 .*the agent could hold no root: nix .* exited with 1/);
      expect(found.copiedUnrootable).toBe(false);
      expect(found.heldDuring).toBe(true);
      // A copy that ignores SIGTERM gets SIGKILL 5 s later, long before its 60 s are up, and its roots go
      // once it is gone.
      expect(found.endSeconds).toBeGreaterThan(4);
      expect(found.endSeconds).toBeLessThan(30);
      expect(found.aliveAfterEnd).toBe(false);
      expect(found.rootsAfterEnd).toBe(false);
    },
  );
});
