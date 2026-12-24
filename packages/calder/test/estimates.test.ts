import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as Estimates from "#/controller/Estimates.ts";
import { insertRun, insertStep, layer as sqlite, layerWith } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const layer = Estimates.layer.pipe(Layer.provideMerge(sqlite));

/** Runs `p-1` … `p-<n>` whose step `test` took 1 s, 2 s, …, and whose step `shard` ran three shards of that length. */
const history = (n: number) =>
  Effect.forEach(
    Array.from({ length: n }, (_, i) => i + 1),
    (i) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* insertRun(`p-${i}`, { at: i * 100_000 });
        yield* insertStep(`p-${i}`, "test", {
          started: i * 100_000,
          finished: i * 100_000 + i * 1000,
        });

        for (const shard of [1, 2, 3]) {
          yield* sql`insert into shards (run_id, step, shard, key, status, started_at, finished_at)
          values (${`p-${i}`}, 'shard', ${shard}, 'k', 'passed', ${i * 100_000}, ${i * 100_000 + i * 1000})`;
        }
      }),
    { discard: true },
  );

describe("Estimates", () => {
  it.effect(
    "takes the median of a step's last ten executions and a sharded step's last thirty shards",
    () =>
      Effect.gen(function* () {
        yield* history(12);
        const estimates = yield* Estimates.Estimates;
        // Runs 3 to 12 count for the step, 3 s … 12 s; runs 3 to 12 for the shards too, three each.
        expect((yield* estimates.steps("p")).get("test")).toBe(8000);
        expect((yield* estimates.shards("p")).get("shard")).toBe(8000);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("follows steps and shards as they settle, counting each execution once", () =>
    Effect.gen(function* () {
      yield* history(3);
      const estimates = yield* Estimates.Estimates;
      expect((yield* estimates.steps("p")).get("test")).toBe(2000);

      const settled = {
        run_id: "p-4",
        name: "test",
        status: "passed" as const,
        started_at: 400_000,
        finished_at: 460_000,
        memory_peak: null,
      };

      yield* estimates.stepSettled("p", { ...settled, status: "running", finished_at: null });
      expect((yield* estimates.steps("p")).get("test")).toBe(2000);
      yield* estimates.stepSettled("p", settled);
      yield* estimates.stepSettled("p", settled);
      // 1 s, 2 s, 3 s and 60 s.
      expect((yield* estimates.steps("p")).get("test")).toBe(3000);

      expect((yield* estimates.shards("p")).get("shard")).toBe(2000);

      for (const index of [1, 2, 3, 4, 4]) {
        yield* estimates.shardSettled("p", {
          run: "p-4",
          step: "shard",
          index,
          startedAt: 400_000,
          finishedAt: 460_000,
        });
      }

      // Three shards each of 1 s, 2 s and 3 s, and four of 60 s.
      expect((yield* estimates.shards("p")).get("shard")).toBe(3000);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "takes the most memory of a step's last ten measured jobs, and no measure from a peak of 0",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        for (const i of [1, 2, 3]) {
          yield* insertRun(`p-${i}`, { at: i * 100_000 });
          yield* insertStep(`p-${i}`, "test", {
            started: i * 100_000,
            finished: i * 100_000 + 1000,
          });
          // Shards that ran on agents before workers reported their peaks.
          yield* insertStep(`p-${i}`, "remote", {
            started: i * 100_000,
            finished: i * 100_000 + 1000,
          });
          yield* sql`update steps set memory_peak = ${i * 1000} where run_id = ${`p-${i}`} and name = 'test'`;
          yield* sql`update steps set memory_peak = 0 where run_id = ${`p-${i}`} and name = 'remote'`;
        }

        const estimates = yield* Estimates.Estimates;
        const memory = yield* estimates.memory("p");
        expect(memory.get("test")).toBe(3000);
        expect(memory.has("remote")).toBe(false);

        yield* estimates.shardSettled("p", {
          run: "p-4",
          step: "remote",
          index: 1,
          startedAt: 400_000,
          finishedAt: 401_000,
          memoryPeak: 0,
        });
        expect((yield* estimates.memory("p")).has("remote")).toBe(false);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("counts a sharded step's shards, not the step's own peak, which is their largest", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* insertRun("p-1", { at: 100_000 });
      yield* insertStep("p-1", "test", { started: 100_000, finished: 112_000 });
      yield* sql`update steps set memory_peak = 8000 where run_id = 'p-1' and name = 'test'`;

      // The first shard held 8000, the ten after it 1000 each; the step settles after all of them.
      for (const shard of Array.from({ length: 11 }, (_, i) => i + 1)) {
        yield* sql`insert into shards (run_id, step, shard, key, status, started_at, finished_at, memory_peak)
        values ('p-1', 'test', ${shard}, 'k', 'passed', 100_000, ${100_000 + shard * 1000}, ${shard === 1 ? 8000 : 1000})`;
      }

      const estimates = yield* Estimates.Estimates;
      expect((yield* estimates.memory("p")).get("test")).toBe(1000);

      for (const index of Array.from({ length: 11 }, (_, i) => i + 1)) {
        yield* sql`insert into shards (run_id, step, shard, key, status, started_at, finished_at, memory_peak)
        values ('p-2', 'test', ${index}, 'k', 'passed', 200_000, ${200_000 + index * 1000}, ${index === 1 ? 8000 : 1000})`;
        yield* estimates.shardSettled("p", {
          run: "p-2",
          step: "test",
          index,
          startedAt: 200_000,
          finishedAt: 200_000 + index * 1000,
          memoryPeak: index === 1 ? 8000 : 1000,
        });
      }

      // Ten shards of a later run settle before the step: none of p-2's stays in the window.
      for (const index of Array.from({ length: 10 }, (_, i) => i + 1)) {
        yield* estimates.shardSettled("p", {
          run: "p-3",
          step: "test",
          index,
          startedAt: 300_000,
          finishedAt: 300_000 + index * 1000,
          memoryPeak: 1000,
        });
      }

      yield* estimates.stepSettled("p", {
        run_id: "p-2",
        name: "test",
        status: "passed",
        started_at: 200_000,
        finished_at: 312_000,
        memory_peak: 8000,
      });
      expect((yield* estimates.memory("p")).get("test")).toBe(1000);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads a project's steps once for everyone who asks, a few runs at a time", () => {
    const reads: Array<number> = [];

    const counting = layerWith({
      yields: true,
      around: (sql, statement) =>
        Effect.tap(statement, (rows) =>
          Effect.sync(() => {
            if (sql.startsWith("select") && sql.includes("from steps")) reads.push(rows.length);
          }),
        ),
    });

    return Effect.gen(function* () {
      yield* history(50);
      const estimates = yield* Estimates.Estimates;

      const asked = yield* Effect.all(
        Array.from({ length: 5 }, () => estimates.steps("p")),
        { concurrency: "unbounded" },
      );

      // Runs 41 to 50, 41 s … 50 s.
      expect(asked.map((steps) => steps.get("test"))).toEqual([
        46_000, 46_000, 46_000, 46_000, 46_000,
      ]);
      expect(reads).toEqual([20, 20, 10]);
    }).pipe(Effect.provide(Estimates.layer.pipe(Layer.provideMerge(counting))));
  });

  it.effect("a restart reads none of a project's earlier runs, steps or shards again", () => {
    const reads: Array<string> = [];

    const counting = layerWith({
      around: (sql, statement) =>
        Effect.andThen(
          Effect.sync(() => {
            if (/ from (runs|steps|shards)\b/.test(sql)) reads.push(sql);
          }),
          statement,
        ),
    });

    /** What a controller that starts now estimates. */
    const restarted = Effect.gen(function* () {
      const estimates = yield* Estimates.Estimates;

      return {
        step: (yield* estimates.steps("p")).get("test"),
        shard: (yield* estimates.shards("p")).get("shard"),
        memory: (yield* estimates.memory("p")).get("test"),
      };
    }).pipe(Effect.provide(Estimates.layer));

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* history(12);
      yield* sql`update steps set memory_peak = 1000`;
      expect(yield* restarted).toEqual({ step: 8000, shard: 8000, memory: 1000 });
      expect(reads.length).toBeGreaterThan(0);

      // Ten later executions take the places of all those in the window.
      yield* Effect.gen(function* () {
        const estimates = yield* Estimates.Estimates;

        for (let i = 13; i <= 22; i++)
          yield* estimates.stepSettled("p", {
            run_id: `p-${i}`,
            name: "test",
            status: "passed",
            started_at: i * 100_000,
            finished_at: i * 100_000 + 60_000,
            memory_peak: 5000,
          });
      }).pipe(Effect.provide(Estimates.layer));
      reads.length = 0;
      expect(yield* restarted).toEqual({ step: 60_000, shard: 8000, memory: 5000 });
      expect(reads).toEqual([]);
      // Only the windows are kept: ten steps, thirty shards and ten peaks.
      expect(yield* sql`select count(*) as n from executions`).toEqual([{ n: 50 }]);
    }).pipe(Effect.provide(counting));
  });

  it.effect("counts a step that ran again in its run as it ran last, also after a restart", () =>
    Effect.gen(function* () {
      const settle = (
        status: "passed" | "failed",
        started: number,
        finished: number,
        peak: number,
      ) =>
        Effect.flatMap(Estimates.Estimates, (estimates) =>
          estimates.stepSettled("p", {
            run_id: "p-1",
            name: "test",
            status,
            started_at: started,
            finished_at: finished,
            memory_peak: peak,
          }),
        );

      const estimated = Effect.gen(function* () {
        const estimates = yield* Estimates.Estimates;

        return [
          (yield* estimates.steps("p")).get("test"),
          (yield* estimates.memory("p")).get("test"),
        ];
      });

      yield* Effect.gen(function* () {
        yield* settle("failed", 0, 1000, 10);
        yield* settle("passed", 2000, 62_000, 5000);
        // Settled steps are published more than once.
        yield* settle("passed", 2000, 62_000, 5000);
        expect(yield* estimated).toEqual([60_000, 5000]);
      }).pipe(Effect.provide(Estimates.layer));

      expect(yield* estimated.pipe(Effect.provide(Estimates.layer))).toEqual([60_000, 5000]);
    }).pipe(Effect.provide(sqlite)),
  );
});
