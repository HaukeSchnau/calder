import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Semaphore from "effect/Semaphore";
import * as Client from "effect/sql/SqlClient";
import type * as SqlConnection from "effect/sql/SqlConnection";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

export type Request =
  | {
      readonly _tag: "Open";
      readonly id: number;
      readonly filename: string;
      readonly busyTimeout: number;
    }
  | { readonly _tag: "Close"; readonly id: number }
  | {
      readonly _tag: "Run";
      readonly id: number;
      readonly sql: string;
      readonly params: ReadonlyArray<unknown>;
      readonly values: boolean;
      readonly safeIntegers: boolean;
    };

/** A row as bun:sqlite returns it, an object or (for `values`) an array. */
type Row = object;

export type Reply =
  | {
      readonly _tag: "Done";
      readonly id: number;
      readonly rows: ReadonlyArray<unknown>;
      readonly inTransaction: boolean;
    }
  | {
      readonly _tag: "Failed";
      readonly id: number;
      readonly error: {
        readonly name: string | undefined;
        readonly message: string;
        readonly code: unknown;
        readonly errno: unknown;
      };
      readonly inTransaction: boolean;
    };

export interface Options {
  readonly filename: string;
  /** How many ms a statement may take before the log names it, since every other one waits for it. */
  readonly slowAfter?: number;
}

/**
 * `@effect/sql-sqlite-bun`'s client with its one connection on a thread of its own (SqliteWorker.ts), so no
 * statement stops the event loop: on srv-2's busy disk, reads of cold pages stopped it for seconds, and a
 * stop over 5 s drops every agent's and worker's connection (262 drops on 2 Dec).
 *
 * Statements run one at a time, as before, but other fibers now run while one does. A statement outside a
 * transaction holds the connection until it is done, as a transaction does from BEGIN to COMMIT, so none
 * runs inside another fiber's transaction. What a fiber reads, decides and writes across statements
 * needs a transaction now, or a claim taken before it reads (InFlight `claim`).
 */
export const make = (options: Options) =>
  Effect.gen(function* () {
    const slowAfter = options.slowAfter ?? 2_000;
    const worker = new Worker(new URL("./SqliteWorker.ts", import.meta.url).href);
    const pending = new Map<number, (reply: Reply) => void>();
    let next = 0;
    let inTransaction = false;
    let closing = false;

    // Without its database the controller can do nothing, so a thread that dies, with an error or without
    // one, ends it and systemd restarts it; while the client closes, what waits for an answer fails.
    const died = (why: string) => {
      for (const [id, resume] of pending)
        resume({
          _tag: "Failed",
          id,
          error: {
            name: undefined,
            message: `the SQLite thread ${why}`,
            code: undefined,
            errno: undefined,
          },
          inTransaction: false,
        });

      pending.clear();

      if (closing) return;
      console.error(`the SQLite thread ${why}`);
      process.exit(1);
    };

    worker.addEventListener("error", (event) => died(`failed: ${event.message}`));
    worker.addEventListener("close", () => died("ended"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closing = true;
        worker.terminate();
      }),
    );

    worker.addEventListener("message", ({ data: reply }: MessageEvent<Reply>) => {
      inTransaction = reply.inTransaction;
      const resume = pending.get(reply.id);
      pending.delete(reply.id);
      resume?.(reply);
    });

    const send = (request: Request, operation: string) =>
      Effect.callback<ReadonlyArray<Row>, SqlError.SqlError>((resume) => {
        if (closing && request._tag !== "Close")
          return resume(
            Effect.fail(
              SqlError.SqlError.make({
                reason: SqlError.classifySqliteError(new Error("the database is closing"), {
                  message: "Failed to execute statement",
                  operation,
                }),
              }),
            ),
          );

        pending.set(request.id, (reply) =>
          resume(
            reply._tag === "Done"
              ? Effect.succeed(reply.rows as ReadonlyArray<Row>)
              : Effect.fail(
                  SqlError.SqlError.make({
                    reason: SqlError.classifySqliteError(
                      Object.assign(new Error(reply.error.message), reply.error),
                      { message: "Failed to execute statement", operation },
                    ),
                  }),
                ),
          ),
        );
        worker.postMessage(request);
      });

    yield* send(
      { _tag: "Open", id: next++, filename: options.filename, busyTimeout: 5_000 },
      "open",
    ).pipe(Effect.orDie);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => (closing = true)).pipe(
        Effect.andThen(send({ _tag: "Close", id: next++ }, "close")),
        Effect.ignore,
      ),
    );

    // Once posted, a statement runs whatever its fiber does meanwhile, so the fiber waits for its answer:
    // one interrupted in between would skip what follows a write that happened.
    const run = <A = Row>(sql: string, params: ReadonlyArray<unknown> = [], values = false) =>
      Effect.withFiber<ReadonlyArray<A>, SqlError.SqlError>((fiber) => {
        const asked = Date.now();

        return (
          send(
            {
              _tag: "Run",
              id: next++,
              sql,
              params,
              values,
              safeIntegers: Context.get(fiber.context, Client.SafeIntegers),
            },
            values ? "executeValues" : "execute",
          ) as Effect.Effect<ReadonlyArray<A>, SqlError.SqlError>
        ).pipe(
          Effect.tap(() => {
            const took = Date.now() - asked;

            // Its text has placeholders for its values, so none of them reaches the log.
            return took < slowAfter
              ? Effect.void
              : Effect.logWarning(
                  `a statement held the database for ${took} ms: ${sql.replace(/\s+/g, " ").trim().slice(0, 300)}`,
                );
          }),
        );
      }).pipe(Effect.uninterruptible);

    const connection: SqlConnection.Connection = {
      execute: (sql, params, transformRows) =>
        transformRows ? Effect.map(run(sql, params), transformRows) : run(sql, params),
      executeRaw: (sql, params) => run(sql, params),
      executeValues: (sql, params) => run<ReadonlyArray<unknown>>(sql, params, true),
      executeValuesUnprepared: (sql, params) => run<ReadonlyArray<unknown>>(sql, params, true),
      executeUnprepared: (sql, params, transformRows) =>
        transformRows ? Effect.map(run(sql, params), transformRows) : run(sql, params),
      executeStream: () => Stream.die("executeStream not implemented"),
    };

    const { onCommitFailure, transactionAcquirer: acquirer } = Client.makeSqliteAcquirers({
      connection: Effect.succeed(connection),
      semaphore: yield* Semaphore.make(1),
      isTransaction: () => inTransaction,
    });

    // A released semaphore only schedules who waits for it, so a fiber that ran statements back to back took
    // the connection again before anyone else, until its last one. The yield lets who waits go first.
    const transactionAcquirer = Effect.andThen(Effect.yieldNow, acquirer);

    return yield* Client.make({
      // A statement holds the connection for its scope, which ends with it, as a transaction holds it from
      // BEGIN to COMMIT.
      acquirer: transactionAcquirer,
      compiler: Statement.makeCompilerSqlite(),
      transactionAcquirer,
      onCommitFailure,
      releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
      beginTransaction: "BEGIN IMMEDIATE",
      spanAttributes: [["db.system.name", "sqlite"]],
    });
  });

export const layer = (options: Options): Layer.Layer<Client.SqlClient> =>
  Layer.effect(Client.SqlClient)(make(options)).pipe(Layer.provide(Reactivity.layer));
