import { SqliteMigrator } from "@effect/sql-sqlite-bun";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { join } from "node:path";
import { Config } from "./Config.ts";
import * as Outputs from "./Outputs.ts";
import * as Rows from "./Rows.ts";
import * as Sqlite from "./Sqlite.ts";

export const migrations = {
  "0001_init": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`create table runs (
      id text primary key,
      project text not null,
      number integer not null,
      event text not null,
      sha text not null,
      branch text,
      pr integer,
      title text,
      commit_title text not null,
      author text not null,
      change_id text,
      commit_time integer not null,
      trust text not null,
      status text not null,
      created_at integer not null,
      started_at integer,
      finished_at integer,
      error text,
      trace_id text not null,
      span_id text not null,
      plan text
    )`;
    yield* sql`create index runs_project on runs (project, created_at desc)`;
    yield* sql`create index runs_status on runs (status)`;
    yield* sql`create table steps (
      run_id text not null,
      name text not null,
      kind text not null,
      status text not null,
      spec text not null,
      position integer not null,
      key text,
      reused_from text,
      queued_at integer,
      started_at integer,
      finished_at integer,
      attempts integer not null default 0,
      value text,
      outputs text,
      error_tag text,
      error_message text,
      error_json text,
      excerpt text,
      cpu_seconds real,
      memory_peak integer,
      span_id text not null,
      tests_passed integer,
      tests_failed integer,
      tests_skipped integer,
      primary key (run_id, name)
    )`;
    yield* sql`create table results (
      key text not null,
      run_id text not null,
      step text not null,
      trust text not null,
      value text,
      outputs text,
      created_at integer not null
    )`;
    yield* sql`create index results_key on results (key, created_at desc)`;
    yield* sql`create table tests (
      run_id text not null,
      project text not null,
      step text not null,
      suite text not null,
      name text not null,
      file text,
      status text not null,
      duration_ms integer not null,
      message text,
      created_at integer not null
    )`;
    yield* sql`create index tests_name on tests (project, suite, name, created_at desc)`;
    yield* sql`create index tests_run on tests (run_id)`;
    yield* sql`create table counters (name text primary key, value integer not null)`;
    yield* sql`create table comments (project text not null, pr integer not null, step text not null, comment_id integer not null, primary key (project, pr, step))`;
    yield* sql`create table deployments (
      project text not null,
      host text not null,
      revision text not null,
      store_path text not null,
      run_id text not null,
      at integer not null
    )`;
    yield* sql`create index deployments_project on deployments (project, host, at desc)`;
    yield* sql`create table schedules (project text not null, cron text not null, primary key (project, cron))`;
  }),
  "0002_forks": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Pull requests from forks never count for trusted runs; same-repo ones may.
    yield* sql`alter table runs add column fork integer not null default 0`;
  }),
  "0003_projects": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`create table projects (name text primary key, repo text not null, default_branch text not null, created_at integer not null)`;
  }),
  "0004_no_workflow_engine": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // Runs are driven from the journal; effect/cluster's tables held the old workflow engine's state.
    for (const table of [
      "cluster_messages",
      "cluster_replies",
      "cluster_runners",
      "cluster_locks",
      "cluster_migrations",
    ]) {
      yield* sql`drop table if exists ${sql(table)}`;
    }
  }),
  "0005_shards": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Each shard has its own key, result and timing, so a rerun repeats only the shards that didn't pass.
    yield* sql`create table shards (
      run_id text not null,
      step text not null,
      shard integer not null,
      key text not null,
      status text not null,
      reused_from text,
      started_at integer,
      finished_at integer,
      cpu_seconds real,
      memory_peak integer,
      primary key (run_id, step, shard)
    )`;
  }),
  "0006_jobs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Local step workers, so a restarted controller adopts the ones still running. Specs without secrets.
    yield* sql`create table jobs (
      id text primary key,
      token_hash text not null,
      pool text not null,
      spec text not null,
      created_at integer not null
    )`;
  }),
  "0007_file_results": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Outcomes of the files of tasks with `each`, by the file's key: passed, flaky (passed on retry) or failed.
    yield* sql`create table file_results (
      key text not null,
      project text not null,
      step text not null,
      file text not null,
      run_id text not null,
      trust text not null,
      status text not null,
      duration_ms integer not null,
      created_at integer not null
    )`;
    yield* sql`create index file_results_key on file_results (key, created_at desc)`;
    yield* sql`create index file_results_file on file_results (project, step, file, created_at desc)`;
  }),
  "0008_step_files": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`alter table steps add column files_total integer`;
    yield* sql`alter table steps add column files_ran integer`;
    yield* sql`alter table steps add column files_flaky integer`;
  }),
  "0009_merges": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Pull requests Calder merges once they are green and up to date with their base.
    yield* sql`create table merges (
      project text not null,
      pr integer not null,
      base text not null,
      status text not null,
      message text,
      requested_at integer not null,
      primary key (project, pr)
    )`;
  }),
  "0010_file_jobs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The job a file first ran in, so a file that passed only on retry can name the files it ran with.
    yield* sql`alter table file_results add column job integer`;
    yield* sql`create index file_results_job on file_results (run_id, step, job)`;
  }),
  "0011_test_retries": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // A test that ran again in its step keeps every record; the last one holds its outcome.
    yield* sql`alter table tests add column superseded integer not null default 0`;
    yield* sql`alter table steps add column tests_flaky integer`;
  }),
  "0012_result_outcomes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Failed results too, so a key whose outcome changes shows. Only passed ones are reused.
    yield* sql`alter table results add column status text not null default 'passed'`;
    yield* sql`alter table steps add column contradicts text`;
  }),
  "0013_retention_indexes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // What pruning a run looks up: its results, and newer runs that reused them.
    yield* sql`create index results_run on results (run_id)`;
    yield* sql`create index steps_reused_from on steps (reused_from) where reused_from is not null`;
  }),
  "0014_publish_errors": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // A build whose output the binary cache didn't take says so on its step.
    yield* sql`alter table steps add column publish_error text`;
  }),
  "0015_leases": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The newest run each deploy step held the lease in, and the holder, so a restart forgets neither (Leases).
    yield* sql`create table lease_steps (project text not null, step text not null, run integer not null, primary key (project, step))`;
    yield* sql`create table lease_holders (project text primary key, job text not null, run integer not null, step text not null, fence integer not null)`;
  }),
  "0016_waiting_and_notes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // What a step that hasn't started waits for, while it waits.
    yield* sql`alter table steps add column waiting text`;
    // When the plan was stored, which ends a run's planning.
    yield* sql`alter table runs add column planned_at integer`;
    // The commit's root tree: a plan of another commit with the same tree reuses its derivations.
    yield* sql`alter table runs add column tree text`;
    yield* sql`create index runs_tree on runs (project, tree)`;
    // What steps of a pull request's runs said for its comment (PullRequest.comment), newest per step.
    yield* sql`create table pr_notes (project text not null, pr integer not null, step text not null, run_id text not null,
      markdown text not null, at integer not null, primary key (project, pr, step))`;
  }),
  "0017_footprints": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // What plans' evaluations read of a flake's source (worker/Footprint.ts): one row per evaluator, whose
    // attributes' footprints are prefixes of its entries.
    yield* sql`create table footprints (id integer primary key autoincrement, project text not null, revision text not null,
      entries text not null, created_at integer not null)`;
    // What each attribute evaluated to, with its footprint's prefix and digest. Forks write none.
    yield* sql`create table evaluations (id integer primary key autoincrement, project text not null, attr text not null,
      footprint integer not null, count integer not null, digest text not null, derivation text, app text, trust text not null,
      run_id text not null, created_at integer not null)`;
    yield* sql`create index evaluations_attr on evaluations (project, attr, created_at desc)`;
    // Which record gave a run's plan each attribute it took, so a wrong record's deploys can be listed.
    yield* sql`create table run_records (run_id text not null, attr text not null, evaluation integer not null,
      primary key (run_id, attr))`;
    yield* sql`create index run_records_evaluation on run_records (evaluation)`;
    // Footprints an audit found wrong: a record of the attribute with the same digest isn't kept again,
    // until the footprint changes.
    yield* sql`create table record_blocks (project text not null, attr text not null, digest text not null,
      primary key (project, attr, digest))`;
    // Records an audit found wrong: a fresh evaluation of the default branch's head disagreed with them.
    yield* sql`create table audit_mismatches (id integer primary key autoincrement, project text not null, attr text not null,
      revision text not null, detail text not null, at integer not null)`;
  }),
  "0018_job_templates": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The unit template a persisted worker runs in, when it isn't its pool's (Jobs.ts `large`).
    yield* sql`alter table jobs add column template text`;
  }),
  "0019_rerun_of": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The run a rerun repeats, whose passed steps it takes (Runs.ts `fromRerun`), and what a step's
    // secrets were, keyed, so a rerun after a secret changed runs the step.
    yield* sql`alter table runs add column rerun_of text`;
    yield* sql`alter table steps add column secrets_digest text`;
  }),
  "0020_delivery": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Merges whose run on the default branch failed, with Calder's comment on the pull request, until a
    // run that includes them passes (Delivery.ts).
    yield* sql`create table shipments (project text not null, sha text not null, pr integer not null, run_id text not null,
      comment_id integer not null, shipped_run text, primary key (project, sha))`;
    // Where each step's newest failing streak started and when it ended, which outlives the runs retention prunes (Health.ts).
    yield* sql`create table streak_starts (project text not null, step text not null, first_run text not null, since integer not null,
      ended_at integer, primary key (project, step))`;
  }),
  "0021_lease_holder_leases": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // What the holder deploys (Jobs.ts `Lease`), as JSON, so a restarted controller gives it back to the adopted worker's job.
    yield* sql`alter table lease_holders add column lease text`;
  }),
  "0022_pipeline_pushes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The branches the push rules of each `.calder/` tree that was planned name, as a JSON array.
    yield* sql`create table pipeline_pushes (project text not null, tree text not null, branches text not null, primary key (project, tree))`;
  }),
  "0023_run_retries": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // How often a run ran its failed steps again in place (Runs.ts `retry`), which a deploy's backoff counts (Delivery.ts).
    yield* sql`alter table runs add column retries integer not null default 0`;
  }),
  "0024_steps_to_build": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // How many derivations a build's dry run said it would build, which sizes later builds of the step (Runs.ts `sized`).
    yield* sql`alter table steps add column to_build integer`;
  }),
  "0025_overview_and_sweep_indexes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // bun:sqlite blocks the event loop while a statement runs. Without these, the overview's and `calder runs`'
    // newest runs and the outputs sweep each read a quarter of srv-2's 944 MB database from disk, which froze
    // the controller for up to 45 s, long enough for every agent to drop its connection.
    yield* sql`create index runs_created on runs (created_at desc)`;
    yield* sql`create index steps_outputs on steps (outputs) where outputs is not null`;
    yield* sql`create index results_passed_outputs on results (outputs) where status = 'passed'`;
  }),
  "0026_run_plans": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // A plan is up to a megabyte of JSON. In its run's row, each read of the row, or of a column added after
    // the plan, walked its overflow pages: the overview read 48 MB of plans a call, and with srv-2 short of
    // memory those reads froze the event loop for long enough that every agent dropped its connection.
    yield* sql`create table run_plans (run_id text primary key, plan text not null)`;
    yield* sql`insert into run_plans (run_id, plan) select id, plan from runs where plan is not null`;
    yield* sql`alter table runs drop column plan`;
    // A step's spec is kilobytes of JSON before most of its columns, so the health export reads steps from these
    // covering indexes: when each step last passed (Health.ts `lastPassed`), and each run's outcomes (`load`).
    yield* sql`create index steps_passed on steps (name, finished_at desc, run_id, status) where status in ('passed', 'reused')`;
    yield* sql`create index steps_outcomes on steps (run_id, position, name, status, finished_at)`;
  }),
  "0027_counts_and_durations_indexes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Covering, so neither read touches the rows: on srv-2's busy disk, runs' step counts (Rows.ts `counts`)
    // walked each step's spec to its files_total, and a sharded step's file durations (Runs.ts) read one
    // row per earlier file result, up to 70,000 pages a call, which froze the event loop for seconds.
    yield* sql`drop index steps_outcomes`;
    yield* sql`create index steps_outcomes on steps (run_id, position, name, status, finished_at, kind, files_total)`;
    yield* sql`drop index file_results_file`;
    yield* sql`create index file_results_file on file_results (project, step, file, created_at desc, status, duration_ms)`;
  }),
  "0028_pull_closes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Per pull request, the time up to which its closings had their closed run (Closes.ts).
    yield* sql`create table pull_closes (project text not null, pr integer not null, settled integer not null, primary key (project, pr))`;
    // Until now only the webhook started closed runs, and what it missed was handled by hand, such as Studienbuch
    // #121's preview. Closings up to the newest run count as handled, since the controller before this one still
    // took webhooks then. The catch-up handles later ones, such as those while this version started.
    yield* sql`insert into pull_closes (project, pr, settled)
      select distinct project, pr, (select max(created_at) from runs) from runs where pr is not null`;
  }),
  "0029_job_said": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // When a persisted worker wrote its latest log line, which the controller that adopts it shows (Jobs.ts `said`).
    yield* sql`alter table jobs add column said integer`;
  }),
  "0030_pipeline_generated": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The `generated` outputs, as a JSON array, that the pipeline of each branch's newest planned own run (a
    // push, schedule or manual run) names, which the merge queue builds for merges into it (Merges.ts).
    yield* sql`create table pipeline_generated (project text not null, branch text not null, generated text not null,
      run_created_at integer not null, primary key (project, branch))`;
  }),
  "0031_evaluation_peaks": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The memory each run's build evaluation held at most, which the project's later ones reserve on the
    // agent that takes them (Estimates.ts `evaluations`). Only each project's last ten stay.
    yield* sql`create table evaluation_peaks (project text not null, run_id text not null, peak integer not null,
      finished_at integer not null, primary key (project, run_id))`;
  }),
  "0032_failed_tests": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The tests that failed, whose passes the tests table keeps (Tests.ts `kept`).
    yield* sql`create index tests_failed on tests (project, suite, name) where status in ('failed', 'timeout')`;
  }),
  "0033_plan_columns": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // What a run's steps need of its plan as they move on: whether they take other runs' results, the dev
    // shells they enter, and the app its release deploys as. Each step transition read the whole plan for
    // them, up to 1.4 MB (Runs.ts `step`).
    yield* sql`alter table runs add column reuse text`;
    yield* sql`alter table runs add column app text`;
    yield* sql`alter table runs add column shells text`;
    // Runs that go on, and each project's newest plan, which names its app. Older runs get them if they run
    // again (Runs.ts `plan`).
    yield* sql`update runs set
      reuse = (select json_extract(plan, '$.reuse') from run_plans where run_id = runs.id),
      app = (select json_extract(plan, '$.app') from run_plans where run_id = runs.id),
      shells = (select json_group_object(d.key, json_extract(d.value, '$.drv'))
        from run_plans, json_each(run_plans.plan, '$.derivations') as d
        where run_plans.run_id = runs.id and d.key glob 'devShells.*' and d.type = 'object')
      where id in (select run_id from run_plans) and (status in ('queued', 'planning', 'running') or id in (
        select id from (select runs.id, row_number() over (partition by project order by created_at desc, number desc) as n
          from runs join run_plans on run_plans.run_id = runs.id) where n = 1))`;
  }),
  "0034_statuses": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Commit statuses on their way to Gitea (Statuses.ts), each context's sent in the order of its ids, and
    // tried again from `due_at` after `attempts` failed, the first at `failing_since`.
    yield* sql`create table statuses (id integer primary key autoincrement, repo text not null, sha text not null,
      context text not null, state text not null, description text not null, target_url text not null,
      created_at integer not null, attempts integer not null default 0, due_at integer not null default 0,
      failing_since integer)`;
    yield* sql`create index statuses_context on statuses (repo, sha, context, id)`;
  }),
  "0035_agent_jobs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Agents' jobs too, so a restarted controller takes over their workers (Jobs.ts `persisted`): `placed`
    // says which agent took one and what of it the job holds (Agents `Placement`), null while it waits.
    // `result` is what the worker of a job that `keeps` it reported, kept until its step's outcome commits
    // (Rows `forgetJobs`).
    yield* sql`alter table jobs add column remote integer not null default 0`;
    yield* sql`alter table jobs add column placed text`;
    yield* sql`alter table jobs add column keeps integer not null default 0`;
    yield* sql`alter table jobs add column result text`;
    // The events of its worker that its step's outcome reads, in the batches the worker sent them, which the
    // controller that adopts it replays (WorkerServer `events`). They go with their job.
    yield* sql`create table job_events (job_id text not null, batch integer, events text not null)`;
    yield* sql`create index job_events_job on job_events (job_id)`;
    yield* sql`create trigger jobs_events after delete on jobs begin
      delete from job_events where job_id = old.id;
    end`;
  }),
  "0036_wanted_setups": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // A setup a task that starts from it asked for (Runs.ts `ready`), which then runs (`asked`).
    yield* sql`alter table steps add column wanted integer not null default 0`;
  }),
  "0037_provenance": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    for (const table of ["results", "file_results", "evaluations", "run_plans"])
      yield* sql.unsafe(`alter table ${table} add column provenance text`);

    yield* sql.unsafe(
      `update results set provenance = (select ${earlierPool} from runs where runs.id = results.run_id)`,
    );

    // srv-2's half a million file results get theirs once the controller started (`fillFileProvenance`):
    // rewriting them here held its start up for 6 to 10 s. Meanwhile no run takes one without.
    yield* sql`create table file_provenance_backfill (upto integer not null)`;
    yield* sql`insert into file_provenance_backfill (upto) select coalesce(max(rowid), 0) from file_results`;

    // Records were only ever kept of the default branch's trusted runs and of same-repo pull requests.
    yield* sql`update evaluations set provenance = case when trust = 'trusted' then 'default-branch' else 'pr' end`;
  }),
  "0038_job_reserved": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The bytes of this host's memory a persisted worker's slot reserved (Jobs.ts `reserved`), which the
    // controller that adopts it reserves again.
    yield* sql`alter table jobs add column reserved integer`;
  }),
  "0039_merge_verdicts": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The head of a pull request a failed train singled out, which the merge queue skips until it moves.
    yield* sql`alter table merges add column aside text`;
    // Why a run that ended errored couldn't be planned: `Died` for its hosts, `PlanFailed` for its code.
    yield* sql`alter table runs add column error_tag text`;
  }),
  "0040_merge_conflicts": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The files a dropped request's head conflicts with its base in, which `calder merge` checks again.
    yield* sql`alter table merges add column conflicts text`;
    // The base branch's pipeline's `regenerated` (Merges `generationOf`), beside its `generated`.
    yield* sql`alter table pipeline_generated add column regenerated text not null default '[]'`;
  }),
  "0041_host_states": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // What each host runs and boots, as its deploying agent last reported on connecting (Hosts.ts). Both
    // are null when that agent sent none, as one from before this did.
    yield* sql`create table host_states (host text primary key, running text, profile text,
      agent text not null, reported_at integer not null)`;
  }),
  "0042_host_applies": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Each switch a host's reconciler started (Hosts.ts), from the moment its agent took the job: a trial
    // (`Deploy.trial`) names the run and step that wait for it. `generation` is the fence it ran under,
    // `result` its worker's JobResult, which the step that waits reads after a restart, until a retry of
    // the step retires it.
    yield* sql`create table host_applies (id integer primary key, host text not null, kind text not null,
      generation integer not null, system text not null, job text not null unique, run_id text, step text,
      status text not null, reason text not null default '', result text,
      started_at integer not null, ended_at integer, retired integer not null default 0)`;
    yield* sql`create index host_applies_host on host_applies (host, id)`;
    yield* sql`create index host_applies_trial on host_applies (run_id, step)`;
  }),
  "0043_host_generations": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Each promotion of a host (Hosts.ts `promote`): the host's newest generation is what it should run.
    // `generation` comes from the counter host leases drew their fences from, so the host's fence file
    // refuses every worker from before. `run` is the run's number, by which a newer run's promotion of the
    // same step replaces an older one's; `retired` marks one a retry of its step replaced.
    yield* sql`create table host_generations (host text not null, generation integer not null,
      system text not null, probes text not null, project text not null, run_id text not null,
      run integer not null, step text not null, revision text not null, created_at integer not null,
      retired integer not null default 0, primary key (host, generation))`;
    yield* sql`create index host_generations_step on host_generations (run_id, step)`;
    // Host deploys take no lease any more. An older controller started on this database draws its fences
    // from the same counter and takes the lease rows anew as it needs them.
    // GLOB, not LIKE: LIKE ignores case, and a project may be named `Host:…`.
    yield* sql`delete from lease_steps where project glob 'host:*'`;
    yield* sql`delete from lease_holders where project glob 'host:*'`;
  }),
  "0044_host_drift": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`alter table host_states add column pending integer`;
    yield* sql`alter table host_states add column settled text`;
    yield* sql`alter table host_states add column desired_at integer`;
    // Whether the agent that took the switch reported the host's record, so its worker wrote it. Rows from
    // before took none.
    yield* sql`alter table host_applies add column records integer not null default 0`;
    // A trial's drift as it was placed, and the generation it was for, which drift reads while the trial's
    // drill lasts and no newer generation was promoted (Hosts `driftSince`). Trials from before have neither.
    yield* sql`alter table host_applies add column drift_before integer`;
    yield* sql`alter table host_applies add column drift_for integer`;
  }),
  "0045_promotion_drift": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Since when the host hadn't run what it should as a generation was promoted, null when it ran it, which
    // drift starts from (Hosts `driftSince`). Promotions from before stored none and start drift anew.
    yield* sql`alter table host_generations add column drift_before integer`;
    // Whether an apply died because its agent went, rather than on the host (Jobs `agentWent`), which
    // `calder.host.apply_died` leaves out. Rows from before name it only in their reason, as Hosts `closed`
    // wrote it then: the message, and the system the host ran after a semicolon.
    yield* sql`alter table host_applies add column agent_went integer not null default 0`;
    yield* sql`update host_applies set agent_went = 1 where status = 'died'
      and (reason = 'the agent lost the worker' or reason glob 'the agent lost the worker; *')`;
  }),
  "0046_agent_nix": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The Nix version each agent's last task ran with, which its next ones are expected to (Runs `nixVersions`).
    yield* sql`create table agent_nix (agent text primary key, version text not null)`;
  }),
  "0047_project_repos": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The repositories each project had, in order (Projects `settled`): what Calder keeps of its pull requests
    // is of the newest. Projects from before get theirs as this version starts, and an older one ignores it.
    yield* sql`create table project_repos (id integer primary key autoincrement, project text not null, repo text not null)`;
  }),
  "0048_checks": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // When each project got its repository (Projects `settled`): Tangled shows a repository's runs to anyone, and
    // the project's earlier ones are of another's code (tangled/Spindle.ts). Null for those from before.
    yield* sql`alter table project_repos add column since integer`;
    yield* sql`create index runs_sha on runs (project, sha, created_at desc)`;
  }),
  "0049_comment_ids": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Tangled's comment ids are text. SQLite changes no column's type in place, so each table is made anew.
    yield* sql`create table comments_new (project text not null, pr integer not null, step text not null, comment_id text not null, primary key (project, pr, step))`;
    yield* sql`insert into comments_new (project, pr, step, comment_id) select project, pr, step, comment_id from comments`;
    yield* sql`drop table comments`;
    yield* sql`alter table comments_new rename to comments`;
    yield* sql`create table shipments_new (project text not null, sha text not null, pr integer not null, run_id text not null,
      comment_id text not null, shipped_run text, primary key (project, sha))`;
    yield* sql`insert into shipments_new (project, sha, pr, run_id, comment_id, shipped_run)
      select project, sha, pr, run_id, comment_id, shipped_run from shipments`;
    yield* sql`drop table shipments`;
    yield* sql`alter table shipments_new rename to shipments`;
  }),
  "0050_private_repositories": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Until when a project's repository was private (tangled/Watch.ts `noteVisibility`): only its members see the runs
    // from before. Null for one that never was, and the largest number JavaScript counts to while one still is.
    yield* sql`alter table project_repos add column private_until integer`;
  }),
  "0051_settled_runs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // 1 once retention decided to keep a run past the window (`prune`), which then passes over it, and 0 while
    // it decides. What could change that decision clears it: a newer result of a key the run holds, and a newer
    // run of its event.
    yield* sql`alter table runs add column settled integer`;
    yield* sql`create index runs_unsettled on runs (finished_at) where settled is not 1`;
    yield* sql`create index runs_event on runs (project, event, created_at)`;
    yield* sql`create trigger results_unsettle after insert on results begin
      update runs set settled = null
        where settled is not null and id in (select run_id from results where key = new.key);
    end`;
    yield* sql`create trigger file_results_unsettle after insert on file_results when new.status != 'failed' begin
      update runs set settled = null
        where settled is not null and id in (select run_id from file_results where key = new.key);
    end`;
    yield* sql`create trigger runs_unsettle after insert on runs begin
      update runs set settled = null
        where settled is not null and project = new.project and event = new.event and created_at =
          (select max(created_at) from runs where project = new.project and event = new.event and created_at < new.created_at);
    end`;
  }),
  "0052_executions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The last executions of each step that Estimates.ts estimates from, per `measure`. In steps their times lie
    // behind the specs of all of a project's runs, which each restart read from srv-2's busy disk for up to 11
    // minutes while the project's steps waited.
    yield* sql`create table executions (project text not null, measure text not null, name text not null, id text not null,
      finished_at integer not null, value integer not null, primary key (project, measure, name, id)) without rowid`;
  }),
  "0053_pipeline_closes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Whether a rule of the pipeline is for closed pull requests, null until a plan says so.
    yield* sql`alter table pipeline_pushes add column closes integer`;
  }),
  "0054_landing_runs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Of a run of the default branch: 1 when its revision was the branch's head once the run had its number, the
    // step it began to deploy with, under the project's lease or to a host, however that ended, and 1 once it
    // gave a deploy up to a newer run or its branch (Landing.ts, whose `catchUp` fills them in for earlier runs).
    yield* sql`alter table runs add column head integer`;
    yield* sql`alter table runs add column began text`;
    yield* sql`alter table runs add column gave_way integer`;
    yield* sql`create index runs_branch on runs (project, branch, number)`;
  }),
  "0055_thinned_runs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // 1 once a run's steps gave up the lists of files that its plan has too (Rows `thin`).
    yield* sql`alter table runs add column thinned integer`;
    yield* sql`create index runs_unthinned on runs (finished_at) where thinned is null`;
  }),
  "0056_output_limits": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // How long the store keeps the outputs of a step in ms (Task `keepOutputs`), null for good: those of pull request
    // `pr`, or with 0 the project's others, as the run of the highest number said (Outputs `kept`).
    yield* sql`create table output_limits (project text not null, step text not null, pr integer not null,
      keep integer, run integer not null, primary key (project, step, pr)) without rowid`;
    // The outputs of each branch's newest step that passed. The prune drops the step, and where that reused them,
    // their result is of another run, such as a merge train's.
    yield* sql`create table newest_outputs (project text not null, step text not null, branch text not null,
      outputs text not null, run integer not null, primary key (project, step, branch)) without rowid`;
    // Those of the runs so far, the newest last, by the index on outputs. Outputs `kept` notes them from now on.
    yield* sql`insert or replace into newest_outputs (project, step, branch, outputs, run)
      select runs.project, steps.name, coalesce(runs.branch, ''), steps.outputs, runs.number
      from steps indexed by steps_outputs join runs on runs.id = steps.run_id
      where steps.outputs is not null and steps.outputs != '{}' and steps.status in ('passed', 'reused')
        and runs.pr is null and json_extract(runs.event, '$._tag') != 'Check'
      order by runs.number`;
  }),
  "0057_run_siblings": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // For a run's others of the same pull request or change (Ui.ts `siblings`), which read all of a project's runs.
    yield* sql`create index runs_pr on runs (project, pr, created_at desc) where pr is not null`;
    yield* sql`create index runs_change on runs (project, change_id, created_at desc) where change_id is not null`;
  }),
  "0058_plan_died": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Why the worker of the run's first plan job ended without a result, so the run planned again (Runs.ts `plan`).
    yield* sql`alter table runs add column plan_died text`;
  }),
};

/**
 * Who could have written a result from before migration 0037: the pool of the run that made it (Rows
 * `provenanceOf`), which Trust.ts decides who may take it by. A trusted run's is the default branch's when it
 * ran for a push to that branch, a manual run on it, or a schedule (Rows `ofDefaultBranch`). Which branch is
 * the default the configuration says, which a migration can't read: the projects table's is close enough for
 * results, which every run takes of either trusted pool, and a plan from before keeps none (Rows
 * `earlierPlan`).
 */
const earlierPool = `case
  when runs.trust = 'pr' then case when runs.fork = 1 then 'fork' else 'pr' end
  when json_extract(runs.event, '$._tag') = 'Schedule'
    or (json_extract(runs.event, '$._tag') in ('Push', 'Manual')
      and json_extract(runs.event, '$.branch') = (select default_branch from projects where projects.name = runs.project))
    then 'default-branch'
  else 'trusted' end`;

/**
 * Gives the file results from before migration 0037 their provenance, newest first and 5000 at a time, so
 * other statements get their turn on the controller's SQLite thread. Each chunk commits how far it got,
 * which a restart goes on from.
 */
export const fillFileProvenance = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  while (true) {
    const [left] = yield* sql<{ upto: number }>`select upto from file_provenance_backfill`;

    if (left === undefined) return;
    const from = Math.max(0, left.upto - 5000);

    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe(
          `update file_results set provenance = (select ${earlierPool} from runs where runs.id = file_results.run_id)
          where rowid > ? and rowid <= ? and provenance is null`,
          [from, left.upto],
        );

        if (from === 0) yield* sql`delete from file_provenance_backfill`;
        else yield* sql`update file_provenance_backfill set upto = ${from}`;
      }),
    );
    yield* Rows.pause;
  }
});

/** How long after its end a run keeps the lists in its steps: most reruns come sooner, and so would going back to an older Calder. */
const thinAfter = 86_400_000;

/** Thins the newest run (Rows `thin`) that ended `thinAfter` ago and hasn't been, and says whether one was left. */
export const thinNext = (now = Date.now()) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const [run] = yield* sql<{ id: string; finished_at: number }>`select id, finished_at from runs
      where thinned is null and finished_at < ${now - thinAfter} order by finished_at desc limit 1`;

    if (run === undefined) return false;
    yield* Rows.thin(run.id, run.finished_at);

    return true;
  });

/**
 * How many rows one statement of `prune` deletes or looks up. Each can read a cold page of its own or more, and
 * every other statement waits meanwhile.
 */
const pruneChunk = 100;

/**
 * Prunes runs that finished more than `days` ago, one at a time so other queries get their turn: their
 * steps, shards and tests go, and so do results Calder won't reuse or compare with. A result stays while
 * it's the newest of its key with its outcome (per trust, and for pull requests per fork) or a run
 * inside the window reused its run; a file result only while it's the newest passing one.
 * Such a run keeps its row, without its plan, so the result stays reusable and links to it resolve;
 * so does the newest run of each branch push, pull request and schedule, which the catch-ups look for. Each
 * project's newest planned run stays whole.
 *
 * A run it keeps is settled, and later prunes pass over it until something clears that (migration 0051). One
 * kept only while a run inside the window reuses it isn't, since nothing says when that ends.
 */
export const prune = (days: number, now = Date.now()) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cutoff = now - days * 86_400_000;
    // Such as those of a step no pipeline has any more, whose memory a new step would otherwise be expected to need.
    yield* sql`delete from executions where finished_at < ${cutoff}`;

    const old = yield* sql<{
      id: string;
      project: string;
      event: string;
      tag: string;
      fork: number;
      created_at: number;
    }>`
      select id, project, event, json_extract(event, '$._tag') as tag, fork, created_at from runs
      where settled is not 1 and finished_at < ${cutoff} and status not in ('queued', 'planning', 'running')
        and (not exists (select 1 from run_plans where run_id = runs.id) or exists (
          select 1 from runs as newer join run_plans on run_plans.run_id = newer.id
          where newer.project = runs.project and (newer.created_at, newer.number) > (runs.created_at, runs.number)))
      order by finished_at`;

    const counts = { deleted: 0, trimmed: 0 };

    for (const run of old) {
      // Before it reads the run's results, so one that arrives after its key was looked up clears this.
      yield* sql`update runs set settled = 0 where id = ${run.id}`;

      // A run can have tens of thousands of test results, too many for one statement.
      while (
        (yield* sql`delete from tests where rowid in (select rowid from tests where run_id = ${run.id} limit ${pruneChunk}) returning 1`)
          .length > 0
      ) {
        yield* Rows.pause;
      }

      const files = yield* sql<{
        rowid: number;
      }>`select rowid from file_results where run_id = ${run.id}`;

      yield* Rows.inChunks(
        files.map((f) => f.rowid),
        (
          rowids,
        ) => sql`delete from file_results where ${sql.in("rowid", rowids)} and (status = 'failed' or exists (
          select 1 from file_results as newer join runs on runs.id = newer.run_id
          where newer.key = file_results.key and newer.trust = file_results.trust and newer.status != 'failed'
            and runs.fork = ${run.fork} and runs.project = ${run.project} and newer.created_at > file_results.created_at))`,
        pruneChunk,
      );

      const drop = sql.withTransaction(
        Effect.gen(function* () {
          const recent = sql`(runs.finished_at is null or runs.finished_at >= ${cutoff})`;

          const reused =
            (yield* sql`select 1 from steps join runs on runs.id = steps.run_id where steps.reused_from = ${run.id} and ${recent}
          union all select 1 from shards join runs on runs.id = shards.run_id where shards.reused_from = ${run.id} and ${recent}
          limit 1`).length > 0;

          const latest =
            (run.tag === "Push" || run.tag === "PullRequest" || run.tag === "Schedule") &&
            (yield* sql`select 1 from runs
          where project = ${run.project} and event = ${run.event} and created_at > ${run.created_at} limit 1`)
              .length === 0;

          if (!reused) {
            yield* sql`delete from results where run_id = ${run.id} and exists (
            select 1 from results as newer join runs on runs.id = newer.run_id
            where newer.key = results.key and newer.status = results.status and newer.trust = results.trust
              and runs.fork = ${run.fork} and runs.project = ${run.project} and newer.created_at > results.created_at)`;
          }

          yield* sql`delete from shards where run_id = ${run.id}`;
          yield* sql`delete from steps where run_id = ${run.id}`;

          const holds =
            (yield* sql`select 1 from results where run_id = ${run.id}
          union all select 1 from file_results where run_id = ${run.id} limit 1`).length > 0;

          const plans = yield* sql`delete from run_plans where run_id = ${run.id} returning run_id`;

          if (reused || latest || holds) {
            if (!reused)
              yield* sql`update runs set settled = 1 where id = ${run.id} and settled = 0`;

            return plans.length > 0 ? "trimmed" : "kept";
          }

          yield* sql`delete from runs where id = ${run.id}`;

          return "deleted";
        }),
      );

      // The output sweep decides by the rows it read, and one it still counts as a branch's newest mustn't go meanwhile.
      const outcome = yield* Outputs.rooting.withPermits(1)(drop);

      if (outcome !== "kept") counts[outcome]++;
      yield* Rows.pause;
    }

    return counts;
  });

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* Config;
    const filename = join(config.stateDir, "calder.db");
    const client = Sqlite.layer({ filename });

    // The client runs in WAL mode, where a power loss can drop the last commits but never corrupts the
    // database. The default (full) syncs every commit, and every statement waits for each sync. So would
    // they for the checkpoints a commit runs, which Checkpoints.ts runs on its own connection instead.
    // SQLite keeps the WAL file at the largest size it ever reached, 1.35 GB on srv-2 after one large
    // transaction, unless the commit that restarts it after a checkpoint truncates it to a limit. A minute
    // of srv-2's commits writes a few MB, so 64 MiB truncates only after transactions far larger than that.
    const synchronous = Layer.effectDiscard(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`pragma synchronous = normal`;
        yield* sql`pragma wal_autocheckpoint = 0`;
        yield* sql`pragma journal_size_limit = 67108864`;

        const worker = yield* Effect.acquireRelease(
          Effect.sync(() => new Worker(new URL("./Checkpoints.ts", import.meta.url).href)),
          (worker) => Effect.sync(() => worker.terminate()),
        );

        // Without it the WAL would grow without end, so the controller's commits checkpoint again.
        worker.addEventListener("error", (event) => {
          console.error("checkpointing failed, so commits checkpoint again:", event.message);
          Effect.runFork(sql`pragma wal_autocheckpoint = 1000`.pipe(Effect.ignore));
        });
        worker.postMessage(filename);
      }),
    );

    const migrate = SqliteMigrator.layer({
      loader: SqliteMigrator.fromRecord(migrations),
      table: "calder_migrations",
    });

    const retention = Layer.effectDiscard(
      prune(config.retention.days).pipe(
        Effect.tap(({ deleted, trimmed }) =>
          deleted + trimmed === 0
            ? Effect.void
            : Effect.logInfo(`pruned runs past retention: deleted ${deleted}, trimmed ${trimmed}`),
        ),
        Effect.andThen(Outputs.sweepDeploys(config.stateDir, config.retention.days)),
        Effect.catchCause((cause) => Effect.logWarning("pruning history failed", cause)),
        Effect.repeat(Schedule.spaced("6 hours")),
        // Not at once: its cold reads slowed the runs that go on after a restart for up to 13 minutes on srv-2.
        Effect.delay("15 minutes"),
        Effect.forkScoped,
      ),
    );

    const thinning = Layer.effectDiscard(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const asked = performance.now();
        yield* sql`select 1`;

        // Something else has the connection, or the host is too busy for it.
        if (performance.now() - asked > 20) return 5000;
        const started = performance.now();

        // At most a hundredth of the time, since a large run or a slow disk holds up every other query.
        return (yield* thinNext())
          ? Math.min(3_600_000, Math.max(5000, 100 * (performance.now() - started)))
          : 3_600_000;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thinning a run's steps failed", cause).pipe(Effect.as(3_600_000)),
        ),
        Effect.flatMap(Effect.sleep),
        Effect.forever,
        // After the first prune, and long after the runs go on that a restart cut off.
        Effect.delay("30 minutes"),
        Effect.forkScoped,
      ),
    );

    const backfill = Layer.effectDiscard(
      fillFileProvenance.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("giving file results their provenance failed", cause),
        ),
        Effect.forkScoped,
      ),
    );

    return Layer.mergeAll(retention, thinning, backfill).pipe(
      Layer.provideMerge(migrate),
      Layer.provideMerge(synchronous),
      Layer.provideMerge(client),
    );
  }),
);
