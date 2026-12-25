import { Domain, NotFound, Refused, UiRpcs } from "@calder-ci/api";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { hostname } from "node:os";
import type { Mismatch } from "#/Protocol.ts";
import { Agents } from "./Agents.ts";
import { Config } from "./Config.ts";
import { Delivery } from "./Delivery.ts";
import * as Fleet from "./Fleet.ts";
import { Hosting } from "./Forge.ts";
import * as Hosts from "./Hosts.ts";
import { type ActiveJob, Jobs, unitOf } from "./Jobs.ts";
import { Leases } from "./Leases.ts";
import { combine, Live } from "./Live.ts";
import { Merges } from "./Merges.ts";
import { Mirror } from "./Mirror.ts";
import * as Rows from "./Rows.ts";
import * as Telemetry from "./Telemetry.ts";
import * as Estimates from "./Estimates.ts";
import { type Project, Projects } from "./Projects.ts";
import { Runs } from "./Workflow.ts";

/** Run ids are the project and the run's number, such as `ebb-3`. */
const unknownRun = (id: string) =>
  NotFound.make({
    what: /-\d+$/.test(id) ? `run ${id}` : `run ${id} (run ids look like ${id}-12)`,
  });

/**
 * The workers that run the run's steps right now, by step: on the agent that took the job, or on `host`,
 * the controller's, in the job's systemd unit when `units`.
 */
export const workersOf = (
  runId: string,
  active: ReadonlyArray<ActiveJob>,
  agentOf: (job: string) => string | undefined,
  host: string,
  units: boolean,
) => {
  const byStep = new Map<string, Array<Domain.Worker>>();

  for (const job of active) {
    if (
      job.spec._tag !== "Step" ||
      job.spec.run.id !== runId ||
      !job.running ||
      job.starting === true
    )
      continue;
    const agent = job.remote ? agentOf(job.id) : undefined;

    // An agent's job without its agent was just lost, and ends within a second.
    if (job.remote && agent === undefined) continue;
    const workers = byStep.get(job.spec.step) ?? [];
    byStep.set(job.spec.step, workers);
    workers.push({
      job: job.id,
      agent: job.remote,
      on: agent ?? host,
      unit: !job.remote && units ? unitOf(job.template, job.id) : null,
      shard: job.spec.shard?.index ?? null,
      said: job.said ?? null,
    });
  }

  return byStep;
};

export const handlers = UiRpcs.toLayer(
  Effect.gen(function* () {
    const config = yield* Config;
    const sql = yield* SqlClient.SqlClient;
    const live = yield* Live;
    const jobs = yield* Jobs;
    const agents = yield* Agents;
    const leases = yield* Leases;
    const fleet = yield* Fleet.Fleet;
    const hosting = yield* Hosting;
    const runs = yield* Runs;
    const merges = yield* Merges;
    const mirror = yield* Mirror;
    const enrolled = yield* Projects;
    const delivery = yield* Delivery;
    const telemetry = yield* Telemetry.Telemetry;
    const estimates = yield* Estimates.Estimates;

    const db = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    const listed = (rows: ReadonlyArray<Rows.RunRow>) =>
      db(Rows.runsWithAway(rows, agents.awaySince));

    const statusCache = new Map<string, { at: number; value: Fleet.Status | null }>();

    /**
     * The audits `calder audit` started, by project while they run, and by project and request until ten
     * minutes after they ended. Each runs in the handlers' scope, so a client that goes away, as when its
     * connection drops after about 15 minutes, leaves it running, and one that asks again under its
     * request joins it or gets its result.
     */
    const audits = new Map<string, Deferred.Deferred<ReadonlyArray<Domain.AuditMismatch>>>();
    const requested = new Map<string, Deferred.Deferred<ReadonlyArray<Domain.AuditMismatch>>>();
    const scope = yield* Effect.scope;

    const cachedStatus = (target: string, project: string) =>
      Effect.gen(function* () {
        const key = `${target}/${project}`;
        const hit = statusCache.get(key);

        if (hit !== undefined && Date.now() - hit.at < 15_000) return hit.value;
        const value = yield* fleet.status(target, project);
        statusCache.set(key, { at: Date.now(), value });

        return value;
      });

    /** The app the project's latest planned release deploys as. */
    const appOf = (project: string) =>
      Effect.map(
        db(
          sql<{
            app: string | null;
          }>`select runs.app from runs join run_plans on run_plans.run_id = runs.id where project = ${project}
          order by created_at desc, number desc limit 1`,
        ),
        (rows) => rows[0]?.app ?? project,
      );

    const deployments = (project: Project) =>
      Effect.gen(function* () {
        const app = yield* appOf(project.name);

        return yield* fleet.targets(project, app);
      }).pipe(
        Effect.flatMap((targets) =>
          Effect.forEach(
            targets,
            (target) =>
              Effect.gen(function* () {
                const host = Fleet.hostOf(target);
                const status = yield* cachedStatus(target, project.name);

                const last = yield* db(sql<{
                  revision: string;
                  store_path: string;
                  at: number;
                }>`select revision, store_path, at from deployments
          where project = ${project.name} and host = ${host} order by at desc limit 1`);

                const holder = leases.holder(project.name);
                const holderJob = holder === undefined ? undefined : jobs.get(holder.job);

                return {
                  project: project.name,
                  host,
                  revision: status?.revision ?? last[0]?.revision ?? null,
                  storePath: status?.storePath ?? last[0]?.store_path ?? null,
                  pending: status?.pending ?? null,
                  previous: status?.previous ?? null,
                  since: status?.since ?? last[0]?.at ?? null,
                  healthy: status?.healthy ?? null,
                  url: null,
                  deployingRun:
                    holderJob === undefined || holderJob.spec._tag === "Apply"
                      ? null
                      : holderJob.spec.run.id,
                } satisfies Domain.Deployment;
              }),
            { concurrency: "unbounded" },
          ),
        ),
      );

    /**
     * The tests that both passed and failed in their last 20 records. The cross join makes SQLite look
     * up each test by its index instead of scanning every test of the project.
     */
    const flakyKeys = (
      project: string,
      tests: ReadonlyArray<{ readonly suite: string; readonly name: string }>,
    ) =>
      db(sql<{ suite: string; name: string }>`with wanted as (
        select distinct json_extract(value, '$[0]') as suite, json_extract(value, '$[1]') as name
        from json_each(${JSON.stringify(tests.map((t) => [t.suite, t.name]))})
      )
      select suite, name from (
        select tests.suite, tests.name, tests.status,
          row_number() over (partition by tests.suite, tests.name order by tests.created_at desc) as n
        from wanted cross join tests on tests.project = ${project} and tests.suite = wanted.suite and tests.name = wanted.name
      )
      where n <= 20 group by suite, name
      having sum(status = 'passed') > 0 and sum(status in ('failed', 'timeout')) > 0`).pipe(
        Effect.map((rows) => new Set(rows.map((r) => `${r.suite}\u0000${r.name}`))),
      );

    /** This run's files that passed only on retry, with the files they shared a job with here and in other runs. */
    const retriedFiles = (run: Rows.RunRow) =>
      Effect.gen(function* () {
        const files = yield* sql<{
          step: string;
          file: string;
          job: number | null;
        }>`select step, file, job from file_results
        where run_id = ${run.id} and status = 'flaky'`;

        return yield* Effect.forEach(files, (f) =>
          Effect.gen(function* () {
            const companionsOf = (runId: string, job: number | null) =>
              job === null
                ? Effect.succeed([])
                : sql<{ file: string }>`select file from file_results
              where run_id = ${runId} and step = ${f.step} and job = ${job} and file != ${f.file}`.pipe(
                    Effect.map((rows) => rows.map((r) => r.file)),
                  );

            const companions = yield* companionsOf(run.id, f.job);

            const others = yield* sql<{
              run_id: string;
              job: number | null;
            }>`select run_id, job from file_results
            where project = ${run.project} and step = ${f.step} and file = ${f.file} and status = 'flaky' and run_id != ${run.id}
            order by created_at desc limit 10`;

            const before = yield* Effect.forEach(
              others.filter((o) => o.job !== null),
              (o) => companionsOf(o.run_id, o.job),
            );

            return {
              step: f.step,
              file: f.file,
              job: f.job,
              companions,
              others: others.map((o) => ({ id: o.run_id, number: Rows.runNumber(o.run_id) })),
              suspects:
                f.job === null || before.length === 0
                  ? null
                  : before.reduce((left, c) => left.filter((x) => c.includes(x)), companions),
            } satisfies Domain.RetriedFile;
          }),
        );
      });

    const detail = (id: string) =>
      Effect.gen(function* () {
        const row = yield* db(Rows.loadRun(id));

        if (row === undefined) return yield* unknownRun(id);
        const seq = live.seq();
        const [run] = yield* listed([row]);
        const expected = yield* estimates.steps(row.project);

        const workers = workersOf(
          id,
          jobs.active(),
          agents.agentOf,
          hostname(),
          config.jobs.mode === "systemd",
        );

        const steps = Rows.withReasons(
          (yield* db(Rows.loadSteps(id))).map((s) => Rows.step(s, expected.get(s.name) ?? null)),
        ).map((s) => {
          const running = workers.get(s.name);

          return running === undefined || Rows.terminal(s.status) ? s : { ...s, workers: running };
        });

        const failing =
          yield* db(sql<Rows.TestRow>`select * from tests where run_id = ${id} and status in ('failed', 'timeout')
        and superseded = 0 limit 200`);

        const flaky = yield* flakyKeys(row.project, failing);

        const siblings = yield* db(
          row.pr !== null
            ? sql<Rows.RunRow>`select * from runs where project = ${row.project} and pr = ${row.pr} and id != ${id} order by created_at desc limit 10`
            : row.change_id !== null
              ? sql<Rows.RunRow>`select * from runs where project = ${row.project} and change_id = ${row.change_id} and id != ${id}
              order by created_at desc limit 10`
              : sql<Rows.RunRow>`select * from runs where project = ${row.project} and sha = ${row.sha} and id != ${id} order by created_at desc limit 10`,
        );

        return {
          seq,
          run: run!,
          steps,
          failingTests: failing.map((t) =>
            Rows.testResult(t, flaky.has(`${t.suite}\u0000${t.name}`)),
          ),
          retried: yield* db(retriedFiles(row)),
          siblings: yield* db(Rows.runsWithCounts(siblings)),
        } satisfies Domain.RunDetail;
      });

    /** Spans from the journal, for when the hub hasn't got the trace yet. */
    const journalSpans = (id: string) =>
      Effect.gen(function* () {
        const row = yield* db(Rows.loadRun(id));

        if (row === undefined) return [];
        const steps = yield* db(Rows.loadSteps(id));

        const runSpan: Domain.Span = {
          spanId: row.span_id,
          parentId: null,
          name: `${row.project} #${row.number}`,
          start: row.created_at,
          end: row.finished_at ?? Date.now(),
          status:
            row.status === "passed"
              ? "ok"
              : row.status === "failed" || row.status === "errored"
                ? "error"
                : "unset",
          attributes: { "calder.run": row.id },
        };

        return [
          runSpan,
          ...steps
            .filter((s) => s.started_at !== null)
            .map((s): Domain.Span => ({
              spanId: s.span_id,
              parentId: row.span_id,
              name: s.name,
              start: s.started_at!,
              end: s.finished_at ?? Date.now(),
              status:
                s.status === "passed" || s.status === "reused"
                  ? "ok"
                  : s.status === "failed" || s.status === "died"
                    ? "error"
                    : "unset",
              attributes: {
                "calder.step": s.name,
                "calder.kind": s.kind,
                "calder.status": s.status,
              },
            })),
        ];
      });

    return {
      overview: () =>
        Effect.gen(function* () {
          const seq = live.seq();

          const projects = yield* Effect.forEach(
            enrolled.all(),
            (project) =>
              Effect.gen(function* () {
                const name = project.name;

                const history =
                  yield* db(sql<Rows.RunRow>`select * from runs where project = ${name} and branch = ${project.defaultBranch}
              and pr is null order by created_at desc limit 20`);

                const main = history[0] === undefined ? null : (yield* listed([history[0]]))[0]!;

                return {
                  name,
                  repo: project.repo,
                  defaultBranch: project.defaultBranch,
                  main,
                  deployments: yield* deployments(project),
                  delivery: delivery.status(name),
                  audits: (yield* db(sql<{
                    attr: string;
                    revision: string;
                    detail: string;
                    at: number;
                  }>`select attr, revision, detail, at
                from audit_mismatches where project = ${name} and at > ${Date.now() - 14 * 86_400_000} order by at desc limit 20`)).map(
                    (row) => {
                      const m = JSON.parse(row.detail) as Mismatch;

                      return {
                        attr: row.attr,
                        revision: row.revision,
                        at: row.at,
                        recorded: m.recorded?.drv ?? null,
                        evaluated: m.evaluated?.drv ?? null,
                        missed: m.missed,
                      };
                    },
                  ),
                  history: [...history].toReversed().map((r) => ({
                    id: r.id,
                    status: r.status,
                    durationMs:
                      r.finished_at === null || r.started_at === null
                        ? null
                        : r.finished_at - r.started_at,
                  })),
                } satisfies Domain.Project;
              }),
            { concurrency: "unbounded" },
          );

          const active = yield* db(
            sql<Rows.RunRow>`select * from runs where status in ('queued', 'planning', 'running') order by created_at desc`,
          );

          const recent = yield* db(
            sql<Rows.RunRow>`select * from runs order by created_at desc limit 40`,
          );

          const running = jobs.active();
          const usage = agents.usage();

          const named = (id: string) => {
            const spec = jobs.get(id)?.spec;

            return spec?._tag === "Step"
              ? `${spec.run.id} ${spec.evaluate === undefined ? spec.step : "evaluation"}${spec.shard === null ? "" : ` #${spec.shard.index}`}`
              : `job ${id}`;
          };

          return {
            seq,
            host: config.host,
            app: config.web === null ? null : config.publicUrl,
            projects,
            active: yield* listed(active),
            recent: yield* listed(recent),
            slots: {
              tasks: running.filter(
                (j) => !j.remote && j.spec._tag === "Step" && j.spec.workspace !== null,
              ).length,
              tasksMax: config.jobs.slots.tasks,
              builds: running.filter(
                (j) => !j.remote && j.spec._tag === "Step" && j.spec.workspace === null,
              ).length,
              buildsMax: config.jobs.slots.builds,
            },
            agents: usage,
            reservations: (yield* agents.reservations).map((r) => ({
              agent: r.agent,
              live: r.live,
              free: r.free,
              by: [
                ...r.jobs.map((j) => ({ what: named(j.job), bytes: j.bytes })),
                ...r.holds.filter((h) => h.granted).map((h) => ({ what: h.label, bytes: h.bytes })),
              ],
              waiting: [
                ...r.holds
                  .filter((h) => !h.granted)
                  .map((h) => ({ what: h.label, bytes: h.bytes })),
                ...(r.drain === null ? [] : [{ what: named(r.drain.job), bytes: r.drain.bytes }]),
              ],
            })),
            hosts: Hosts.view(
              config.agents?.deploys ?? {},
              yield* db(Hosts.list),
              usage,
              new Map(
                yield* Effect.forEach(Object.keys(config.agents?.deploys ?? {}), (host) =>
                  Effect.map(db(Hosts.switches(host)), (newest) => [host, newest] as const),
                ),
              ),
              yield* db(Hosts.desired),
            ),
          } satisfies Domain.Overview;
        }),
      changes: () => live.changes,
      runs: ({ project, pullRequest, limit, before }) =>
        Effect.gen(function* () {
          const rows = yield* db(sql<Rows.RunRow>`select * from runs where 1 = 1
          ${project === undefined ? sql`` : sql`and project = ${project}`}
          ${pullRequest === undefined ? sql`` : sql`and pr = ${pullRequest}`}
          ${before === undefined ? sql`` : sql`and created_at < ${before}`}
          order by created_at desc limit ${Math.min(limit ?? 50, 200)}`);

          return { seq: live.seq(), runs: yield* listed(rows) };
        }),
      run: ({ id }) => detail(id),
      logs: ({ runId, step, follow, limit, before }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const row = yield* db(Rows.loadRun(runId));

            if (row === undefined) return Stream.fail(unknownRun(runId));

            // Live has all of a step that started since it began; storage has the start of one that started
            // before, as a restart's adopted steps. Live is read after each query answers, so the lines that
            // arrive meanwhile are in the page, and a step Live let go of meanwhile reads from storage.
            const started =
              step === undefined ? null : (yield* db(Rows.loadStep(runId, step)))?.started_at;

            const kept = live.lines(runId, step);
            const most = Math.max(0, limit ?? 5000);

            const stored = (page: { readonly limit?: number; readonly before?: number }) =>
              telemetry.logs({ run: runId, ...(step === undefined ? {} : { step }), ...page });

            // Telling which of Live's lines storage has already takes the whole log, so a page is enough only
            // while Live has no lines of it.
            const read = Effect.gen(function* () {
              const page =
                kept.length > 0
                  ? undefined
                  : yield* stored({ limit: most, ...(before === undefined ? {} : { before }) });

              const { start, lines } =
                page === undefined || live.lines(runId, step).length > 0 ? yield* stored({}) : page;

              return { first: start, all: combine(live.lines(runId, step), lines) };
            });

            // `first` is the index of the first of `all`.
            const { first, all } =
              step !== undefined && kept.length > 0 && (started ?? 0) >= live.since
                ? { first: 0, all: kept }
                : yield* read;

            const total = first + all.length;
            const end = Math.max(first, Math.min(before ?? total, total));
            const start = Math.max(first, end - most);

            const page = all
              .slice(start - first, end - first)
              .map((line, i): Domain.LogEntry => ({ ...line, index: start + i }));

            const following =
              step === undefined ? !Domain.ended.has(row.status) : live.running(runId, step);

            const tail =
              follow === true && before === undefined && following
                ? live.follow(runId, step).pipe(
                    Stream.mapAccum(
                      () => total,
                      (index, line) => [index + 1, [{ ...line, index }]] as const,
                    ),
                  )
                : Stream.empty;

            return Stream.concat(Stream.fromIterable(page), tail);
          }),
        ),
      deployments: ({ project, host, limit }) =>
        db(sql<Rows.DeploymentRow>`
        select * from deployments where project = ${project} ${host === undefined ? sql`` : sql`and host = ${host}`}
        order by at desc limit ${Math.min(limit ?? 50, 500)}`).pipe(
          Effect.map((rows) => rows.map(Rows.deployment)),
        ),
      trace: ({ runId }) =>
        Effect.gen(function* () {
          const row = yield* db(Rows.loadRun(runId));

          if (row === undefined) return yield* unknownRun(runId);
          const spans = yield* telemetry.trace(row.trace_id);

          return spans.length > 0 ? spans : yield* journalSpans(runId);
        }),
      stepStats: ({ project, step }) =>
        Effect.gen(function* () {
          const rows = yield* db(sql<{
            run_id: string;
            status: Domain.StepStatus;
            started_at: number | null;
            finished_at: number;
            queued_at: number | null;
          }>`
          select steps.run_id, steps.status, steps.started_at, steps.finished_at, steps.queued_at from steps
          join runs on runs.id = steps.run_id
          where runs.project = ${project} and steps.name = ${step} and steps.finished_at is not null
          order by steps.finished_at desc limit 50`);

          return {
            project,
            step,
            samples: [...rows].toReversed().map((r) => ({
              runId: r.run_id,
              status: r.status,
              durationMs: r.started_at === null ? null : r.finished_at - r.started_at,
              queueMs:
                r.queued_at === null || r.started_at === null ? null : r.started_at - r.queued_at,
              reused: r.status === "reused",
              finishedAt: r.finished_at,
            })),
          } satisfies Domain.StepStats;
        }),
      stepMetrics: ({ runId, step }) =>
        Effect.succeed({
          samples: jobs
            .active()
            .filter(
              (j) => j.spec._tag === "Step" && j.spec.run.id === runId && j.spec.step === step,
            )
            .flatMap((j) => j.samples),
        } satisfies Domain.Metrics),
      testHistory: ({ project, suite, name }) =>
        Effect.gen(function* () {
          const rows =
            yield* db(sql<Rows.TestRow>`select * from tests where project = ${project} and suite = ${suite} and name = ${name}
          and superseded = 0 order by created_at desc limit 30`);

          const flaky = (yield* flakyKeys(project, [{ suite, name }])).size > 0;

          return rows.map((r) => Rows.testResult(r, flaky));
        }),
      trigger: ({ project, branch, inputs, schedule }) =>
        Effect.gen(function* () {
          const p = enrolled.get(project);

          if (p === undefined) return yield* NotFound.make({ what: `project ${project}` });

          if (schedule !== undefined) {
            const known = yield* db(
              sql<{
                cron: string;
              }>`select cron from schedules where project = ${project} and cron = ${schedule}`,
            );

            if (known.length === 0)
              return yield* Refused.make({ reason: `${project} has no schedule ${schedule}` });
          }

          const target = schedule === undefined ? (branch ?? p.defaultBranch) : p.defaultBranch;
          const sha = yield* hosting.head(p.repo, target);

          const event: Domain.Event =
            schedule !== undefined
              ? { _tag: "Schedule", cron: schedule }
              : inputs === undefined
                ? { _tag: "Push", branch: target }
                : { _tag: "Manual", inputs, branch: target };

          return yield* runs
            .create({ project, event, sha })
            .pipe(Effect.mapError((e) => Refused.make({ reason: e.message })));
        }),
      audit: ({ project, request }) =>
        enrolled.get(project) === undefined
          ? Effect.fail(NotFound.make({ what: `project ${project}` }))
          : Effect.gen(function* () {
              const key = request === undefined ? undefined : JSON.stringify([project, request]);

              let done =
                (key === undefined ? undefined : requested.get(key)) ?? audits.get(project);

              if (done === undefined) {
                const started = Deferred.makeUnsafe<ReadonlyArray<Domain.AuditMismatch>>();
                done = started;
                audits.set(project, started);

                yield* runs.audit(project).pipe(
                  Effect.exit,
                  Effect.flatMap((exit) => Deferred.done(started, exit)),
                  Effect.ensuring(Effect.sync(() => audits.delete(project))),
                  Effect.forkIn(scope),
                );
              }

              if (key !== undefined && !requested.has(key)) {
                requested.set(key, done);

                yield* Deferred.await(done).pipe(
                  Effect.exit,
                  Effect.andThen(Effect.sleep("10 minutes")),
                  Effect.ensuring(Effect.sync(() => requested.delete(key))),
                  Effect.forkIn(scope),
                );
              }

              return yield* Deferred.await(done);
            }),
      check: ({ repo, ref, sha, background }) =>
        Effect.gen(function* () {
          if (!ref.startsWith("calder/check/"))
            return yield* Refused.make({ reason: "checks are pushed under calder/check/" });

          if (ref.startsWith("calder/check/train-"))
            return yield* Refused.make({ reason: "calder/check/train- is the merge queue's" });
          const p = yield* enrolled.byRepo(repo, { sha });

          if (p === undefined) return yield* NotFound.make({ what: `a project for ${repo}` });

          // A check runs only what its ref has at the forge.
          yield* mirror
            .fetch(p.name)
            .pipe(
              Effect.mapError((e) =>
                Refused.make({ reason: `Calder couldn't fetch ${repo}: ${e.message}` }),
              ),
            );

          if ((yield* mirror.ref(p.name, `refs/${ref}`)) !== sha)
            return yield* Refused.make({
              reason: `refs/${ref} of ${repo} doesn't point at ${sha}: push the commit there first, as calder check does, or check again if a newer check replaced it`,
            });

          const event: Domain.Event = {
            _tag: "Check",
            ref,
            base: p.defaultBranch,
            ...(background === true ? { background } : {}),
          };

          return yield* runs
            .create({ project: p.name, event, sha })
            .pipe(Effect.mapError((e) => Refused.make({ reason: e.message })));
        }),
      merge: ({ project, pr }) =>
        merges
          .request(project, pr)
          .pipe(Effect.mapError((e) => Refused.make({ reason: e.reason }))),
      merges: ({ project }) => merges.list(project),
      mergeQueue: ({ project }) => merges.queue(project),
      cancel: ({ runId }) =>
        Effect.gen(function* () {
          const row = yield* db(Rows.loadRun(runId));

          if (row === undefined) return yield* unknownRun(runId);

          if (!["queued", "planning", "running"].includes(row.status))
            return yield* Refused.make({ reason: `run is ${row.status}` });
          yield* runs.cancel(runId, "cancelled from the UI");
        }),
      rerun: ({ runId, force }) =>
        runs
          .rerun(runId, { force: force === true })
          .pipe(
            Effect.mapError((e) =>
              e.message.startsWith("no run")
                ? NotFound.make({ what: runId })
                : Refused.make({ reason: e.message }),
            ),
          ),
    };
  }),
);
