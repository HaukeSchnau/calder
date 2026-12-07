import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Exec from "#/Exec.ts";

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

/**
 * A failing command that leaves a service behind, which takes half a second to stop on SIGTERM. It holds
 * none of the command's output, which would keep the stream open until it ended. The service writes
 * `ready` once it takes SIGTERM, a line to the pipe `stopping`, when `dir` has one, as it gets it, and
 * `stopped` once it has stopped.
 */
const failingWithService = (dir: string) => {
  const service = `trap '[ -p ${dir}/stopping ] && echo > ${dir}/stopping; sleep 0.5; touch ${dir}/stopped; exit' TERM; touch ${dir}/ready; while :; do sleep 0.05; done`;

  return Exec.stream(
    [
      "bash",
      "-c",
      `bash -c ${JSON.stringify(service)} >/dev/null 2>&1 & until [ -e ${dir}/ready ]; do sleep 0.01; done; exit 3`,
    ],
    {},
    () => Effect.void,
  ).pipe(Effect.provide(processes));
};

describe("a streamed command that fails", () => {
  it.live("returns once what it started has stopped, so its caller can remove their files", () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "calder-exec-"));

      expect(yield* failingWithService(dir)).toBe(3);
      expect(existsSync(join(dir, "stopped"))).toBe(true);
    }),
  );

  it.live("waits for what it started to stop also when its caller gives up meanwhile", () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "calder-exec-"));
      execFileSync("mkfifo", [join(dir, "stopping")]);
      const running = yield* Effect.forkChild(failingWithService(dir));

      // As a task's timeout ends the wait for the service that the failed command left.
      yield* Effect.promise(() => readFile(join(dir, "stopping"), "utf8"));
      yield* Fiber.interrupt(running);

      expect(existsSync(join(dir, "stopped"))).toBe(true);
    }),
  );
});
