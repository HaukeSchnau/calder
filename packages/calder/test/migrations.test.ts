import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { fillFileProvenance, migrations } from "#/controller/Db.ts";
import * as Hosts from "#/controller/Hosts.ts";
import * as Rows from "#/controller/Rows.ts";
import { client } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const migrate = (upTo: string) =>
  Migrator.make({})({
    loader: Migrator.fromRecord(
      Object.fromEntries(Object.entries(migrations).filter(([name]) => name <= upTo)),
    ),
    table: "calder_migrations",
  }).pipe(Effect.orDie);

/** Each `table.column` with its type, and `required` if an insert has to name it. */
const columns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{ id: string; is: string }>`select t.name || '.' || c.name as id,
      c.type || iif(c."notnull" and c.dflt_value is null, ' required', '') as "is"
    from pragma_table_list t join pragma_table_info(t.name) c where t.schema = 'main' and t.type = 'table'`;

  return new Map(rows.map((row) => [row.id, row.is]));
});

/** What each migration changed that the version before it uses. */
const changed = Effect.gen(function* () {
  const found: Array<string> = [];
  let before = new Map<string, string>();

  for (const name of Object.keys(migrations)) {
    yield* migrate(name);
    const after = yield* columns;
    const tables = new Set([...before.keys()].map((id) => id.split(".")[0]));

    for (const [id, was] of before)
      if (after.get(id) !== was)
        found.push(`${name}: ${id} was ${was}, is ${after.get(id) ?? "gone"}`);

    for (const [id, is] of after)
      if (!before.has(id) && tables.has(id.split(".")[0]) && is.endsWith("required"))
        found.push(`${name}: ${id} is new and required`);
    before = after;
  }

  return found;
});

describe("migrations", () => {
  // The migrator drops names without a number and runs only migrations numbered above the last one
  // applied (0 on a new database), so an unnumbered migration, or one added below the newest, never runs and
  // nothing says so. A duplicate number stops the controller as it starts.
  it("are numbered and their numbers strictly increase", () => {
    const names = Object.keys(migrations);
    expect(names.filter((name) => !/^\d+_.+$/.test(name))).toEqual([]);

    const numbers = names.map((name) => Number(name.split("_")[0]));
    const outOfOrder = names.filter((_, i) => numbers[i]! <= (numbers[i - 1] ?? 0));
    expect(outOfOrder).toEqual([]);
  });

  // srv-2 goes back to the version before when a new controller doesn't come up, onto the database the new one
  // migrated. So drop, rename or retype only what the version before no longer uses, and then name it here.
  it.effect("only add to what the version before uses", () =>
    Effect.gen(function* () {
      expect(yield* changed).toEqual([
        "0026_run_plans: runs.plan was TEXT, is gone",
        "0049_comment_ids: comments.comment_id was INTEGER required, is TEXT required",
        "0049_comment_ids: shipments.comment_id was INTEGER required, is TEXT required",
      ]);
    }).pipe(
      Effect.provide(
        Layer.effect(SqlClient.SqlClient)(client).pipe(Layer.provide(Reactivity.layer)),
      ),
    ),
  );

  it.effect("0026 moves each run's plan out of runs and keeps it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* migrate("0025_overview_and_sweep_indexes");
      yield* sql`insert into runs (id, project, number, event, sha, commit_title, author, commit_time, trust, status, created_at, trace_id, span_id, plan)
        values ('p-1', 'p', 1, '{}', 'a', 't', 'h', 1, 'trusted', 'passed', 1, 't', 's', '{"steps":[]}'),
          ('p-2', 'p', 2, '{}', 'b', 't', 'h', 2, 'trusted', 'errored', 2, 't', 's', null)`;
      yield* migrate("0026_run_plans");
      expect(yield* Rows.loadPlan("p-1")).toEqual({ steps: [] });
      expect(yield* Rows.loadPlan("p-2")).toBeUndefined();
      const columns = yield* sql<{ name: string }>`select name from pragma_table_info('runs')`;
      expect(columns.map((c) => c.name)).not.toContain("plan");
    }).pipe(
      Effect.provide(
        Layer.effect(SqlClient.SqlClient)(client).pipe(Layer.provide(Reactivity.layer)),
      ),
    ),
  );

  it.effect("0049 keeps each comment's id as text, which the version before can still use", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* migrate("0048_checks");
      yield* sql`insert into comments (project, pr, step, comment_id) values ('p', 7, '', 70)`;
      yield* sql`insert into shipments (project, sha, pr, run_id, comment_id, shipped_run) values ('p', 'a', 7, 'r', 71, null)`;
      yield* migrate("0049_comment_ids");
      yield* sql`insert into comments (project, pr, step, comment_id) values ('p', 8, '', '3n57a62i75622')`;

      const ids = (table: string) =>
        sql.unsafe(
          `select pr, comment_id, cast(comment_id as text) as before from ${table} order by pr`,
        );

      expect(yield* ids("comments")).toEqual([
        { pr: 7, comment_id: "70", before: "70" },
        { pr: 8, comment_id: "3n57a62i75622", before: "3n57a62i75622" },
      ]);
      expect(yield* ids("shipments")).toEqual([{ pr: 7, comment_id: "71", before: "71" }]);
    }).pipe(
      Effect.provide(
        Layer.effect(SqlClient.SqlClient)(client).pipe(Layer.provide(Reactivity.layer)),
      ),
    ),
  );

  it.effect("0028 counts every pull request's closings up to the newest run as handled", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* migrate("0027_counts_and_durations_indexes");
      yield* sql`insert into runs (id, project, number, event, sha, pr, commit_title, author, commit_time, trust, status, created_at, trace_id, span_id)
        values ('p-1', 'p', 1, '{"_tag":"PullRequest"}', 'a', 121, 't', 'h', 1, 'pr', 'passed', 10, 't', 's'),
          ('p-2', 'p', 2, '{"_tag":"PullRequestClosed"}', 'b', 122, 't', 'h', 1, 'trusted', 'passed', 20, 't', 's'),
          ('p-3', 'p', 3, '{"_tag":"Push"}', 'c', null, 't', 'h', 1, 'trusted', 'passed', 30, 't', 's')`;
      yield* migrate("0028_pull_closes");
      expect(yield* sql`select project, pr, settled from pull_closes order by pr`).toEqual([
        { project: "p", pr: 121, settled: 30 },
        { project: "p", pr: 122, settled: 30 },
      ]);
    }).pipe(
      Effect.provide(
        Layer.effect(SqlClient.SqlClient)(client).pipe(Layer.provide(Reactivity.layer)),
      ),
    ),
  );

  it.live("0037 gives results, file results and records the pool of the run that made them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* migrate("0036_wanted_setups");
      yield* sql`insert into projects (name, repo, default_branch, created_at) values ('p', 'o/p', 'main', 1)`;

      const runs = [
        ["p-1", "trusted", 0, { _tag: "Push", branch: "main" }],
        ["p-2", "trusted", 0, { _tag: "Push", branch: "feature" }],
        ["p-3", "pr", 0, { _tag: "PullRequest", number: 1 }],
        ["p-4", "pr", 1, { _tag: "PullRequest", number: 2 }],
        ["p-5", "trusted", 0, { _tag: "Schedule", cron: "0 * * * *" }],
      ] as const;

      for (const [id, trust, fork, event] of runs) {
        yield* sql`insert into runs (id, project, number, event, sha, commit_title, author, commit_time, trust, status, created_at, trace_id, span_id, fork)
          values (${id}, 'p', ${Number(id.slice(2))}, ${JSON.stringify(event)}, ${id}, 't', 'h', 1, ${trust}, 'passed', 1, 't', 's', ${fork})`;
        yield* sql`insert into results (key, run_id, step, trust, value, outputs, created_at, status)
          values (${`k-${id}`}, ${id}, 's', ${trust}, 'null', '{}', 1, 'passed')`;
        yield* sql`insert into file_results (key, project, step, file, run_id, trust, status, duration_ms, created_at)
          values (${`f-${id}`}, 'p', 's', 'a.test.ts', ${id}, ${trust}, 'passed', 1, 1)`;
        yield* sql`insert into run_plans (run_id, plan) values (${id}, '{}')`;
      }

      // Of a run pruned since, which nothing takes.
      yield* sql`insert into file_results (key, project, step, file, run_id, trust, status, duration_ms, created_at)
        values ('f-gone', 'p', 's', 'a.test.ts', 'p-9', 'trusted', 'passed', 1, 1)`;

      yield* sql`insert into evaluations (project, attr, footprint, count, digest, trust, run_id, created_at)
        values ('p', 'a', 1, 1, 'd', 'trusted', 'p-1', 1), ('p', 'b', 1, 1, 'd', 'pr', 'p-3', 1)`;
      yield* migrate("0037_provenance");

      const of = (table: string) =>
        sql
          .unsafe<{ provenance: string }>(`select provenance from ${table} order by rowid`)
          .pipe(Effect.map((rows) => rows.map((r) => r.provenance)));

      const pools = ["default-branch", "trusted", "pr", "fork", "default-branch"];
      expect(yield* of("results")).toEqual(pools);
      // File results get theirs once the controller started.
      expect(yield* of("file_results")).toEqual([...pools, null].map(() => null));
      yield* fillFileProvenance;
      expect(yield* of("file_results")).toEqual([...pools, null]);
      expect(yield* sql`select upto from file_provenance_backfill`).toEqual([]);
      // Whose run ran for the default branch depends on the configuration (Rows `earlierPlan`).
      expect(yield* of("run_plans")).toEqual(pools.map(() => null));
      expect(yield* of("evaluations")).toEqual(["default-branch", "pr"]);
    }).pipe(
      Effect.provide(
        Layer.effect(SqlClient.SqlClient)(client).pipe(Layer.provide(Reactivity.layer)),
      ),
    ),
  );

  it.live("0037's file results get their provenance in chunks, every one of them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* migrate("0036_wanted_setups");
      yield* sql`insert into runs (id, project, number, event, sha, commit_title, author, commit_time, trust, status, created_at, trace_id, span_id)
        values ('p-1', 'p', 1, '{"_tag":"PullRequest","number":1}', 'a', 't', 'h', 1, 'pr', 'passed', 1, 't', 's')`;
      yield* sql`with recursive n(i) as (select 1 union all select i + 1 from n where i < 12001)
        insert into file_results (key, project, step, file, run_id, trust, status, duration_ms, created_at)
        select 'f-' || i, 'p', 's', 'a.test.ts', 'p-1', 'pr', 'passed', 1, 1 from n`;
      yield* migrate("0037_provenance");
      yield* fillFileProvenance;

      expect(
        yield* sql`select provenance, count(*) as n from file_results group by provenance`,
      ).toEqual([{ provenance: "pr", n: 12001 }]);
    }).pipe(
      Effect.provide(
        Layer.effect(SqlClient.SqlClient)(client).pipe(Layer.provide(Reactivity.layer)),
      ),
    ),
  );

  it.live(
    "0037's fill goes on from where a restart left it, and keeps a file result's written since",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* migrate("0036_wanted_setups");
        // Without the project's row, the fill reads a push to main as trusted.
        yield* sql`insert into runs (id, project, number, event, sha, commit_title, author, commit_time, trust, status, created_at, trace_id, span_id)
          values ('p-1', 'p', 1, '{"_tag":"Push","branch":"main"}', 'a', 't', 'h', 1, 'trusted', 'passed', 1, 't', 's')`;
        yield* sql`with recursive n(i) as (select 1 union all select i + 1 from n where i < 10)
          insert into file_results (key, project, step, file, run_id, trust, status, duration_ms, created_at)
          select 'f-' || i, 'p', 's', 'a.test.ts', 'p-1', 'trusted', 'passed', 1, 1 from n`;
        yield* migrate("0037_provenance");

        // A fill that got down to rowid 5 before the controller restarted.
        yield* sql`update file_results set provenance = 'trusted' where rowid > 5`;
        yield* sql`update file_provenance_backfill set upto = 5`;
        // Since then retention pruned rowid 5, and the controller wrote a file result there with its own.
        yield* sql`delete from file_results where rowid = 5`;
        yield* sql`insert into file_results (rowid, key, project, step, file, run_id, trust, status, duration_ms, created_at, provenance)
          values (5, 'f-new', 'p', 's', 'a.test.ts', 'p-1', 'trusted', 'passed', 1, 2, 'default-branch')`;
        yield* fillFileProvenance;

        expect(
          (yield* sql<{
            provenance: string | null;
          }>`select provenance from file_results order by rowid`).map((r) => r.provenance),
        ).toEqual([...Array(4).fill("trusted"), "default-branch", ...Array(5).fill("trusted")]);
        expect(yield* sql`select upto from file_provenance_backfill`).toEqual([]);
      }).pipe(
        Effect.provide(
          Layer.effect(SqlClient.SqlClient)(client).pipe(Layer.provide(Reactivity.layer)),
        ),
      ),
  );

  it.effect("0043 drops the host leases' rows and keeps every other lease's", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* migrate("0042_host_applies");
      yield* sql`insert into lease_steps (project, step, run) values
        ('host:tower', 'fleet/deploy-tower', 2666), ('host:tower', 'infra/drill-tower', 2751),
        ('studienbuch#testflight', 'testflight', 40), ('Host:fleet', 'deploy', 7)`;
      yield* sql`insert into lease_holders (project, job, run, step, fence) values
        ('host:mbp', 'job-1', 2618, 'fleet/deploy-mbp', 1797258994300),
        ('studienbuch#testflight', 'job-2', 40, 'testflight', 3)`;
      yield* migrate("0043_host_generations");

      // A project may be named `Host:fleet`: its lease isn't a host's.
      expect(yield* sql`select project, step, run from lease_steps order by project`).toEqual([
        { project: "Host:fleet", step: "deploy", run: 7 },
        { project: "studienbuch#testflight", step: "testflight", run: 40 },
      ]);
      expect(yield* sql`select project, job from lease_holders`).toEqual([
        { project: "studienbuch#testflight", job: "job-2" },
      ]);
    }).pipe(
      Effect.provide(
        Layer.effect(SqlClient.SqlClient)(client).pipe(Layer.provide(Reactivity.layer)),
      ),
    ),
  );

  it.effect(
    "0044 and 0045 count switches from before them as taken by an agent that keeps no record, on the host",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* migrate("0043_host_generations");
        yield* sql`insert into host_applies (host, kind, generation, system, job, status, started_at)
        values ('tower', 'apply', 1, ${`/nix/store/${"1".repeat(32)}-nixos-system-tower`}, 'job-1', 'applied', 1)`;

        // Deaths from before 0045: two whose agent went, one bare and one naming what the host ran, and one on
        // the host.
        for (const [job, reason] of [
          ["job-2", "the agent lost the worker"],
          [
            "job-3",
            `the agent lost the worker; tower runs /nix/store/${"2".repeat(32)}-nixos-system-tower`,
          ],
          ["job-4", "couldn't be realised from the binary cache"],
        ])
          yield* sql`insert into host_applies (host, kind, generation, system, job, status, reason, started_at)
            values ('tower', 'apply', 1, ${`/nix/store/${"1".repeat(32)}-nixos-system-tower`}, ${job}, 'died',
              ${reason}, 1)`;
        yield* migrate("0045_promotion_drift");

        expect(
          (yield* Hosts.switches("tower")).map((s) => [s.job, s.records, s.agentWent]),
        ).toEqual([
          ["job-4", false, false],
          ["job-3", false, true],
          ["job-2", false, true],
          ["job-1", false, false],
        ]);
      }).pipe(
        Effect.provide(
          Layer.effect(SqlClient.SqlClient)(client).pipe(Layer.provide(Reactivity.layer)),
        ),
      ),
  );
});
