import * as Cron from "effect/Cron";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { Agents } from "./Agents.ts";
import { Gitea } from "./Gitea.ts";
import { type Project, Projects } from "./Projects.ts";
import { Runs } from "./Workflow.ts";

interface Schedule {
  readonly project: Project;
  readonly text: string;
  readonly cron: Cron.Cron;
}

/**
 * Starts the runs of `On.schedule` rules. The schedules come from the last plan of each default branch.
 * Ticks that passed while the controller was down, as during a restart, start one run once it is back
 * (`catchUp`), however many it missed. A schedule that comes due while a trusted run of its branch head's
 * commit hasn't ended, such as the push run of the commit, waits until none is left, checked every minute,
 * and a tick whose commit a run of the same schedule still runs is dropped: on 27 Nov fleet's hourly
 * schedule started two runs on a commit whose push run still evaluated, and both took evaluation slots
 * from every run behind them. A run that only waits for hosts whose agents are away (`waitsForAway`) holds
 * up no other schedule: on 8 Dec fleet's push run waited 4.5 hours for mbp, and its hourly and daily
 * schedules with it.
 */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const gitea = yield* Gitea;
  const runs = yield* Runs;
  const projects = yield* Projects;
  const agents = yield* Agents;

  const schedule = (row: {
    readonly project: string;
    readonly cron: string;
  }): Schedule | undefined => {
    const project = projects.get(row.project);
    const cron = Cron.parse(row.cron);

    return project === undefined || cron._tag === "Failure"
      ? undefined
      : { project, text: row.cron, cron: cron.success };
  };

  const schedules = Effect.map(
    sql<{ project: string; cron: string }>`select project, cron from schedules`,
    (rows) =>
      rows.flatMap((row): ReadonlyArray<Schedule> => {
        const one = schedule(row);

        return one === undefined ? [] : [one];
      }),
  );

  /** Schedules that came due while their head's commit still ran, by project and cron. */
  const waiting = new Set<string>();
  const key = (schedule: Schedule) => `${schedule.project.name} ${schedule.text}`;
  /** One start of a project's schedules at a time, so the catch-up and a tick don't both find its commit idle. */
  const starting = new Map<string, Semaphore.Semaphore>();

  const lock = (project: string) => {
    let one = starting.get(project);

    if (one === undefined) {
      one = Semaphore.makeUnsafe(1);
      starting.set(project, one);
    }

    return one;
  };

  /**
   * Whether a run only waits for hosts whose agents are away, such as a deploy of a laptop that sleeps for
   * days: it runs, and each of its queued and running steps is a deploy of such a host. Its pending steps
   * wait for those, or as setups for the tasks that would ask for them. One whose upstream just ended is
   * queued within a few statements.
   */
  const waitsForAway = (run: { readonly id: string; readonly status: string }) =>
    Effect.gen(function* () {
      if (run.status !== "running") return false;

      const steps = yield* sql<{
        host: string | null;
      }>`select json_extract(spec, '$.deploy.host') as host
        from steps where run_id = ${run.id} and status in ('queued', 'running')`;

      for (const { host } of steps)
        if (host === null || !(yield* agents.hostAway(host))) return false;

      return steps.length > 0;
    });

  const start = (schedule: Schedule) =>
    Effect.gen(function* () {
      const { project } = schedule;
      const sha = yield* gitea.head(project.repo, project.defaultBranch);

      const unfinished = yield* sql<{ id: string; status: string; same: number }>`select id, status,
          json_extract(event, '$._tag') = 'Schedule' and json_extract(event, '$.cron') = ${schedule.text} as same
        from runs where project = ${project.name} and sha = ${sha} and trust = 'trusted'
          and status in ('queued', 'planning', 'running')
        order by same desc`;

      // Also while that run only waits for an away host: another would add a deploy that waits for it too.
      if (unfinished[0]?.same === 1) {
        waiting.delete(key(schedule));

        return yield* Effect.logInfo(
          `${project.name}'s schedule ${schedule.text} skips a tick: ${unfinished[0].id} still runs it on ${sha.slice(0, 12)}`,
        );
      }

      const busy = yield* Effect.findFirst(unfinished, (run) =>
        Effect.map(waitsForAway(run), (away) => !away),
      );

      if (Option.isSome(busy)) {
        if (!waiting.has(key(schedule)))
          yield* Effect.logInfo(
            `${project.name}'s schedule ${schedule.text} waits for ${busy.value.id}, which still runs ${sha.slice(0, 12)}`,
          );
        waiting.add(key(schedule));

        return;
      }

      if (unfinished.length > 0)
        yield* Effect.logInfo(
          `${project.name}'s schedule ${schedule.text} runs beside ${unfinished.map((r) => r.id).join(", ")}, which only wait for hosts whose agents are away`,
        );
      yield* runs.create({
        project: project.name,
        event: { _tag: "Schedule", cron: schedule.text },
        sha,
      });
      waiting.delete(key(schedule));
    }).pipe(
      lock(schedule.project.name).withPermits(1),
      Effect.catchCause((cause) =>
        Effect.logError(
          `starting ${schedule.project.name}'s schedule ${schedule.text} failed`,
          cause,
        ),
      ),
    );

  /** Starts the schedules due at `minute`, and those that wait if their head's commit no longer runs. */
  const tick = (minute: Date) =>
    Effect.gen(function* () {
      // Side by side, so one project's slow start holds up no other's.
      yield* Effect.forEach(
        (yield* schedules).filter((s) => Cron.match(s.cron, minute) || waiting.has(key(s))),
        start,
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.catchCause((cause) => Effect.logError("scheduler tick failed", cause)));

  /**
   * Starts each schedule once that had a tick, a minute the regular loop would have matched, after its
   * newest run that started by `at` and up to `at`. One that never ran has none.
   */
  const catchUp = (at: number) =>
    Effect.gen(function* () {
      // Read before any start, so neither a run the loop starts meanwhile nor retention changes them.
      const rows = yield* sql<{
        project: string;
        cron: string;
        ran: number | null;
      }>`select project, cron,
          (select max(created_at) from runs where runs.project = schedules.project
            and json_extract(event, '$._tag') = 'Schedule' and json_extract(event, '$.cron') = schedules.cron
            and created_at <= ${at}) as ran
        from schedules`;

      for (const row of rows) {
        const due = schedule(row);

        if (due === undefined || row.ran === null) continue;
        let missed: Date | undefined;

        for (
          let minute = row.ran - (row.ran % 60_000) + 60_000;
          minute <= at && missed === undefined;
          minute += 60_000
        )
          if (Cron.match(due.cron, minute)) missed = new Date(minute);

        if (missed === undefined) continue;
        yield* Effect.logInfo(
          `${row.project}'s schedule ${row.cron} was due at ${missed.toISOString()} while the controller was down, so it runs now`,
        );
        yield* start(due).pipe(
          Effect.catchCause((cause) =>
            Effect.logError(`catching up on ${row.project}'s schedule ${row.cron} failed`, cause),
          ),
        );
      }
    }).pipe(
      Effect.catchCause((cause) => Effect.logError("catching up on schedules failed", cause)),
    );

  return { tick, catchUp };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { tick, catchUp } = yield* make;
    const started = Date.now();

    // Wake a second into every minute, so a cron match uses the minute it was due. The catch-up takes the
    // ticks until `started`, and the first wake the minute after it.
    let from = started;

    yield* catchUp(started).pipe(Effect.forkScoped);

    yield* Effect.suspend(() => Effect.sleep(60_000 - (from % 60_000) + 1_000)).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const now = Date.now();

          return tick(new Date(now - (now % 60_000)));
        }),
      ),
      Effect.andThen(Effect.sync(() => (from = Date.now()))),
      Effect.forever,
      Effect.forkScoped,
    );
  }),
);
