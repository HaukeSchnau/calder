import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as TestClock from "effect/testing/TestClock";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { fillFileProvenance, migrations } from "#/controller/Db.ts";
import * as Hosts from "#/controller/Hosts.ts";
import * as Landing from "#/controller/Landing.ts";
import * as Rows from "#/controller/Rows.ts";
import { client, insertRun, insertStep } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const migrate = (upTo: string) =>
  Migrator.make({})({
    loader: Migrator.fromRecord(
      Object.fromEntries(Object.entries(migrations).filter(([name]) => name <= upTo)),
    ),
    table: "calder_migrations",
  }).pipe(Effect.orDie);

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

  it.effect("0054 and each start after it fill in what a controller from before it left out", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* migrate("0053_pipeline_closes");

      for (const number of [1, 2, 3, 4])
        yield* insertRun(`app-${number}`, { at: number, branch: "main" });
      yield* insertRun("app-5", { at: 5, branch: "main", sha: "app-1" });
      yield* insertRun("app-6", {
        at: 6,
        branch: "main",
        event: '{"_tag":"Manual","branch":"main"}',
      });
      // A store upload has a lease of its own, whose run began no deploy of the project.
      yield* sql`insert into lease_steps (project, step, run) values
        ('app', 'migrate', 2), ('app', 'deploy', 2), ('app#store', 'upload', 3), ('other', 'deploy', 4)`;

      for (const generation of [1, 2])
        yield* sql`insert into host_generations (host, generation, system, probes, project, run_id, run, step,
          revision, created_at) values ('server', ${generation}, 's', '{}', 'app', 'app-1', 1, 'deploy-server', 'r', 1)`;
      yield* migrate("0054_landing_runs");
      yield* Landing.catchUp;
      const rows = sql`select number, began, head from runs order by number`;

      expect(yield* rows).toEqual([
        { number: 1, began: "deploy-server", head: 1 },
        { number: 2, began: expect.stringMatching(/^(migrate|deploy)$/), head: 1 },
        { number: 3, began: null, head: 1 },
        { number: 4, began: null, head: 1 },
        // A rerun of the first revision, and a manual run, which may be of any.
        { number: 5, began: null, head: null },
        { number: 6, began: null, head: null },
      ]);

      // Days later, one that deployed long ago still counts, and so does one that still runs.
      yield* TestClock.setTime(9 * 86_400_000);
      yield* sql`update runs set head = null, began = null`;
      yield* sql`update runs set status = 'running' where id = 'app-4'`;
      yield* Landing.catchUp;
      expect((yield* rows).map((row) => row.head)).toEqual([1, 1, null, 1, null, null]);

      // Neither a rerun, whose promotion may have had the lease for an old revision, nor what is known. A forced
      // one names no run it repeats.
      yield* sql`update runs set head = null, began = null`;
      yield* sql`update runs set rerun_of = 'app-9' where id = 'app-1'`;
      yield* sql`update runs set head = 0 where id = 'app-2'`;
      yield* sql`insert into lease_steps (project, step, run) values ('app', 'promote', 5)`;
      yield* Landing.catchUp;
      expect((yield* rows)[4]).toEqual({ number: 5, began: "promote", head: null });
      expect((yield* rows).slice(0, 2)).toEqual([
        { number: 1, began: "deploy-server", head: null },
        { number: 2, began: expect.any(String), head: 0 },
      ]);

      // A push counts though a manual run of its revision came first, which says nothing.
      yield* sql`update runs set head = null, rerun_of = null`;
      yield* insertRun("app-8", { at: 9 * 86_400_000, branch: "main", sha: "app-6" });
      yield* Landing.catchUp;
      expect(yield* sql`select number, head from runs where sha = 'app-6' order by number`).toEqual(
        [
          { number: 6, head: null },
          { number: 8, head: 1 },
        ],
      );
      yield* sql`delete from runs where id = 'app-8'`;

      // The controller from before ran once more and deployed.
      yield* insertRun("app-7", { at: 7, branch: "main" });
      yield* sql`update lease_steps set run = 7 where project = 'app' and step = 'deploy'`;
      yield* Landing.catchUp;
      expect((yield* rows).at(-1)).toEqual({ number: 7, began: "deploy", head: 1 });
    }).pipe(
      Effect.provide(
        Layer.effect(SqlClient.SqlClient)(client).pipe(Layer.provide(Reactivity.layer)),
      ),
    ),
  );

  it.effect("0056 notes the newest outputs of each branch, but of no pull request or check", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* migrate("0055_thinned_runs");

      const push = (branch: string) => ({ _tag: "Push", branch });

      const runs = [
        [1, push("main"), "passed", { app: "1" }],
        [2, push("main"), "reused", { app: "2" }],
        [3, push("main"), "failed", { log: "3" }],
        [4, push("main"), "passed", {}],
        [5, push("topic"), "passed", { app: "5" }],
        [6, { _tag: "PullRequest", number: 7 }, "passed", { app: "6" }],
        [7, { _tag: "Check", ref: "main", base: "main" }, "passed", { app: "7" }],
      ] as const;

      for (const [number, event, status, outputs] of runs) {
        const id = `p-${number}`;
        yield* insertRun(id, {
          at: number,
          event: JSON.stringify(event),
          branch: "branch" in event ? event.branch : "main",
        });
        yield* insertStep(id, "app", { status });
        yield* sql`update steps set outputs = ${JSON.stringify(outputs)} where run_id = ${id}`;
      }

      yield* migrate("0056_output_limits");
      expect(yield* sql`select * from newest_outputs order by branch`).toEqual([
        { project: "p", step: "app", branch: "main", outputs: '{"app":"2"}', run: 2 },
        { project: "p", step: "app", branch: "topic", outputs: '{"app":"5"}', run: 5 },
      ]);
    }).pipe(
      Effect.provide(
        Layer.effect(SqlClient.SqlClient)(client).pipe(Layer.provide(Reactivity.layer)),
      ),
    ),
  );
});
