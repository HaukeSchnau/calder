import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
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

/**
 * The last `window` values of each name in a project, summed up by `of`: read once, then kept current as
 * executions finish.
 */
const recent = (
  window: number,
  of: (values: ReadonlyArray<number>) => number,
  read: (project: string) => Effect.Effect<ReadonlyArray<Execution>, SqlError.SqlError>,
) => {
  const projects = new Map<string, Map<string, Array<Execution>>>();

  const add = (byName: Map<string, Array<Execution>>, execution: Execution) => {
    const known = byName.get(execution.name) ?? [];

    if (known.some((e) => e.id === execution.id)) return;
    byName.set(
      execution.name,
      [...known, execution].toSorted((a, b) => b.finishedAt - a.finishedAt).slice(0, window),
    );
  };

  const load = (project: string) =>
    Effect.gen(function* () {
      const loaded = projects.get(project);

      if (loaded !== undefined) return loaded;
      const rows = yield* read(project).pipe(Effect.orDie);
      // Another fiber may have read the project meanwhile and added executions that finished since.
      const raced = projects.get(project);

      if (raced !== undefined) return raced;
      const byName = new Map<string, Array<Execution>>();

      for (const row of rows) add(byName, row);
      projects.set(project, byName);

      return byName;
    });

  return {
    summed: (project: string): Effect.Effect<ReadonlyMap<string, number>> =>
      Effect.map(
        load(project),
        (byName) =>
          new Map(
            [...byName].map(([name, executions]) => [name, of(executions.map((e) => e.value))]),
          ),
      ),
    add: (project: string, execution: Execution) =>
      Effect.map(load(project), (byName) => add(byName, execution)),
  };
};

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
     * The most memory in bytes the build evaluations of the project's last ten measured runs held
     * (`evaluated`), or null for a project none was measured of: what an agent keeps room for when it takes
     * the next one.
     */
    readonly evaluations: (project: string) => Effect.Effect<number | null>;
    /** Counts what a run's build evaluation held at most (JobResult `Evaluated`'s `peak`). */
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

    const steps = recent(
      10,
      median,
      (project) =>
        sql<Execution>`select name, run_id as id, finished_at as finishedAt, ms as value from (
        select steps.name, steps.run_id, steps.finished_at, steps.finished_at - steps.started_at as ms,
          row_number() over (partition by steps.name order by steps.finished_at desc) as n
        from steps join runs on runs.id = steps.run_id
        where runs.project = ${project} and steps.status in ('passed', 'failed') and steps.started_at is not null
      ) where n <= 10`,
    );

    const shards = recent(
      30,
      median,
      (project) =>
        sql<Execution>`select name, id, finished_at as finishedAt, ms as value from (
        select shards.step as name, shards.run_id || '/' || shards.shard as id, shards.finished_at,
          shards.finished_at - shards.started_at as ms,
          row_number() over (partition by shards.step order by shards.finished_at desc) as n
        from shards join runs on runs.id = shards.run_id
        where runs.project = ${project} and shards.status in ('passed', 'failed') and shards.started_at is not null
          and shards.finished_at is not null
      ) where n <= 30`,
    );

    // One sample per job: a sharded step's row holds its largest shard's peak and settles after its
    // shards, so it would outlast the shard it came from in the window. A peak of 0 is a step whose jobs
    // nothing measured, such as one whose shards all ran on agents before workers reported theirs.
    const memory = recent(
      10,
      (peaks) => Math.max(...peaks),
      (project) =>
        sql<Execution>`select name, id, finished_at as finishedAt, peak as value from (
        select name, id, finished_at, peak,
          row_number() over (partition by name order by finished_at desc) as n
        from (
          select steps.name, steps.run_id as id, steps.finished_at, steps.memory_peak as peak
          from steps join runs on runs.id = steps.run_id
          where runs.project = ${project} and steps.status in ('passed', 'failed')
            and steps.memory_peak > 0 and steps.finished_at is not null
            and not exists (select 1 from shards where shards.run_id = steps.run_id and shards.step = steps.name)
          union all
          select shards.step, shards.run_id || '/' || shards.shard, shards.finished_at, shards.memory_peak
          from shards join runs on runs.id = shards.run_id
          where runs.project = ${project} and shards.status in ('passed', 'failed')
            and shards.memory_peak > 0 and shards.finished_at is not null
        )
      ) where n <= 10`,
    );

    return {
      steps: steps.summed,
      shards: shards.summed,
      memory: memory.summed,
      // One row per run, the most its evaluations held.
      evaluations: (project) =>
        sql<{ readonly peak: number | null }>`select max(peak) as peak from (select peak
          from evaluation_peaks where project = ${project} order by finished_at desc limit 10)`.pipe(
          Effect.map(([row]) => row?.peak ?? null),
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
