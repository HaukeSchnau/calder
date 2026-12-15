import { describe, expect, it } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const hasBun = spawnSync("bun", ["--version"]).status === 0;

describe("an evaluation's push through its agent", () => {
  // The agent serves the job's socket with Bun's, which vitest's Node lacks: bun/push-stop.ts pushes
  // through it as the job's worker would, with a stand-in `nix`.
  it.skipIf(!hasBun)(
    "ends within seconds of the worker's stop, and none starts after it",
    { timeout: 60_000 },
    () => {
      const ran = spawnSync("bun", [join(import.meta.dirname, "bun", "push-stop.ts")], {
        encoding: "utf8",
        timeout: 60_000,
      });

      expect(ran.status, ran.stderr).toBe(0);
      const { stopped, late } = JSON.parse(ran.stdout.trim().split("\n").at(-1)!);
      const ended = `200 ${JSON.stringify({ ok: true, message: "the push ended" })}`;
      // A copy that ignores SIGTERM gets SIGKILL, and the stop answers once it is gone.
      expect(stopped.answer).toBe(ended);
      expect(stopped.seconds).toBeLessThan(9);
      expect(stopped.alive).toBe(false);
      expect(stopped.pushed).toMatch(/^502 /);
      // The stop answered that no push runs, so one that comes later must not start.
      expect(late.stop).toBe(ended);

      expect(late.push).toBe(
        `409 ${JSON.stringify({ ok: false, message: "this job's worker stopped its pushes" })}`,
      );

      expect(late.copied).toBe(false);
    },
  );
});
