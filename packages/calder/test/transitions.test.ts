// A run's steps as rows whose transitions only apply to the state they leave (Runs `settle`).
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import type { PlannedStep } from "#/Protocol.ts";
import { drive, step } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const lint: PlannedStep = {
  ...step,
  name: "lint",
  kind: "task",
  needs: [],
  detail: "lint",
  task: {
    shell: null,
    keyBase: "lint",
    inputs: [],
    interpolates: [],
    shards: null,
    each: null,
    deps: "deps",
    outputs: [],
    secrets: [],
    platform: null,
  },
};

describe("a step's outcome", () => {
  it.live("lands only on a row that hasn't ended, and records no result otherwise", () =>
    Effect.gen(function* () {
      const { steps, read } = yield* drive({
        steps: [lint],
        // Another outcome lands while the job runs, as the cancel a run's end gives what never settled.
        before: () =>
          Effect.flatMap(
            SqlClient.SqlClient,
            (sql) =>
              sql`update steps set status = 'cancelled', finished_at = 1 where run_id = 'app-2' and name = 'lint'`,
          ),
        read: Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`select key from results where run_id = 'app-2'`,
        ),
      });

      expect(steps.get("lint")?.status).toBe("cancelled");
      expect(read).toEqual([]);
    }),
  );
});
