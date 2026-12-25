import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import * as Workflow from "#/controller/Workflow.ts";
import { CommandFailed } from "#/Exec.ts";
import type { PlannedStep } from "#/Protocol.ts";
import { drive, step, unused } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const out = "/nix/store/0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c-app";

const app: PlannedStep = {
  ...step,
  name: "app",
  kind: "build",
  needs: [],
  detail: "packages.x86_64-linux.app",
  build: {
    attr: "packages.x86_64-linux.app",
    drv: "/nix/store/1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d-app.drv",
    out,
    system: "x86_64-linux",
  },
};

const rejected = CommandFailed.make({
  command: "nix-cache-publish",
  exitCode: 1,
  stderr: [
    "copying 2 paths...",
    `copying path '${out}' to 'ssh-ng://nix-publish@cache'...`,
    `error: cannot add path '${out}' because it lacks a signature by a trusted key`,
    "",
  ].join("\n"),
});

const build = (name: string): PlannedStep => ({
  ...app,
  name,
  build: { ...app.build!, out: `/nix/store/2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e-${name}` },
});

const action = (name: string, needs: ReadonlyArray<string> = []): PlannedStep => ({
  ...step,
  name,
  kind: "action",
  needs,
  detail: name,
  action: { deploy: false, secrets: [], preview: false },
});

describe("publishing", () => {
  it.live("a build whose output the cache rejects still passes, and its step says why", () =>
    Effect.gen(function* () {
      const { status, steps } = yield* drive({
        steps: [app],
        cache: {
          has: () => Effect.succeed(false),
          publish: () => Effect.fail(rejected),
          pin: unused,
        },
        value: () => out,
        settled: (steps) => steps.get("app")?.publishError !== null,
      });

      expect(status).toBe("passed");
      expect(steps.get("app")).toMatchObject({
        status: "passed",
        publishError: `error: cannot add path '${out}' because it lacks a signature by a trusted key`,
      });
    }),
  );

  it.live("a build the cache takes has no publish error", () =>
    Effect.gen(function* () {
      const published: Array<string> = [];

      const { status, steps } = yield* drive({
        steps: [app],
        cache: {
          has: () => Effect.succeed(false),
          publish: (path) => Effect.sync(() => void published.push(path)),
          pin: unused,
        },
        value: () => out,
        settled: () => published.length > 0,
      });

      expect(status).toBe("passed");
      expect(published).toEqual([out]);
      expect(steps.get("app")?.publishError).toBeNull();
    }),
  );

  it.live("a run keeps in the cache what its later steps read, until it ends", () =>
    Effect.gen(function* () {
      const kept: Array<string> = [];
      let after = 0;
      const promoting = yield* Deferred.make<void>();

      const { status, steps } = yield* drive({
        steps: [
          app,
          build("unread"),
          build("done-with"),
          build("checked"),
          action("quick", ["done-with"]),
          { ...action("promote", ["app", "quick"]), exits: ["checked"] },
        ],
        cache: {
          has: () => Effect.succeed(true),
          keep: (paths) => Effect.sync(() => void kept.push(...paths)),
          publish: () => Effect.void,
          pin: unused,
        },
        renewEvery: "20 millis",
        work: (name) =>
          name === "promote"
            ? Effect.andThen(Deferred.succeed(promoting, undefined), Effect.sleep("10 seconds"))
            : Effect.void,
        meanwhile: Effect.gen(function* () {
          // Once it runs, nothing reads `done-with` any more; a renewal may be under way.
          yield* Deferred.await(promoting);
          yield* Effect.sleep("50 millis");
          kept.length = 0;
          yield* Effect.sleep("150 millis");
          yield* (yield* Workflow.Runs).cancel("app-2", "superseded");
          yield* Effect.sleep("50 millis");
          after = kept.length;
          yield* Effect.sleep("200 millis");
        }).pipe(Effect.orDie),
      });

      expect(status).toBe("cancelled");
      expect(steps.get("app")?.status).toBe("reused");
      expect(kept.length).toBeGreaterThan(2);
      expect(new Set(kept)).toEqual(new Set([out, build("checked").build!.out]));
      expect(kept.length).toBe(after);
    }),
  );
});
