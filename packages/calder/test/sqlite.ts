import { Calder } from "@calder-ci/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { migrations } from "#/controller/Db.ts";
import * as Values from "#/Values.ts";

/**
 * A fresh in-memory database without a schema. Vitest runs on Node, so this goes through node:sqlite where
 * the controller uses bun:sqlite; test files mock `@effect/sql-sqlite-bun` away.
 */
export const client = Effect.gen(function* () {
  const db = new DatabaseSync(":memory:");
  yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));

  return yield* clientOf(db);
});

export type Rows = ReadonlyArray<Record<string, unknown>>;

/**
 * A client of `db`, which its caller owns. `around` runs each statement, such as to refuse or slow it
 * (faults.ts). With `yields`, other fibers run before each statement and each transaction, as they do while
 * the controller's SQLite thread runs one, and a statement outside a transaction holds the connection
 * until it is done, as a transaction does (Sqlite.ts).
 */
export const clientOf = (
  db: DatabaseSync,
  options: {
    readonly around?: (
      sql: string,
      statement: Effect.Effect<Rows, SqlError.SqlError>,
    ) => Effect.Effect<Rows, SqlError.SqlError>;
    readonly yields?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const all = (sql: string, params: ReadonlyArray<unknown>) => {
      const statement = Effect.try({
        try: () => db.prepare(sql).all(...(params as ReadonlyArray<SQLInputValue>)) as Rows,
        catch: (cause) =>
          SqlError.SqlError.make({
            reason: SqlError.classifySqliteError(cause, { message: sql, operation: "execute" }),
          }),
      });

      return options.around === undefined ? statement : options.around(sql, statement);
    };

    const values = (sql: string, params: ReadonlyArray<unknown>) =>
      Effect.map(all(sql, params), (rows) => rows.map(Object.values));

    const execute = (
      sql: string,
      params: ReadonlyArray<unknown>,
      transform?: <A extends object>(rows: ReadonlyArray<A>) => ReadonlyArray<A>,
    ) => (transform === undefined ? all(sql, params) : Effect.map(all(sql, params), transform));

    const connection = {
      execute,
      executeRaw: all,
      executeUnprepared: execute,
      executeValues: values,
      executeValuesUnprepared: values,
      executeStream: () => Stream.die("not supported"),
    };

    const semaphore = yield* Semaphore.make(1);
    const held = <A, E>(effect: Effect.Effect<A, E>) => semaphore.withPermits(1)(effect);

    const alone = {
      execute: (...args: Parameters<typeof execute>) => held(execute(...args)),
      executeRaw: (sql: string, params: ReadonlyArray<unknown>) => held(all(sql, params)),
      executeUnprepared: (...args: Parameters<typeof execute>) => held(execute(...args)),
      executeValues: (sql: string, params: ReadonlyArray<unknown>) => held(values(sql, params)),
      executeValuesUnprepared: (sql: string, params: ReadonlyArray<unknown>) =>
        held(values(sql, params)),
      executeStream: connection.executeStream,
    };

    const { acquirer, transactionAcquirer, onCommitFailure } = SqlClient.makeSqliteAcquirers({
      connection: Effect.succeed(connection),
      semaphore,
      isTransaction: () => db.isTransaction,
    });

    // A statement that `around` may hold keeps the connection meanwhile, as one that yields does.
    const holds = options.yields === true || options.around !== undefined;

    return yield* SqlClient.make({
      acquirer: Effect.andThen(
        options.yields === true ? Effect.yieldNow : Effect.void,
        holds ? Effect.as(acquirer, alone) : acquirer,
      ),
      transactionAcquirer:
        options.yields === true
          ? Effect.andThen(Effect.yieldNow, transactionAcquirer)
          : transactionAcquirer,
      onCommitFailure,
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [],
      releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
    });
  });

/** A fresh in-memory database with the controller's schema, whose statements run through `options`. */
export const layerWith = (options: Parameters<typeof clientOf>[1]) =>
  Layer.effect(SqlClient.SqlClient)(
    Effect.gen(function* () {
      const db = new DatabaseSync(":memory:");
      yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
      const sql = yield* clientOf(db, options);
      yield* Migrator.make({})({
        loader: Migrator.fromRecord(migrations),
        table: "calder_migrations",
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

      return sql;
    }),
  ).pipe(Layer.provide(Reactivity.layer));

/** A fresh in-memory database with the controller's schema. */
export const layer = layerWith({});

/** A finished run `<project>-<number>` of a push to main, created and finished `at`. */
export const insertRun = (
  id: string,
  options: {
    readonly at: number;
    readonly event?: string;
    readonly branch?: string;
    readonly status?: string;
    readonly trust?: string;
    readonly sha?: string;
    readonly planned?: boolean;
    readonly error?: string;
  },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const project = id.slice(0, id.lastIndexOf("-"));
    const event = options.event ?? '{"_tag":"Push","branch":"main"}';
    yield* sql`insert into runs (id, project, number, event, sha, branch, pr, commit_title, author, commit_time, trust, status, created_at,
        finished_at, trace_id, span_id, planned_at, error)
      values (${id}, ${project}, ${Number(id.slice(id.lastIndexOf("-") + 1))}, ${event},
        ${options.sha ?? id}, ${options.branch ?? null}, json_extract(${event}, '$.number'), 'title', 'hauke', ${options.at}, ${options.trust ?? "trusted"}, ${options.status ?? "passed"},
        ${options.at}, ${options.at}, 't', 's', ${options.planned === true ? options.at : null}, ${options.error ?? null})`;
    yield* sql`insert into run_plans (run_id, plan) values (${id}, '{}')`;
  });

export const insertStep = (
  runId: string,
  name: string,
  options: {
    readonly status?: string;
    readonly started?: number;
    readonly finished?: number;
    readonly key?: string;
    readonly reusedFrom?: string;
    readonly error?: string;
    /** On a deploy's critical path (Rows.criticalPath). */
    readonly critical?: boolean;
    /** The task's `noRetryCode`, in its plan. */
    readonly noRetryCode?: number;
    /** The exit code it failed with, journaled as the worker reports a task's failure. */
    readonly exitCode?: number;
    /** Its failure's tag, such as a host deploy's `DeployFailed`. */
    readonly errorTag?: string;
    /** A deploy of this host (`Deploy.host`). */
    readonly deploys?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const spec = {
      ...(options.critical === true ? { critical: true } : {}),
      ...(options.noRetryCode === undefined ? {} : { task: { noRetryCode: options.noRetryCode } }),
      ...(options.deploys === undefined
        ? {}
        : { deploy: { host: options.deploys, system: "system", probes: [] } }),
    };

    const error =
      options.exitCode === undefined
        ? null
        : JSON.stringify(
            Values.encode(Calder.TaskFailed.make({ exitCode: options.exitCode, failures: [] })),
          );

    yield* sql`insert into steps (run_id, name, kind, status, spec, position, span_id, started_at, finished_at, key, reused_from, error_message, error_json, error_tag)
      values (${runId}, ${name}, 'task', ${options.status ?? "passed"}, ${JSON.stringify(spec)}, 0, 's', ${options.started ?? null},
        ${options.finished ?? null}, ${options.key ?? null}, ${options.reusedFrom ?? null}, ${options.error ?? null}, ${error}, ${options.errorTag ?? null})`;
  });
