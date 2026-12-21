import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import type * as Duration from "effect/Duration";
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
  /**
   * A command through a spawner whose process exits with `code` after `exits`, and whose group, once
   * signalled, takes 100 ms to stop. Its `unref` yields for `unrefs`, as a scheduler can between steps.
   * Returns the waits Exec.stream asked for, how many of them saw the group stopped, and whether it told
   * the spawner's own release to leave the group alone.
   */
  const spawned = (code: number, exits: Duration.Input, unrefs: Duration.Input = "0 millis") => {
    const seen = { waits: 0, stopped: 0, unref: false };

    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.as(Effect.sleep(exits), ChildProcessSpawner.ExitCode(code)),
          isRunning: Effect.succeed(false),
          kill: () =>
            Effect.sync(() => {
              seen.waits++;
            }).pipe(
              Effect.andThen(Effect.sleep("100 millis")),
              Effect.andThen(
                Effect.sync(() => {
                  seen.stopped++;
                }),
              ),
            ),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.sync(() => void (seen.unref = true)).pipe(
            Effect.andThen(Effect.sleep(unrefs)),
            Effect.as(Effect.void),
          ),
        }),
      ),
    );

    const run = Exec.stream(["true"], {}, () => Effect.void).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    return { seen, run };
  };

  it.live("gets one bounded wait, however the command ends", () =>
    Effect.gen(function* () {
      for (const code of [0, 3]) {
        const { seen, run } = spawned(code, "0 millis");
        yield* run;
        expect(seen).toEqual({ waits: 1, stopped: 1, unref: true });
      }
    }),
  );

  it.live("has stopped when a caller that gives up before the exit is seen returns", () =>
    Effect.gen(function* () {
      const { seen, run } = spawned(3, "250 millis");
      const running = yield* Effect.forkChild(run);
      yield* Effect.sleep("50 millis");
      yield* Fiber.interrupt(running);

      expect(seen.stopped).toBe(1);
    }),
  );

  it.live(
    "has stopped when a caller gives up between telling the spawner and taking the wait over",
    () =>
      Effect.gen(function* () {
        const { seen, run } = spawned(3, "1 second", "50 millis");
        const running = yield* Effect.forkChild(run);
        yield* Effect.sleep("20 millis");
        yield* Fiber.interrupt(running);

        expect(seen).toEqual({ waits: 1, stopped: 1, unref: true });
      }),
  );
});

describe("a command that didn't succeed", () => {
  // systemd stops a service with SIGTERM, to the commands it runs too, and the OOM killer sends SIGKILL.
  it.live(
    "was stopped when SIGTERM ended it, also through a shell's trap, and failed otherwise",
    () =>
      Effect.gen(function* () {
        const stopped = (script: string) =>
          Exec.run(["bash", "-c", script]).pipe(
            Effect.flip,
            Effect.map(Exec.stopped),
            Effect.provide(processes),
          );

        expect(yield* stopped("kill -TERM $$")).toBe(true);
        expect(yield* stopped("trap 'exit 143' TERM; kill -TERM $$; sleep 1")).toBe(true);
        expect(yield* stopped("kill -KILL $$")).toBe(false);
        expect(yield* stopped("exit 1")).toBe(false);
      }),
  );
});
