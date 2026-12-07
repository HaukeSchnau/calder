import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Exec from "#/Exec.ts";

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

describe("a streamed command that fails", () => {
  it.live("returns once what it started has stopped, so its caller can remove their files", () =>
    Effect.gen(function* () {
      const stopped = join(mkdtempSync(join(tmpdir(), "calder-exec-")), "stopped");
      // A service that takes a while to stop on SIGTERM, left running by a command that fails. It holds
      // none of the command's output, which would keep the stream open until it ended.
      const service = `trap 'sleep 0.5; touch ${stopped}; exit' TERM; while :; do sleep 0.05; done`;

      const code = yield* Exec.stream(
        ["bash", "-c", `bash -c ${JSON.stringify(service)} >/dev/null 2>&1 & sleep 0.3; exit 3`],
        {},
        () => Effect.void,
      ).pipe(Effect.provide(processes));

      expect(code).toBe(3);
      expect(existsSync(stopped)).toBe(true);
    }),
  );
});
