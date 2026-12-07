import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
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
 * `stopped` once it has stopped. It stops once, however many SIGTERMs come.
 */
const failingWithService = (dir: string) => {
  const service = `trap 'trap "" TERM; [ -p ${dir}/stopping ] && echo > ${dir}/stopping; sleep 0.5; touch ${dir}/stopped; exit' TERM; touch ${dir}/ready; while :; do sleep 0.05; done`;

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

describe("a streamed command that fails", { timeout: 30_000 }, () => {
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

describe("a streamed command's process group", { timeout: 30_000 }, () => {
  /** The kills Exec.stream asks for itself, of a command that exits with `code`; the spawner's own release isn't one. */
  const kills = (code: number) =>
    Effect.gen(function* () {
      const asked: Array<unknown> = [];

      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
            isRunning: Effect.succeed(false),
            kill: (options) => Effect.sync(() => void asked.push(options)),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          }),
        ),
      );

      yield* Exec.stream(["true"], {}, () => Effect.void).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      return asked.length;
    });

  it.effect("gets one bounded wait: the spawner's after a success, this one after a failure", () =>
    Effect.gen(function* () {
      expect(yield* kills(0)).toBe(0);
      expect(yield* kills(3)).toBe(1);
    }),
  );
});
