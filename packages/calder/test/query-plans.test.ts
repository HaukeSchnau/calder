import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { layer } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const plan = (statement: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{ detail: string }>(`explain query plan ${statement}`);

    return rows.map((r) => r.detail);
  });

/** A step of the plan that reads every row of `table` itself, not through an index. */
const fullScan = (details: ReadonlyArray<string>, table: string) =>
  details.filter(
    (d) => d === `SCAN ${table}` || (d.startsWith(`SCAN ${table} `) && !d.includes("INDEX")),
  );

describe("query plans", () => {
  it.effect("the overview's and `calder runs`' newest runs read runs through an index", () =>
    Effect.gen(function* () {
      const details = yield* plan(
        "select * from runs where 1 = 1 order by created_at desc limit 40",
      );

      expect(fullScan(details, "runs")).toEqual([]);
      expect(details.join("\n")).not.toContain("TEMP B-TREE FOR ORDER BY");
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "the outputs sweep reads named outputs from indexes, not from every step and result",
    () =>
      Effect.gen(function* () {
        const details = yield* plan(`select distinct each.value as path from (
          select outputs from steps where outputs is not null
          union all select outputs from results where status = 'passed'
        ) as named, json_each(named.outputs) as each`);

        expect(fullScan(details, "steps")).toEqual([]);
        expect(fullScan(details, "results")).toEqual([]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("the health export reads steps from covering indexes, never past a step's spec", () =>
    Effect.gen(function* () {
      const outcomes = yield* plan(`select r.id, s.name, s.status, s.finished_at
        from (select * from runs where project = 'p' and branch = 'main' and trust = 'trusted' order by created_at desc limit 30) r
        left join steps s on s.run_id = r.id order by r.created_at, r.id, s.position, s.name`);

      expect(outcomes.join("\n")).toContain("COVERING INDEX steps_outcomes");

      const passed =
        yield* plan(`select s.finished_at from steps s where s.name = 'test' and s.status in ('passed', 'reused')
        and s.run_id in (select id from runs where project = 'p') order by s.finished_at desc limit 1`);

      expect(passed.join("\n")).toContain("COVERING INDEX steps_passed");
      expect(passed.join("\n")).not.toContain("TEMP B-TREE FOR ORDER BY");
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "runs' step counts and a step's file durations read covering indexes, never past a step's spec",
    () =>
      Effect.gen(function* () {
        const counts =
          yield* plan(`select run_id, case when status = 'reused' and files_total = 0 then 'no-files' else status end as status,
        count(*) as n from steps where run_id in ('a', 'b') and kind != 'output' group by 1, 2`);

        expect(counts.join("\n")).toContain("COVERING INDEX steps_outcomes");

        const durations = yield* plan(`select file, duration_ms from (
          select file, duration_ms, row_number() over (partition by file order by created_at desc) as n
          from file_results where project = 'p' and step = 'test' and status != 'failed'
        ) where n <= 5`);

        expect(durations.join("\n")).toContain("COVERING INDEX file_results_file");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "what anyone on the internet may ask about checks reads runs and steps from indexes",
    () =>
      Effect.gen(function* () {
        const since = `project = 'p' and json_extract(event, '$._tag') in ('Push', 'PullRequest')
        and created_at >= (select max(since, coalesce(private_until, 0)) from project_repos where project = 'p' and repo = 'r' order by id desc limit 1)`;

        const newest = yield* plan(
          `select id from runs where ${since} order by created_at desc limit 250`,
        );

        expect(newest.join("\n")).toContain(
          "USING INDEX runs_project (project=? AND created_at>?)",
        );
        expect(newest.join("\n")).not.toContain("TEMP B-TREE FOR ORDER BY");

        const commits = yield* plan(`select id from runs where ${since} and sha in ('a', 'b')
        order by row_number() over (partition by sha order by created_at desc), created_at desc limit 250`);

        expect(commits.join("\n")).toContain(
          "USING INDEX runs_sha (project=? AND sha=? AND created_at>?)",
        );

        const steps = yield* plan(
          "select run_id, name, status from steps where run_id in ('a', 'b') and kind != 'output' limit 10000",
        );

        expect(steps.join("\n")).toContain("COVERING INDEX steps_outcomes");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("a run's others of its pull request or change are found through an index", () =>
    Effect.gen(function* () {
      for (const [column, index] of [
        ["pr", "runs_pr"],
        ["change_id", "runs_change"],
      ]) {
        const siblings = yield* plan(
          `select * from runs where project = 'p' and ${column} = 7 and id != 'p-1' order by created_at desc limit 10`,
        );

        expect(siblings.join("\n")).toContain(`USING INDEX ${index} (project=? AND ${column}=?)`);
        expect(siblings.join("\n")).not.toContain("TEMP B-TREE");
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a step's earlier result is found by its key, and its run by its id", () =>
    Effect.gen(function* () {
      const lookup = yield* plan(`select run_id, value, outputs from results
        where key = 'k' and status = 'passed' and provenance in ('pr', 'default-branch')
          and exists (select 1 from runs where runs.id = results.run_id and runs.project = 'p')
        order by created_at desc limit 1`);

      expect(lookup.join("\n")).toContain("INDEX results_key (key=?)");
      expect(fullScan(lookup, "runs")).toEqual([]);
      expect(fullScan(lookup, "results")).toEqual([]);

      const files = yield* plan(`select key, run_id from file_results
        where key in ('a', 'b') and status in ('passed', 'flaky') and provenance in ('pr', 'default-branch')
          and +project = 'p'`);

      expect(files.join("\n")).toContain("INDEX file_results_key (key=?)");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("retention finds what to prune, and what is newer than it, through indexes", () =>
    Effect.gen(function* () {
      const old = yield* plan(`select id, event from runs where settled is not 1 and finished_at < 5
        and status not in ('queued', 'planning', 'running') and (not exists (select 1 from run_plans where run_id = runs.id) or exists (
          select 1 from runs as newer join run_plans on run_plans.run_id = newer.id
          where newer.project = runs.project and (newer.created_at, newer.number) > (runs.created_at, runs.number)))
        order by finished_at`);

      expect(old.join("\n")).toContain("SEARCH runs USING INDEX runs_unsettled (finished_at<?)");
      expect(old.join("\n")).toContain(
        "SEARCH newer USING INDEX runs_project (project=? AND created_at>?)",
      );
      expect(fullScan(old, "run_plans")).toEqual([]);

      const latest = yield* plan(
        "select 1 from runs where project = 'p' and event = 'e' and created_at > 1 limit 1",
      );

      expect(latest.join("\n")).toContain(
        "COVERING INDEX runs_event (project=? AND event=? AND created_at>?)",
      );

      const newer = yield* plan(`delete from file_results where rowid in (1, 2) and exists (
        select 1 from file_results as newer join runs on runs.id = newer.run_id
        where newer.key = file_results.key and runs.fork = 0 and runs.project = 'p'
          and newer.created_at > file_results.created_at)`);

      expect(newer.join("\n")).toContain("SEARCH file_results USING INTEGER PRIMARY KEY");
      expect(newer.join("\n")).toContain("INDEX file_results_key (key=? AND created_at>?)");
    }).pipe(Effect.provide(layer)),
  );
});
