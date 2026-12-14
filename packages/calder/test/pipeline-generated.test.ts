import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import type { Domain } from "@calder-ci/api";
import { drive } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

/**
 * Plans a run of `event` that names `generated` and `regenerated` and runs nothing, and says what main's
 * merges then build and regenerate.
 */
const kept = (event: Domain.Event) =>
  Effect.gen(function* () {
    let generated: unknown = "unread";

    yield* drive({
      steps: [],
      event,
      plan: {
        generated: ["packages.aarch64-linux.generated"],
        regenerated: [{ files: ["nix/pnpm-deps.json"], run: "nix/update-pnpm-hash.sh" }],
      },
      unplanned: true,
      meanwhile: Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // A run whose plan runs nothing is dropped once planned.
        yield* sql<{ n: number }>`select count(*) as n from runs where id = 'app-2'`.pipe(
          Effect.repeat({
            until: (rows) => rows[0]!.n === 0,
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("5 seconds"),
          Effect.orDie,
        );

        const rows = yield* sql<{
          generated: string;
          regenerated: string;
        }>`select generated, regenerated from pipeline_generated where project = 'app' and branch = 'main'`;

        generated =
          rows[0] === undefined
            ? null
            : [...JSON.parse(rows[0].generated), ...JSON.parse(rows[0].regenerated)];
      }).pipe(Effect.orDie),
    });

    return generated;
  });

describe("the generated outputs a merge into a branch builds", () => {
  it.live("are what the plan of the branch's own run names, also when the run runs nothing", () =>
    Effect.gen(function* () {
      expect(yield* kept({ _tag: "Push", branch: "main" })).toEqual([
        "packages.aarch64-linux.generated",
        { files: ["nix/pnpm-deps.json"], run: "nix/update-pnpm-hash.sh" },
      ]);
    }),
  );

  it.live("aren't what a pull request's plan names", () =>
    Effect.gen(function* () {
      expect(
        yield* kept({
          _tag: "PullRequest",
          number: 7,
          head: "feature",
          base: "main",
          fork: false,
        } as Domain.Event),
      ).toBeNull();
    }),
  );
});
