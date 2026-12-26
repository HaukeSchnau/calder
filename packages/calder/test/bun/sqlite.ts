// Run by sqlite-thread.test.ts under Bun, whose bun:sqlite and workers vitest's Node lacks: drives the
// controller's SQLite client (Sqlite.ts) and prints what happened.
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Sqlite from "#/controller/Sqlite.ts";

const dir = mkdtempSync(join(tmpdir(), "calder-sqlite-"));

const logged: Array<string> = [];
const logger = Logger.layer([Logger.make(({ message }) => void logged.push(String(message)))]);

const program = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`create table t (id integer primary key, name text not null unique)`;

  // Timer callbacks that ran while one slow statement did.
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);

  const [count] = yield* sql<{
    n: number;
  }>`with recursive c(x) as (select 1 union all select x + 1 from c where x < 3000000)
    select count(*) as n from c`;

  clearInterval(timer);

  const failed = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql`insert into t (id, name) values (1, 'a')`;
        yield* sql`insert into t (id, name) values (2, 'a')`;
      }),
    )
    .pipe(Effect.flip);

  // A statement of another fiber while a transaction is open waits for it, rather than joining it and
  // being rolled back with it.
  const open = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql`insert into t (id, name) values (3, 'b')`;
        yield* Effect.sleep("50 millis");

        return yield* Effect.fail("rolled back");
      }),
    )
    .pipe(Effect.flip, Effect.forkChild);

  yield* Effect.sleep("10 millis");
  yield* sql`insert into t (id, name) values (4, 'c')`;
  yield* Fiber.join(open);

  const rows = yield* sql<{ name: string }>`select name from t order by id`;

  // Statements another fiber runs back to back while this one waits for its own.
  let ran = 0;

  const busy = yield* Effect.forkChild(
    Effect.forEach(
      Array.from({ length: 50 }),
      () => Effect.tap(sql`select 1`, () => Effect.sync(() => ran++)),
      { discard: true },
    ),
  );

  while (ran === 0) yield* Effect.yieldNow;
  const from = ran;
  yield* sql`select 2`;
  const overtaken = ran - from;
  yield* Fiber.join(busy);

  return {
    n: count?.n,
    ticks,
    reason: failed.reason._tag,
    rows: rows.map((r) => r.name),
    overtaken,
  };
});

const result = await Effect.runPromise(
  Effect.scoped(
    program.pipe(
      Effect.provide(
        Layer.merge(Sqlite.layer({ filename: join(dir, "calder.db"), slowAfter: 20 }), logger),
      ),
    ),
  ),
);

rmSync(dir, { recursive: true, force: true });

console.log(JSON.stringify({ ...result, logged }));
