import * as Cron from "effect/Cron";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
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
 * (`catchUp`), however many it missed.
 */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const gitea = yield* Gitea;
  const runs = yield* Runs;
  const projects = yield* Projects;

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

  const start = (schedule: Schedule) =>
    Effect.gen(function* () {
      const { project } = schedule;
      const sha = yield* gitea.head(project.repo, project.defaultBranch);
      yield* runs.create({
        project: project.name,
        event: { _tag: "Schedule", cron: schedule.text },
        sha,
      });
    });

  const tick = Effect.gen(function* () {
    const now = new Date();
    now.setSeconds(0, 0);

    for (const schedule of yield* schedules)
      if (Cron.match(schedule.cron, now)) yield* start(schedule);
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
      Effect.andThen(tick),
      Effect.andThen(Effect.sync(() => (from = Date.now()))),
      Effect.forever,
      Effect.forkScoped,
    );
  }),
);
