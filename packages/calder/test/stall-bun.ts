// Run by stall.test.ts under Bun, whose bun:sqlite the controller uses and vitest's Node lacks: drives one
// run of 300 steps through the controller (faults.ts `simulate`), over a database on disk that holds 10
// earlier runs of the same size, through the controller's own SQLite client, and prints how the event
// loop fared meanwhile. The arguments are the directory to keep the database in, and how many derivations
// each plan evaluated: 7,200 make a plan of 1.4 MB, as srv-2's largest were on 2 Dec.
import { SqliteMigrator } from "@effect/sql-sqlite-bun";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { join } from "node:path";
import { migrations } from "#/controller/Db.ts";
import * as Sqlite from "#/controller/Sqlite.ts";
import type { PlanSpec } from "#/Protocol.ts";
import { sha, simulate, task } from "./faults.ts";

const file = join(process.argv[2]!, "calder.db");
const derivations = Number(process.argv[3] ?? 7200);
const earlier = 10;

const steps = Array.from({ length: 300 }, (_, i) =>
  task(`step-${i}`, { needs: i === 0 ? [] : [`step-${i - 1}`] }),
);

const plan: Partial<PlanSpec> = {
  derivations: Object.fromEntries(
    Array.from({ length: derivations }, (_, i) => [
      `packages.x86_64-linux.attr-${i}`,
      {
        drv: `/nix/store/${String(i).padStart(32, "b")}-attr-${i}.drv`,
        out: `/nix/store/${String(i).padStart(32, "c")}-attr-${i}`,
        system: "x86_64-linux",
      },
    ]),
  ),
};

const blob = JSON.stringify({
  version: 1,
  app: null,
  trust: "trusted",
  reuse: "all",
  schedules: [],
  steps,
  ...plan,
});

/** Earlier runs of the same project, each with its plan and its steps. */
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  for (let r = 1; r <= earlier; r++)
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`insert into runs (id, project, number, event, sha, branch, commit_title, author, commit_time, trust, status,
            created_at, started_at, finished_at, trace_id, span_id)
          values (${`app-${r}`}, 'app', ${r}, '{"_tag":"Push","branch":"main"}', ${sha}, 'main', 'title', 'hauke', ${r},
            'trusted', 'passed', ${r}, ${r}, ${r + 1}, 't', 's')`;
        yield* sql`insert into run_plans (run_id, plan) values (${`app-${r}`}, ${blob})`;

        for (const [position, s] of steps.entries())
          yield* sql`insert into steps (run_id, name, kind, status, spec, position, span_id)
            values (${`app-${r}`}, ${s.name}, ${s.kind}, 'passed', ${JSON.stringify(s)}, ${position}, 's')`;
      }),
    );
});

// With the pragmas the controller sets (Db.ts): a commit neither syncs the disk nor checkpoints.
const client = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`pragma synchronous = normal`;
    yield* sql`pragma wal_autocheckpoint = 0`;
  }),
).pipe(Layer.provideMerge(Sqlite.layer({ filename: file })), Layer.orDie);

await Effect.runPromise(
  seed.pipe(
    Effect.provide(
      SqliteMigrator.layer({
        loader: SqliteMigrator.fromRecord(migrations),
        table: "calder_migrations",
      }).pipe(Layer.provideMerge(client)),
    ),
  ),
);

let last = 0;
let longest = 0;
let busy = 0;
let timer: ReturnType<typeof setInterval> | undefined;

const outcome = await Effect.runPromise(
  simulate({
    runs: [{ id: `app-${earlier + 1}`, event: { _tag: "Push", branch: "main" }, steps, plan }],
    database: { file, client },
    duration: () => 0,
    patience: 60_000,
    // How long the event loop went without running a 1 ms timer at most, and beyond that in all, from
    // when the controller starts.
    onStart: () => {
      last = performance.now();

      timer = setInterval(() => {
        const now = performance.now();
        longest = Math.max(longest, now - last);
        busy += Math.max(0, now - last - 1);
        last = now;
      }, 1);
    },
  }),
);

clearInterval(timer);

console.log(
  JSON.stringify({
    planBytes: blob.length,
    status: outcome.runs.get(`app-${earlier + 1}`),
    longest: Math.round(longest),
    busy: Math.round(busy),
  }),
);
