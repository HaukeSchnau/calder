import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exec from "#/Exec.ts";
import { stepScript } from "#/worker/Steps.ts";

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

/** Runs `script` as a task runs its command, and returns its exit code and the lines it wrote. */
const task = (script: string) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];

    const exitCode = yield* Exec.stream(
      ["bash", "-c", stepScript(false), "calder-task", "bash", "-c", script],
      { env: { PATH: process.env.PATH } },
      (stream, line) => Effect.sync(() => void lines.push(`${stream}: ${line}`)),
    );

    return { exitCode, lines: lines.toSorted() };
  }).pipe(Effect.provide(processes));

// How Alchemy's CLI exits since 2.0.0-beta.88.
const ends = `node -e "process.stdout.end(); process.stderr.end()"`;

describe("a step's script", () => {
  it.effect(
    "keeps the step's output after one of its programs ends its own stdout and stderr",
    () =>
      Effect.gen(function* () {
        expect(yield* task(`${ends}; echo out; echo err >&2`)).toEqual({
          exitCode: 0,
          lines: ["stderr: err", "stdout: out"],
        });
      }),
  );

  it.effect("keeps a failing step's last lines and its exit code", () =>
    Effect.gen(function* () {
      expect(yield* task(`${ends}; echo out; echo err >&2; exit 3`)).toEqual({
        exitCode: 3,
        lines: ["stderr: err", "stdout: out"],
      });
    }),
  );

  it.effect("ends a failing step whose background program still holds its output", () =>
    Effect.gen(function* () {
      expect(yield* task(`sleep 60 & echo failed >&2; exit 3`)).toEqual({
        exitCode: 3,
        lines: ["stderr: failed"],
      });
    }),
  );
});
