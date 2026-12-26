// A run whose plan job's worker was killed or exited without a result plans once more by itself, and says so.
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { Live } from "#/controller/Live.ts";
import * as Rows from "#/controller/Rows.ts";
import { RunsCore } from "#/controller/Runs.ts";
import type { JobResult, PlannedStep } from "#/Protocol.ts";
import { type Drive, drive as driven, step } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const lint: PlannedStep = {
  ...step,
  name: "lint",
  kind: "task",
  needs: [],
  detail: "lint",
  task: {
    shell: "devShells.x86_64-linux.ci",
    keyBase: "lint",
    inputs: [],
    interpolates: [],
    shards: null,
    each: null,
    deps: "deps",
    outputs: [],
    secrets: [],
    platform: null,
    offload: false,
    preview: false,
    lease: false,
  },
};

const killed = {
  _tag: "Died",
  message: "the worker ran out of memory and was killed",
  killed: true,
} satisfies JobResult;

const exited = {
  _tag: "Died",
  message: "the worker exited without a result (exit-code)",
  exited: true,
} satisfies JobResult;

const row = Rows.loadRun("app-2");

/** Drives a run whose plan jobs end with `results` in turn, and then with its plan. */
const drive = (results: ReadonlyArray<JobResult>, options: Partial<Drive> = {}) => {
  let tries = 0;

  return Effect.map(
    driven({
      steps: [lint],
      unplanned: true,
      plans: () => Effect.sync(() => results[tries++]),
      read: row,
      ...options,
    }),
    (done) => ({ ...done, run: Rows.run(done.read as Rows.RunRow) }),
  );
};

const died = (why: string) =>
  SqlClient.SqlClient.use((sql) => sql`update runs set plan_died = ${why} where id = 'app-2'`);

describe("a run whose plan job's worker ended without a result", () => {
  it.live.each([killed, exited])("plans again and says why: $message", (first) =>
    Effect.gen(function* () {
      const { status, jobs, lines, run } = yield* drive([first]);

      expect(status).toBe("passed");
      expect(jobs).toEqual(["plan", "plan", "lint"]);
      expect(run).toMatchObject({ planDied: first.message, error: null });
      expect(lines.join("\n")).toContain(
        `${first.message}, so the run plans again (attempt 2 of 2)`,
      );
    }),
  );

  it.live("ends when the second one's does too, with both reasons", () =>
    Effect.gen(function* () {
      const { status, jobs, run, statuses } = yield* drive([killed, exited]);

      const error = `${exited.message} (attempt 2 of 2; the first ended because ${killed.message})`;
      expect(status).toBe("errored");
      expect(jobs).toEqual(["plan", "plan"]);
      expect(run).toMatchObject({ error, planDied: killed.message });
      expect(statuses.get("calder")).toBe(`error: ${error}`);
    }),
  );

  it.live("fails with the second one's own error where that has one", () =>
    Effect.gen(function* () {
      const { status, jobs, run } = yield* drive([
        killed,
        { _tag: "PlanFailed", message: "ci.ts:3: no such rule" },
      ]);

      expect(status).toBe("errored");
      expect(jobs).toEqual(["plan", "plan"]);
      expect(run).toMatchObject({ error: "ci.ts:3: no such rule", planDied: killed.message });
    }),
  );

  it.live("plans again when it was adopted after a restart", () =>
    Effect.gen(function* () {
      const { status, jobs } = yield* drive([killed], { adoptedPlan: true });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["plan (adopted)", "plan", "lint"]);
    }),
  );

  // Its worker died while no controller ran, whichever plan this controller would hand a new job.
  it.live("plans again when it died during a restart", () =>
    Effect.gen(function* () {
      const { status, jobs, run } = yield* drive([killed], {
        adoptedPlan: { finished: true, earlier: { revision: "a".repeat(40), derivations: {} } },
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["plan (adopted)", "plan", "lint"]);
      expect(run.planDied).toBe(killed.message);
    }),
  );

  it.live("doesn't plan a third time across a restart", () =>
    Effect.gen(function* () {
      const { status, jobs, run } = yield* drive([killed], {
        adoptedPlan: true,
        resume: died(exited.message),
      });

      expect(status).toBe("errored");
      expect(jobs).toEqual(["plan (adopted)"]);
      expect(run.error).toBe(
        `${killed.message} (attempt 2 of 2; the first ended because ${exited.message})`,
      );
    }),
  );
});

describe("a run that plans once", () => {
  it.live.each([
    { _tag: "PlanFailed", message: "ci.ts:3: no such rule" },
    { _tag: "Died", message: "the worker failed to run: a defect of its own" },
  ] satisfies ReadonlyArray<JobResult>)("ends with its plan's error: $message", (result) =>
    Effect.gen(function* () {
      const { status, jobs, run } = yield* drive([result]);

      expect(status).toBe("errored");
      expect(jobs).toEqual(["plan"]);
      expect(run).toMatchObject({ error: result.message, planDied: null });
    }),
  );

  it.live("ends when its plan took too long", () =>
    Effect.gen(function* () {
      const { status, jobs, run } = yield* drive([], {
        plans: () => Effect.never,
        adoptedPlan: { startedAt: Date.now() - 31 * 60_000 },
      });

      expect(status).toBe("errored");
      expect(jobs).toEqual(["plan (adopted)"]);
      expect(run).toMatchObject({
        error: "planning took longer than 30 minutes, so it was stopped",
        planDied: null,
      });
    }),
  );
});

describe("a cancelled run", () => {
  it.live("ends its plan's log when it is cancelled between its plans", () =>
    Effect.gen(function* () {
      const { status, jobs } = yield* drive([killed], {
        resume: SqlClient.SqlClient.use(
          (sql) => sql`create trigger cancels after update of plan_died on runs begin
            update runs set status = 'cancelled', error = 'cancelled' where id = new.id; end`,
        ),
        meanwhile: Effect.gen(function* () {
          const live = yield* Live;
          // True once lines came and ended: those of its first plan did both.
          yield* Effect.repeat(
            Effect.sync(() => live.finished("app-2", "plan")),
            { schedule: Schedule.spaced("5 millis"), until: (finished) => finished },
          );
        }).pipe(Effect.timeout("2 seconds"), Effect.orDie),
      });

      expect(status).toBe("cancelled");
      expect(jobs).toEqual(["plan"]);
    }),
  );

  it.live("doesn't plan again when its worker was killed as the cancel came in", () =>
    Effect.gen(function* () {
      const planning = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();

      const { status, jobs, run } = yield* drive([], {
        plans: () =>
          Deferred.succeed(planning, undefined).pipe(
            Effect.andThen(Deferred.await(cancelled)),
            Effect.as(killed),
          ),
        // Only the row, without the signal: the plan job's end reaches the run before it.
        meanwhile: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* Deferred.await(planning);
          yield* sql`update runs set status = 'cancelled', error = 'cancelled' where id = 'app-2'`;
          yield* Deferred.succeed(cancelled, undefined);
        }).pipe(Effect.orDie),
      });

      expect(status).toBe("cancelled");
      expect(jobs).toEqual(["plan"]);
      expect(run).toMatchObject({ error: "cancelled", planDied: null });
    }),
  );

  it.live.each(["cancel", "supersede"] as const)("stops its second plan: %s", (how) =>
    Effect.gen(function* () {
      const again = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      let tries = 0;

      const { status, jobs, run } = yield* drive([], {
        plans: () =>
          Effect.suspend(() =>
            tries++ === 0
              ? Effect.succeed(killed)
              : Deferred.succeed(again, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
                ),
          ),
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(again);
          yield* RunsCore.use((core) => core[how]("app-2", "no longer wanted"));
          yield* Deferred.await(stopped);
        }),
      });

      expect(status).toBe("cancelled");
      expect(jobs).toEqual(["plan", "plan"]);
      expect(run).toMatchObject({ error: "no longer wanted", planDied: killed.message });
    }),
  );
});
