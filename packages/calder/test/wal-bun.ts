// Run by wal.test.ts under Bun, whose bun:sqlite and workers vitest's Node lacks: writes one large
// transaction through the controller's database layer (Db.ts), checkpoints it as Checkpoints.ts does,
// commits once more, and prints the WAL file's size after each.
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Db from "#/controller/Db.ts";
import { config } from "./config.ts";

const dir = mkdtempSync(join(tmpdir(), "calder-wal-"));
const filename = join(dir, "calder.db");
const wal = () => statSync(`${filename}-wal`).size;

const program = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`create table blobs (data blob not null)`;
  yield* sql`with recursive c(x) as (select 1 union all select x + 1 from c where x < 20000)
    insert into blobs select randomblob(4000) from c`;
  const written = wal();

  const checkpointer = new Database(filename);
  checkpointer.run("pragma wal_checkpoint(passive)");
  checkpointer.close();

  yield* sql`insert into blobs values (x'00')`;

  return { written, after: wal() };
});

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

const result = await Effect.runPromise(
  Effect.scoped(
    program.pipe(Effect.provide(Db.layer), Effect.provide([config({ stateDir: dir }), processes])),
  ),
);

rmSync(dir, { recursive: true, force: true });

console.log(JSON.stringify(result));
