import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job as JobSpec } from "#/Protocol.ts";
import * as Main from "#/worker/Main.ts";

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

const spec: Extract<JobSpec, { _tag: "Generate" }> = {
  _tag: "Generate",
  attr: "packages.aarch64-linux.generated",
  run: {
    id: "app-merge",
    project: "app",
    number: 0,
    revision: "abc",
    branch: "main",
    trust: "pr",
    event: { _tag: "Check", ref: "calder/merge/main", base: "main" },
    flake: "git+file:///mirrors/app.git?rev=abc",
    mirror: "/mirrors/app.git",
    mirrors: {},
    pipelineDir: "",
    system: "aarch64-linux",
  },
};

/** Puts a `nix` first on PATH that appends its arguments to `calls`, prints `stdout` and exits with `code`. */
const fakeNix = (stdout: string, code: number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const bin = mkdtempSync(join(tmpdir(), "calder-generate-nix-"));
      writeFileSync(
        join(bin, "nix"),
        `#!/usr/bin/env bash\necho "$*" >> "$(dirname "$0")/calls"\nprintf '%s' '${stdout}'\necho "error: builder for generated failed" >&2\nexit ${code}\n`,
        { mode: 0o755 },
      );
      const path = process.env.PATH;
      process.env.PATH = `${bin}:${path}`;

      return { calls: () => readFileSync(join(bin, "calls"), "utf8"), path };
    }),
    ({ path }) => Effect.sync(() => void (process.env.PATH = path)),
  );

describe("a generate job", () => {
  it.live("builds the output of the merge's flake and reports its one store path", () =>
    Effect.gen(function* () {
      const out = `/nix/store/${"a".repeat(32)}-generated`;
      const nix = yield* fakeNix(`${out}\n`, 0);
      const result = yield* Main.generate(spec).pipe(Effect.provide(processes));
      expect(result).toEqual({ _tag: "Generated", output: out });
      expect(nix.calls()).toContain(
        "build --no-link --print-out-paths -- git+file:///mirrors/app.git?rev=abc#packages.aarch64-linux.generated",
      );
    }).pipe(Effect.scoped),
  );

  it.live("dies with what Nix said when the build fails", () =>
    Effect.gen(function* () {
      yield* fakeNix("", 1);
      const failed = yield* Main.generate(spec).pipe(Effect.provide(processes));
      expect(failed).toEqual({
        _tag: "Died",
        message: "nix build exited with 1: error: builder for generated failed",
      });
    }).pipe(Effect.scoped),
  );
});
