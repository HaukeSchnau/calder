import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import type { PlannedStep } from "#/Protocol.ts";
import { drive, step } from "./drive.ts";
import { insertStep } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const GiB = 1024 ** 3;

const app: PlannedStep = {
  ...step,
  name: "app",
  kind: "build",
  needs: [],
  detail: "packages.x86_64-linux.app",
  build: {
    attr: "packages.x86_64-linux.app",
    drv: "/nix/store/00000000000000000000000000000000-app.drv",
    out: "/nix/store/00000000000000000000000000000000-app",
    system: "x86_64-linux",
  },
};

const go: PlannedStep = {
  ...step,
  name: "go",
  kind: "action",
  needs: [],
  detail: "go",
  action: { deploy: false, secrets: [], preview: false },
};

describe("this host's jobs, which share its memory", () => {
  it.live("reserve what a build's and an action's last jobs held, not the fallback", () =>
    Effect.gen(function* () {
      const building = yield* Deferred.make<void>();
      const built = yield* Deferred.make<void>();
      const going = yield* Deferred.make<void>();
      let besideBuild: boolean | undefined;

      const { status } = yield* drive({
        steps: [app, go],
        // Each held 1 GiB; a job without a peak reserves 16 GiB, the jobs' memory over the one task slot.
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          for (const name of ["app", "go"]) {
            yield* insertStep("app-1", name, { started: 1000, finished: 2000 });
            yield* sql`update steps set memory_peak = ${GiB} where run_id = 'app-1' and name = ${name}`;
          }
        }),
        jobMemory: 16 * GiB,
        hostMemory: { live: () => ({ free: 3 * GiB, pressure: 0 }) },
        work: (name) =>
          name === "app"
            ? Deferred.succeed(building, undefined).pipe(Effect.andThen(Deferred.await(built)))
            : Deferred.succeed(going, undefined).pipe(Effect.asVoid),
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(building);
          // 1 GiB beside 1 GiB fits into the 3 GiB free.
          besideBuild =
            (yield* Deferred.await(going).pipe(Effect.timeoutOption("1 second")))._tag === "Some";
          yield* Deferred.succeed(built, undefined);
        }),
      });

      expect(status).toBe("passed");
      expect(besideBuild).toBe(true);
    }),
  );
});
