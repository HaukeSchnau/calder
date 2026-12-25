import { Event } from "@calder-ci/core";
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Main from "#/worker/Main.ts";

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

const core = JSON.stringify(join(import.meta.dirname, "../../core/src/index.ts"));

/** Plans a repository whose only pull request rule leaves out `trunk`; its task reads `inputs`. */
const planned = (inputs: string) =>
  Effect.gen(function* () {
    const dir = mkdtempSync(join(tmpdir(), "calder-not-into-"));

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );

    const git = (...args: Array<string>) =>
      execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      }).trim();

    mkdirSync(join(dir, ".calder"));
    writeFileSync(join(dir, "main.nix"), "{ }");
    writeFileSync(
      join(dir, ".calder/ci.ts"),
      `
        import { Calder, Files, On, Task, cmd } from ${core};
        const vm = Task.make("vm", { inputs: Files.of("${inputs}"), run: cmd\`true\` });
        export default Calder.project({ rules: [On.pullRequest({ notInto: "trunk" }, [vm])] });
      `,
    );
    git("init", "-q", "-b", "feature");
    git("add", ".");
    git("commit", "-qm", "change");

    const revision = git("rev-parse", "HEAD");

    return (event: Event.Event) =>
      Main.plan({
        _tag: "Plan",
        run: {
          id: "app-1",
          project: "app",
          number: 1,
          revision,
          event,
          branch: "feature",
          trust: "pr",
          mirror: join(dir, ".git"),
          flake: `path:${dir}`,
          mirrors: {},
          pipelineDir: join(dir, ".calder"),
          system: "x86_64-linux",
        },
      });
  });

describe("a pull request into the branch its only rule leaves out", () => {
  it.effect("passes without a step, which one into another branch runs", () =>
    Effect.gen(function* () {
      const plan = yield* planned("main.nix");

      expect(yield* plan(Event.pullRequest({ number: 1, base: "trunk" }))).toMatchObject({
        plan: { steps: [], filtered: true },
      });
      expect(yield* plan(Event.push("trunk"))).not.toHaveProperty("plan.filtered");
      expect(yield* plan(Event.pullRequest({ number: 1, base: "other" }))).toMatchObject({
        plan: { steps: [{ name: "vm" }] },
      });
    }).pipe(Effect.provide(processes)),
  );

  it.effect("fails on a path that matches no file, though no step runs", () =>
    Effect.gen(function* () {
      const plan = yield* planned("mian.nix");

      expect(yield* plan(Event.pullRequest({ number: 1, base: "trunk" }))).toMatchObject({
        _tag: "PlanFailed",
        message: expect.stringContaining(`"mian.nix" (vm's inputs)`),
      });
    }).pipe(Effect.provide(processes)),
  );
});
