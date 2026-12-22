import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { execFileSync } from "node:child_process";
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

describe("a regenerate job", () => {
  /** A mirror whose one commit holds `lock` and a `hash` with Git's conflict markers in it. */
  const conflicted = () => {
    const work = mkdtempSync(join(tmpdir(), "calder-regenerate-work-"));
    const mirror = mkdtempSync(join(tmpdir(), "calder-regenerate-mirror-"));

    const git = (...args: ReadonlyArray<string>) =>
      execFileSync("git", args, {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      }).trim();

    git("init", "-q", "--bare", mirror);
    git("init", "-q", "-b", "main", work);
    // Attributes only a release tarball is meant to follow.
    writeFileSync(join(work, ".gitattributes"), "/lock export-ignore\n/version export-subst\n");
    writeFileSync(join(work, "lock"), "one two\n");
    writeFileSync(join(work, "version"), "$Format:%H$\n");
    writeFileSync(join(work, "hash"), "<<<<<<< ours\nh1\n=======\nh2\n>>>>>>> theirs\n");
    git("-C", work, "add", "-A");
    git("-C", work, "commit", "-q", "-m", "merge");
    git("-C", work, "push", "-q", mirror, "main");

    return { mirror, revision: git("-C", work, "rev-parse", "HEAD") };
  };

  const regenerating = (run: string) => {
    const { mirror, revision } = conflicted();

    return Main.regenerate({
      _tag: "Regenerate",
      regenerated: { files: ["hash"], run },
      run: { ...spec.run, mirror, revision },
    }).pipe(Effect.provide(processes));
  };

  it.live("runs the command in the merge's full tree and reports the files it names", () =>
    Effect.gen(function* () {
      // From a home of its own, which no other pull request's job wrote to.
      const result = yield* regenerating(
        `[ -z "$(ls -A "$HOME")" ] && [ "$HOME" != "$TMPDIR" ] && printf '%s of %s' "$(cat version)" "$(cat lock)" > hash`,
      );

      expect(result).toEqual({
        _tag: "Regenerated",
        files: {
          hash: {
            content: Buffer.from("$Format:%H$ of one two").toString("base64"),
            executable: false,
          },
        },
      });
    }),
  );

  it.live("dies with the command's last lines when it fails or leaves the conflict", () =>
    Effect.gen(function* () {
      expect(yield* regenerating("echo no builder >&2; exit 3")).toEqual({
        _tag: "Died",
        message: "echo no builder >&2; exit 3 exited with 3: no builder",
      });
      expect(yield* regenerating("true")).toEqual({
        _tag: "Died",
        message: "true left conflict markers in hash",
      });
      expect(yield* regenerating("rm hash")).toEqual({
        _tag: "Died",
        message: "rm hash left no file at hash",
      });
    }),
  );
});
