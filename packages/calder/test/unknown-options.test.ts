import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { Event } from "@calder-ci/core";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job } from "#/Protocol.ts";
import * as Main from "#/worker/Main.ts";

describe("a ci.ts that passes an option this Calder doesn't know", () => {
  const processes = BunChildProcessSpawner.layer.pipe(
    Layer.provide([BunFileSystem.layer, BunPath.layer]),
  );

  /** The rules job of a push to main, whose ci.ts builds a Play step with `play` as its options. */
  const planned = (play: string) =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "calder-ci-"));
      const core = join(import.meta.dirname, "../../core/src/index.ts");
      const std = join(import.meta.dirname, "../../std/src/index.ts");

      writeFileSync(
        join(dir, "ci.ts"),
        `import { Calder, On, Setup, Files, cmd } from ${JSON.stringify(core)};\n` +
          `import { Expo } from ${JSON.stringify(std)};\n` +
          `const setup = Setup.make("install", { inputs: Files.all(), run: cmd\`true\` });\n` +
          `const runtime = Expo.runtimeVersion("android", { setup });\n` +
          `const secrets = { keystore: "k", password: "p", serviceAccount: "s" };\n` +
          `const play = Expo.playInternal({ runtime, ...secrets, ${play} });\n` +
          `export default Calder.project({ rules: [On.push("main", [play])] });\n`,
      );

      const spec = {
        _tag: "Plan",
        rules: true,
        requiredChecks: [],
        run: { trust: "trusted", event: Event.push("main"), pipelineDir: dir },
      } as unknown as Extract<Job, { _tag: "Plan" }>;

      return yield* Main.plan(spec).pipe(Effect.provide(processes));
    });

  it.live("fails its plan, naming the option and the Calder build that planned", () =>
    Effect.gen(function* () {
      const result = yield* planned("finishesWhenSupersede: true");

      expect(result).toMatchObject({
        _tag: "PlanFailed",
        message: expect.stringContaining(".calder/ci.ts failed to load with Calder build dev"),
      });
      expect(result).toMatchObject({
        message: expect.stringContaining(
          `Expo.playInternal: this Calder doesn't know the option "finishesWhenSupersede"`,
        ),
      });
    }),
  );

  it.live("plans when the option asks for nothing, and with the options it knows", () =>
    Effect.gen(function* () {
      expect(yield* planned("finishesWhenSupersede: undefined")).toMatchObject({
        _tag: "Planned",
      });
      expect(yield* planned("finishesWhenSuperseded: true")).toMatchObject({ _tag: "Planned" });
    }),
  );
});
