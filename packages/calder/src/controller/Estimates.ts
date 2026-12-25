import * as Arr from "effect/Array";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Evaluators from "#/Evaluators.ts";
import type { StepRow } from "./Rows.ts";

/** What we assume for a step that never ran: long enough not to jump ahead of known short ones. */
const unknown = 10 * 60_000;

const median = (xs: ReadonlyArray<number>) =>
  [...xs].toSorted((a, b) => a - b)[Math.floor(xs.length / 2)]!;

interface Execution {
  readonly name: string;
  /** Its run, and for a shard its index, so an execution counts once. */
  readonly id: string;
  readonly finishedAt: number;
  /** What it measured: its duration in ms, or the most memory it held in bytes. */
  readonly value: number;
}

/** How many of a project's newest runs its first estimates come from, before `executions` has any. */
const seeds = 100;

/**
 * The last `window` values of each name in a project, summed up by `of`: read once, then kept current as
 * executions finish. Everyone who asks meanwhile waits for the one read, so never ask inside a transaction.
 *
 * They live in `executions` under `measure`, since every step waits for them after a restart. `read` takes
 * them from a project's runs the first time only, 20 runs at a time, since other statements wait while one
 * runs: a step's times lie behind its spec, so each of them is a few cold pages.
 */
const recent = (
  measure: "step" | "shard" | "memory",
  window: number,
  of: (values: ReadonlyArray<number>) => number,
  read: (runs: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<Execution>, SqlError.SqlError>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    /** Whether the execution is news among its name's last `window`. One that ran again counts as it ran last. */
    const add = (byName: Map<string, Array<Execution>>, execution: Execution) => {
      const known = byName.get(execution.name) ?? [];
      const before = known.find((e) => e.id === execution.id);

      if (before !== undefined && before.finishedAt >= execution.finishedAt) return false;

      const last = [...known.filter((e) => e !== before), execution]
        .toSorted((a, b) => b.finishedAt - a.finishedAt)
        .slice(0, window);

      byName.set(execution.name, last);

      return last.includes(execution);
    };

    const keep = (project: string, { name, id, finishedAt, value }: Execution) =>
      sql`insert into executions (project, measure, name, id, finished_at, value)
        values (${project}, ${measure}, ${name}, ${id}, ${finishedAt}, ${value})
        on conflict do update set finished_at = excluded.finished_at, value = excluded.value`;

    const projects = yield* Cache.makeWith(
      (project: string) =>
        Effect.gen(function* () {
          const byName = new Map<string, Array<Execution>>();

          const kept =
            yield* sql<Execution>`select name, id, finished_at as finishedAt, value from executions
            where project = ${project} and measure = ${measure}`;

          for (const row of kept) add(byName, row);

          if (kept.length > 0) return byName;

          const runs = yield* sql<{
            id: string;
          }>`select id from runs where project = ${project} order by created_at desc limit ${seeds}`;

          for (const some of Arr.chunksOf(runs, 20))
            for (const row of yield* read(some.map((r) => r.id))) add(byName, row);

          // Together, so a restart meanwhile leaves none and the next one reads them all.
          yield* sql.withTransaction(
            Effect.forEach([...byName.values()].flat(), (e) => keep(project, e), { discard: true }),
          );

          return byName;
        }).pipe(Effect.orDie),
      {
        capacity: Number.POSITIVE_INFINITY,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? "Infinity" : 0),
      },
    );

    return {
      summed: (project: string): Effect.Effect<ReadonlyMap<string, number>> =>
        Effect.map(
          Cache.get(projects, project),
          (byName) =>
            new Map(
              [...byName].map(([name, executions]) => [name, of(executions.map((e) => e.value))]),
            ),
        ),
      add: (project: string, execution: Execution) =>
        Effect.flatMap(Cache.get(projects, project), (byName) =>
          add(byName, execution)
            ? sql
                .withTransaction(
                  Effect.andThen(
                    keep(project, execution),
                    sql`delete from executions where project = ${project} and measure = ${measure} and name = ${execution.name}
                      and id not in (select id from executions where project = ${project} and measure = ${measure}
                        and name = ${execution.name} order by finished_at desc limit ${window})`,
                  ),
                )
                .pipe(Effect.orDie, Effect.asVoid)
            : Effect.void,
        ),
    };
  });

/** How long steps take, in ms, which orders the queues of slots and shows in the UI. */
export class Estimates extends Context.Service<
  Estimates,
  {
    /** Median duration of each step's last ten finished executions in a project. */
    readonly steps: (project: string) => Effect.Effect<ReadonlyMap<string, number>>;
    /** Median duration of one shard of each sharded step, over its last thirty shards. */
    readonly shards: (project: string) => Effect.Effect<ReadonlyMap<string, number>>;
    /**
     * The most memory in bytes one job of each step held over its last ten measured jobs, a shard's for a
     * sharded step: what an agent keeps room for when it takes another (Agents `reservation`).
     */
    readonly memory: (project: string) => Effect.Effect<ReadonlyMap<string, number>>;
    /**
     * The most memory in bytes one evaluator of the project's last ten measured build evaluations held
     * (`evaluated`), or null for a project none was measured of: what an agent keeps room for, for each
     * evaluator of the next one. At most `Evaluators.memory`, since a new evaluator goes on before one holds
     * more, and since evaluations before compatibility 12 counted all their evaluators together.
     */
    readonly evaluations: (project: string) => Effect.Effect<number | null>;
    /** Counts what one evaluator of a run's build evaluation held at most (JobResult `Evaluated`'s `peak`). */
    readonly evaluated: (
      project: string,
      evaluation: { readonly run: string; readonly finishedAt: number; readonly peak: number },
    ) => Effect.Effect<void>;
    /** Counts a step once it passed or failed. */
    readonly stepSettled: (
      project: string,
      step: Pick<
        StepRow,
        "run_id" | "name" | "status" | "started_at" | "finished_at" | "memory_peak"
      >,
    ) => Effect.Effect<void>;
    /** Counts a shard that passed or failed. */
    readonly shardSettled: (
      project: string,
      shard: {
        readonly run: string;
        readonly step: string;
        readonly index: number;
        readonly startedAt: number;
        readonly finishedAt: number;
        readonly memoryPeak?: number | null;
      },
    ) => Effect.Effect<void>;
  }
>()("calder/controller/Estimates") {}

export const layer = Layer.effect(Estimates)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const steps = yield* recent(
      "step",
      10,
      median,
      (runs) =>
        sql<Execution>`select name, run_id as id, finished_at as finishedAt, finished_at - started_at as value
        from steps where ${sql.in("run_id", runs)} and status in ('passed', 'failed') and started_at is not null`,
    );

    const shards = yield* recent(
      "shard",
      30,
      median,
      (runs) =>
        sql<Execution>`select step as name, run_id || '/' || shard as id, finished_at as finishedAt, finished_at - started_at as value
        from shards where ${sql.in("run_id", runs)} and status in ('passed', 'failed') and started_at is not null
          and finished_at is not null`,
    );

    // One sample per job: a sharded step's row holds its largest shard's peak and settles after its
    // shards, so it would outlast the shard it came from in the window. A peak of 0 is a step whose jobs
    // nothing measured, such as one whose shards all ran on agents before workers reported theirs.
    const memory = yield* recent(
      "memory",
      10,
      (peaks) => Math.max(...peaks),
      (runs) =>
        sql<Execution>`select name, run_id as id, finished_at as finishedAt, memory_peak as value from steps
        where ${sql.in("run_id", runs)} and status in ('passed', 'failed') and memory_peak > 0 and finished_at is not null
          and not exists (select 1 from shards where shards.run_id = steps.run_id and shards.step = steps.name)
        union all
        select step, run_id || '/' || shard, finished_at, memory_peak from shards
        where ${sql.in("run_id", runs)} and status in ('passed', 'failed') and memory_peak > 0 and finished_at is not null`,
    );

    return {
      steps: steps.summed,
      shards: shards.summed,
      memory: memory.summed,
      // One row per run, the most an evaluator of its evaluations held.
      evaluations: (project) =>
        sql<{ readonly peak: number | null }>`select max(peak) as peak from (select peak
          from evaluation_peaks where project = ${project} order by finished_at desc limit 10)`.pipe(
          Effect.map(([row]) =>
            row === undefined || row.peak === null ? null : Math.min(row.peak, Evaluators.memory),
          ),
          Effect.orDie,
        ),
      evaluated: (project, evaluation) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`insert into evaluation_peaks (project, run_id, peak, finished_at)
            values (${project}, ${evaluation.run}, ${evaluation.peak}, ${evaluation.finishedAt})
            on conflict (project, run_id) do update set peak = max(peak, excluded.peak),
              finished_at = excluded.finished_at`;
              yield* sql`delete from evaluation_peaks where project = ${project} and run_id not in (
            select run_id from evaluation_peaks where project = ${project} order by finished_at desc limit 10)`;
            }),
          )
          .pipe(Effect.orDie),
      stepSettled: (project, step) =>
        (step.status === "passed" || step.status === "failed") &&
        step.started_at !== null &&
        step.finished_at !== null
          ? steps
              .add(project, {
                name: step.name,
                id: step.run_id,
                finishedAt: step.finished_at,
                value: step.finished_at - step.started_at,
              })
              .pipe(
                Effect.andThen(
                  step.memory_peak === null || step.memory_peak <= 0
                    ? Effect.void
                    : Effect.gen(function* () {
                        // Its shards counted already (`shardSettled`), and may have left the window.
                        const sharded = yield* sql<{
                          readonly one: number;
                        }>`select 1 as one from shards where run_id = ${step.run_id} and step = ${step.name} limit 1`.pipe(
                          Effect.orDie,
                        );

                        if (sharded.length === 0)
                          yield* memory.add(project, {
                            name: step.name,
                            id: step.run_id,
                            finishedAt: step.finished_at!,
                            value: step.memory_peak!,
                          });
                      }),
                ),
              )
          : Effect.void,
      shardSettled: (project, shard) =>
        shards
          .add(project, {
            name: shard.step,
            id: `${shard.run}/${shard.index}`,
            finishedAt: shard.finishedAt,
            value: shard.finishedAt - shard.startedAt,
          })
          .pipe(
            Effect.andThen(
              shard.memoryPeak === null || shard.memoryPeak === undefined || shard.memoryPeak <= 0
                ? Effect.void
                : memory.add(project, {
                    name: shard.step,
                    id: `${shard.run}/${shard.index}`,
                    finishedAt: shard.finishedAt,
                    value: shard.memoryPeak,
                  }),
            ),
          ),
    };
  }),
);

export const of = (estimates: ReadonlyMap<string, number>, step: string) =>
  estimates.get(step) ?? unknown;
