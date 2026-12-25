import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { prune, thinNext } from "#/controller/Db.ts";
import * as Rows from "#/controller/Rows.ts";
import { insertRun, insertStep, layer, layerWith } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const day = 86_400_000;

/** Thirty days of retention on day 100: runs that finished before day 70 are past it. */
const pruned = prune(30, 100 * day);

const result = (runId: string, key: string, at: number, status = "passed") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`insert into results (key, run_id, step, trust, value, outputs, created_at, status)
      values (${key}, ${runId}, 'test', 'trusted', 'null', '{}', ${at}, ${status})`;
  });

const fileResult = (runId: string, key: string, status: string, at: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`insert into file_results (key, project, step, file, run_id, trust, status, duration_ms, created_at)
      values (${key}, ${runId.split("-")[0]}, 'test', ${key}, ${runId}, 'trusted', ${status}, 1, ${at})`;
  });

/** What is left of a run: its plan, steps and results, or nothing. */
const left = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const run = yield* sql<{
      plan: string | null;
    }>`select run_plans.plan from runs left join run_plans on run_plans.run_id = runs.id
      where runs.id = ${runId}`;

    if (run[0] === undefined) {
      const plans = yield* sql`select 1 from run_plans where run_id = ${runId}`;

      return plans.length === 0 ? null : "a plan without its run";
    }

    const count = (table: string) =>
      Effect.map(
        sql<{ n: number }>`select count(*) as n from ${sql(table)} where run_id = ${runId}`,
        (rows) => rows[0]!.n,
      );

    const results = yield* sql<{
      key: string;
    }>`select key from results where run_id = ${runId} order by key`;

    const files = yield* sql<{
      key: string;
    }>`select key from file_results where run_id = ${runId} order by key`;

    return {
      plan: run[0].plan !== null,
      steps: yield* count("steps"),
      tests: yield* count("tests"),
      results: [...results, ...files].map((r) => r.key),
    };
  });

describe("prune", () => {
  it.effect(
    "drops what steps were estimated by once it is past the window, such as a step that is gone",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        for (const [name, at] of [
          ["gone", 69],
          ["test", 71],
        ] as const)
          yield* sql`insert into executions (project, measure, name, id, finished_at, value)
          values ('p', 'memory', ${name}, 'p-1', ${at * day}, 1)`;
        yield* pruned;
        expect(yield* sql`select name from executions`).toEqual([{ name: "test" }]);
      }).pipe(Effect.provide(layer)),
  );

  it.live(
    "deletes runs past the window with their steps and tests, and keeps the ones inside it",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        for (const [id, at] of [
          ["p-1", 1],
          ["p-2", 80],
        ] as const) {
          yield* insertRun(id, { at: at * day });
          yield* insertStep(id, "test");
          yield* sql`insert into tests (run_id, project, step, suite, name, status, duration_ms, created_at)
          values (${id}, 'p', 'test', 'suite', 'works', 'passed', 1, ${at * day})`;
        }

        expect(yield* pruned).toEqual({ deleted: 1, trimmed: 0 });
        expect(yield* left("p-1")).toBeNull();
        expect(yield* sql`select * from steps where run_id = 'p-1'`).toEqual([]);
        expect(yield* sql`select * from tests where run_id = 'p-1'`).toEqual([]);
        expect(yield* left("p-2")).toEqual({ plan: true, steps: 1, tests: 1, results: [] });
      }).pipe(Effect.provide(layer)),
  );

  it.live(
    "keeps the newest result of each key and outcome, and the row of the run that holds it",
    () =>
      Effect.gen(function* () {
        yield* insertRun("p-1", { at: 1 * day });
        yield* insertStep("p-1", "test");
        yield* result("p-1", "superseded", 1 * day);
        yield* result("p-1", "newest", 1 * day);
        yield* fileResult("p-1", "file-superseded", "passed", 1 * day);
        yield* fileResult("p-1", "file-failed", "failed", 1 * day);
        yield* fileResult("p-1", "file-newest-passing", "passed", 1 * day);
        yield* insertRun("p-2", { at: 2 * day });
        yield* result("p-2", "superseded", 2 * day);
        yield* result("p-2", "newest", 2 * day, "failed");
        yield* fileResult("p-2", "file-superseded", "flaky", 2 * day);
        yield* fileResult("p-2", "file-newest-passing", "failed", 2 * day);
        yield* insertRun("p-3", { at: 80 * day });
        expect(yield* pruned).toEqual({ deleted: 0, trimmed: 2 });
        expect(yield* left("p-1")).toEqual({
          plan: false,
          steps: 0,
          tests: 0,
          results: ["newest", "file-newest-passing"],
        });
        expect(yield* left("p-2")).toEqual({
          plan: false,
          steps: 0,
          tests: 0,
          results: ["newest", "superseded", "file-superseded"],
        });
      }).pipe(Effect.provide(layer)),
  );

  it.live("keeps a result that a run inside the window reused", () =>
    Effect.gen(function* () {
      yield* insertRun("p-1", { at: 1 * day });
      yield* result("p-1", "key", 1 * day);
      yield* insertRun("p-2", { at: 2 * day });
      yield* result("p-2", "key", 2 * day);
      yield* insertRun("p-3", { at: 80 * day });
      yield* insertStep("p-3", "test", { status: "reused", reusedFrom: "p-1" });
      yield* pruned;
      expect(yield* left("p-1")).toEqual({ plan: false, steps: 0, tests: 0, results: ["key"] });
    }).pipe(Effect.provide(layer)),
  );

  it.live(
    "keeps the row of the newest run of each pull request, which the catch-up looks for",
    () =>
      Effect.gen(function* () {
        const event = '{"_tag":"PullRequest","number":5,"base":"main","head":"feature"}';
        yield* insertRun("p-1", { at: 1 * day, event });
        yield* insertRun("p-2", { at: 2 * day, event });
        yield* insertRun("p-3", { at: 80 * day });
        expect(yield* pruned).toEqual({ deleted: 1, trimmed: 1 });
        expect(yield* left("p-1")).toBeNull();
        expect(yield* left("p-2")).toEqual({ plan: false, steps: 0, tests: 0, results: [] });
      }).pipe(Effect.provide(layer)),
  );

  it.live("keeps the row of the newest run of each schedule, which the scheduler looks for", () =>
    Effect.gen(function* () {
      const event = '{"_tag":"Schedule","cron":"0 4 1 * *"}';
      yield* insertRun("p-1", { at: 1 * day, event });
      yield* insertRun("p-2", { at: 2 * day, event });
      yield* insertRun("p-3", { at: 80 * day });
      expect(yield* pruned).toEqual({ deleted: 1, trimmed: 1 });
      expect(yield* left("p-1")).toBeNull();
      expect(yield* left("p-2")).toEqual({ plan: false, steps: 0, tests: 0, results: [] });
    }).pipe(Effect.provide(layer)),
  );

  it.live("keeps each project's newest planned run whole", () =>
    Effect.gen(function* () {
      yield* insertRun("q-1", { at: 1 * day });
      yield* insertStep("q-1", "test");
      expect(yield* pruned).toEqual({ deleted: 0, trimmed: 0 });
      expect(yield* left("q-1")).toEqual({ plan: true, steps: 1, tests: 0, results: [] });
    }).pipe(Effect.provide(layer)),
  );

  it.live("reads nothing again of the runs an earlier prune kept", () => {
    let statements = 0;

    const counting = layerWith({
      around: (_, statement) =>
        Effect.suspend(() => {
          statements++;

          return statement;
        }),
    });

    return Effect.gen(function* () {
      for (let n = 1; n <= 5; n++) {
        yield* insertRun(`p-${n}`, { at: n * day });
        yield* fileResult(`p-${n}`, `file-${n}`, "passed", n * day);
      }

      yield* insertRun("p-6", { at: 80 * day });
      expect(yield* pruned).toEqual({ deleted: 0, trimmed: 5 });
      statements = 0;
      expect(yield* pruned).toEqual({ deleted: 0, trimmed: 0 });
      // The one that finds what to prune, and the one that drops old executions.
      expect(statements).toBe(2);
    }).pipe(Effect.provide(counting));
  });

  describe("deletes a run an earlier prune kept", () => {
    it.live("once a newer result of its key arrives", () =>
      Effect.gen(function* () {
        for (const [id, key] of [
          ["p-1", "a"],
          ["p-2", "b"],
        ] as const) {
          yield* insertRun(id, { at: 1 * day });
          yield* result(id, key, 1 * day);
          yield* fileResult(id, `file-${key}`, "passed", 1 * day);
        }

        yield* insertRun("p-3", { at: 80 * day });
        expect(yield* pruned).toEqual({ deleted: 0, trimmed: 2 });
        yield* result("p-3", "a", 80 * day);
        yield* fileResult("p-3", "file-a", "failed", 80 * day);
        expect(yield* pruned).toEqual({ deleted: 0, trimmed: 0 });
        expect(yield* left("p-1")).toMatchObject({ results: ["file-a"] });
        yield* fileResult("p-3", "file-a", "passed", 81 * day);
        expect(yield* pruned).toEqual({ deleted: 1, trimmed: 0 });
        expect(yield* left("p-1")).toBeNull();
        expect(yield* left("p-2")).toMatchObject({ results: ["b", "file-b"] });
      }).pipe(Effect.provide(layer)),
    );

    it.live("once a newer run of its event starts", () =>
      Effect.gen(function* () {
        const event = '{"_tag":"PullRequest","number":5,"base":"main","head":"feature"}';
        yield* insertRun("p-1", { at: 1 * day, event });
        yield* insertRun("p-2", { at: 80 * day });
        expect(yield* pruned).toEqual({ deleted: 0, trimmed: 1 });
        yield* insertRun("p-3", { at: 81 * day, event });
        expect(yield* pruned).toEqual({ deleted: 1, trimmed: 0 });
        expect(yield* left("p-1")).toBeNull();
      }).pipe(Effect.provide(layer)),
    );

    it.live("once the run that reused it leaves the window", () =>
      Effect.gen(function* () {
        yield* insertRun("p-1", { at: 1 * day });
        yield* result("p-1", "key", 1 * day);
        yield* insertRun("p-2", { at: 80 * day });
        yield* insertStep("p-2", "test", { status: "reused", reusedFrom: "p-1" });
        yield* insertRun("p-3", { at: 82 * day });
        yield* result("p-3", "key", 82 * day);
        yield* insertRun("p-4", { at: 83 * day });
        expect(yield* pruned).toEqual({ deleted: 0, trimmed: 1 });
        expect(yield* left("p-1")).toMatchObject({ results: ["key"] });
        // Day 111, whose window starts on day 81.
        expect(yield* prune(30, 111 * day)).toEqual({ deleted: 2, trimmed: 0 });
        expect(yield* left("p-1")).toBeNull();
      }).pipe(Effect.provide(layer)),
    );
  });

  it.live("keeps a result when only another project has a newer one with its key", () =>
    Effect.gen(function* () {
      yield* insertRun("p-1", { at: 1 * day });
      yield* result("p-1", "key", 1 * day);
      yield* fileResult("p-1", "file", "passed", 1 * day);
      yield* insertRun("q-1", { at: 80 * day });
      yield* result("q-1", "key", 80 * day);
      yield* fileResult("q-1", "file", "passed", 80 * day);
      yield* insertRun("p-2", { at: 81 * day });
      yield* pruned;
      expect(yield* left("p-1")).toMatchObject({ results: ["key", "file"] });
    }).pipe(Effect.provide(layer)),
  );

  it.live("looks at a run again whose result was superseded while it was pruned", () => {
    const looked = Deferred.makeUnsafe<void>();

    const watched = layerWith({
      around: (sql, statement) =>
        sql.startsWith("delete from file_results")
          ? Effect.tap(statement, () => Deferred.succeed(looked, undefined))
          : statement,
    });

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* insertRun("p-1", { at: 1 * day });
      yield* insertRun("p-2", { at: 80 * day });

      // Enough for several statements, the first of which finds `file-0` the newest.
      for (let n = 0; n < 250; n++) yield* fileResult("p-1", `file-${n}`, "passed", day);

      const holding = sql`select run_id from file_results where key = 'file-0' order by run_id`;
      const pruning = yield* Effect.forkChild(pruned);
      yield* Deferred.await(looked);
      yield* fileResult("p-2", "file-0", "passed", 80 * day);
      yield* Fiber.join(pruning);
      expect(yield* holding).toEqual([{ run_id: "p-1" }, { run_id: "p-2" }]);
      yield* pruned;
      expect(yield* holding).toEqual([{ run_id: "p-2" }]);
    }).pipe(Effect.provide(watched));
  });
});

describe("the lists of files in a run's steps", () => {
  const spec = (name: string, more: object = {}) =>
    JSON.stringify({
      name,
      kind: "task",
      needs: [],
      task: { keyBase: name, inputs: [`${name}/src`], each: [{ file: "a", key: "k" }], ...more },
    });

  /** A run that finished on day `at` with the steps `specs`, planned as `planned`. */
  const ended = (id: string, at: number, specs: ReadonlyArray<string>, planned = specs) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* insertRun(id, { at: at * day });
      yield* sql`insert into run_plans (run_id, plan) values (${id}, ${`{"steps":[${planned.join(",")}]}`})
        on conflict do update set plan = excluded.plan`;

      for (const s of specs) {
        yield* insertStep(id, JSON.parse(s).name);
        yield* sql`update steps set spec = ${s}, kind = 'task' where run_id = ${id} and name = ${JSON.parse(s).name}`;
      }
    });

  const kept = (id: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      return (yield* sql<{
        spec: string;
      }>`select spec from steps where run_id = ${id} order by name`).map((r) => r.spec);
    });

  it.effect("go a day after it ended, the newest run first, where its plan has the same", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ended("p-1", 10, [spec("a")]);
      yield* ended("p-2", 20, [spec("a"), spec("b")], [spec("a"), spec("b", { keyBase: "other" })]);
      yield* ended("p-3", 29.5, [spec("a")]);
      yield* ended("p-4", 15, [spec("a")]);
      yield* sql`update runs set status = 'running', finished_at = null where id = 'p-4'`;
      const slim = JSON.stringify({ name: "a", kind: "task", needs: [], task: { keyBase: "a" } });

      expect(yield* thinNext(30 * day)).toBe(true);
      expect(yield* kept("p-2")).toEqual([slim, spec("b")]);
      expect(yield* kept("p-1")).toEqual([spec("a")]);
      expect(yield* thinNext(30 * day)).toBe(true);
      expect(yield* kept("p-1")).toEqual([slim]);
      // One ended half a day ago, and one still runs.
      expect(yield* thinNext(30 * day)).toBe(false);
      expect(yield* kept("p-3")).toEqual([spec("a")]);
      expect(yield* kept("p-4")).toEqual([spec("a")]);

      yield* Rows.thicken("p-2");
      expect(yield* kept("p-2")).toEqual([spec("a"), spec("b")]);
      // It may end and be thinned again.
      expect(yield* thinNext(30 * day)).toBe(true);
      expect(yield* kept("p-2")).toEqual([slim, spec("b")]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("stay where the plan can't be read, which holds up no run before it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      for (const [i, plan] of ["{broken", "{}", null].entries()) {
        yield* ended(`p-${i + 2}`, 20 - i, [spec("a")]);

        yield* plan === null
          ? sql`delete from run_plans where run_id = ${`p-${i + 2}`}`
          : sql`update run_plans set plan = ${plan} where run_id = ${`p-${i + 2}`}`;
      }

      yield* ended("p-1", 10, [spec("a")]);

      for (let i = 0; i < 4; i++) expect(yield* thinNext(30 * day)).toBe(true);
      expect(yield* thinNext(30 * day)).toBe(false);

      for (const id of ["p-2", "p-3", "p-4"]) expect(yield* kept(id)).toEqual([spec("a")]);
      expect(yield* kept("p-1")).not.toEqual([spec("a")]);
      // It can still run again.
      yield* Rows.thicken("p-2");
      expect(yield* kept("p-2")).toEqual([spec("a")]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("go later when the database didn't answer", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ended("p-1", 10, [spec("a")]);
      yield* sql`alter table run_plans rename to away`;
      expect(yield* Effect.exit(thinNext(30 * day))).toMatchObject({ _tag: "Failure" });
      yield* sql`alter table away rename to run_plans`;
      expect(yield* thinNext(30 * day)).toBe(true);
      expect(yield* kept("p-1")).not.toEqual([spec("a")]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("stay in a run that ran again and ended since it was picked", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ended("p-1", 10, [spec("a")]);
      yield* sql`update runs set finished_at = ${29.5 * day} where id = 'p-1'`;
      yield* Rows.thin("p-1", 10 * day);
      expect(yield* kept("p-1")).toEqual([spec("a")]);
      expect(yield* thinNext(30 * day)).toBe(false);
      expect(yield* thinNext(31 * day)).toBe(true);
    }).pipe(Effect.provide(layer)),
  );
});
