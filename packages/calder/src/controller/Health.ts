import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { Config } from "./Config.ts";
import * as Hosts from "./Hosts.ts";
import { Projects } from "./Projects.ts";
import * as Rows from "./Rows.ts";
import { Telemetry } from "./Telemetry.ts";

/**
 * What a run says about a step: it passed, or its task said that skipping is no failure; it failed;
 * nothing, since it died in a run that was cancelled or replaced, so nobody waits for it; or null, which
 * leaves what was known: it hasn't ended, or was blocked, cancelled or skipped as a stale deploy.
 */
type Outcome = "passed" | "failed" | "nothing" | null;

/** One run of a default branch, oldest first, with the outcome of each step that ended. */
export interface RunOutcomes {
  readonly id: string;
  readonly at: number;
  /** The event's tag: a step that left the pipeline is gone once a newer run of the same tag planned without it. */
  readonly tag: string;
  /** Planned: its steps are all there. Errored: it failed before it planned. */
  readonly plan: "planned" | "errored" | "pending";
  /** Loaded with only some of its steps, so a step it lacks may not have left the pipeline. */
  readonly partial: boolean;
  readonly steps: ReadonlyMap<string, { readonly outcome: Outcome; readonly at: number | null }>;
}

/** A step's failures in a row, from the first failed run to the newest, and whether a pass ended them. */
export interface Streak {
  readonly step: string;
  readonly since: number;
  readonly firstRun: string;
  readonly runs: number;
  /** A pass of the step comes before it in the runs read, so it can't have started earlier. */
  readonly settled: boolean;
  /** When it passed again or left the pipeline; null while it still fails. */
  readonly endedAt: number | null;
}

/** What a run that failed before it planned counts as, in parentheses so that no step of a ci.ts is likely to share it. */
export const planStep = "(plan)";

/** `stopped` says whether the step's run was cancelled or replaced. */
const outcomeOf = (status: string, errorTag: string | null, stopped: boolean): Outcome => {
  switch (status) {
    case "passed":
    case "reused":
      return "passed";
    case "skipped":
      return errorTag === Rows.skippedByTask ? "passed" : null;
    case "failed":
      return "failed";
    case "died":
      return stopped ? "nothing" : "failed";
    default:
      return null;
  }
};

/**
 * Each step's newest streak of failures over the runs of a default branch. Blocked steps neither fail
 * nor pass, so a deploy blocked by a failed build counts the build only. `open` names the
 * run each recorded open streak started in: a rerun of the step there has no outcome until it ends, so
 * the failure it had stands until then.
 */
export const streaks = (
  runs: ReadonlyArray<RunOutcomes>,
  open: ReadonlyMap<string, string> = new Map(),
): ReadonlyArray<Streak> => {
  const current = new Map<string, Streak & { readonly tag: string }>();
  const passed = new Set<string>();

  for (const run of runs) {
    const outcomes = [...run.steps].map(
      ([step, s]) =>
        [step, s.outcome ?? (open.get(step) === run.id ? "failed" : null), s.at ?? run.at] as const,
    );

    if (run.plan !== "pending")
      outcomes.push([planStep, run.plan === "planned" ? "passed" : "failed", run.at]);

    for (const [step, outcome, at] of outcomes) {
      const streak = current.get(step);

      if (outcome === "failed") {
        current.set(
          step,
          streak === undefined || streak.endedAt !== null
            ? {
                step,
                since: at,
                firstRun: run.id,
                runs: 1,
                endedAt: null,
                settled: passed.has(step),
                tag: run.tag,
              }
            : { ...streak, runs: streak.runs + 1, tag: run.tag },
        );
      } else if (outcome === "passed") {
        passed.add(step);

        if (streak !== undefined && streak.endedAt === null)
          current.set(step, { ...streak, endedAt: at });
      }
    }

    // A step that left the pipeline ends its streak with the first run of the same event planned without it.
    if (run.plan === "planned" && !run.partial) {
      for (const streak of current.values()) {
        if (
          streak.endedAt === null &&
          streak.tag === run.tag &&
          streak.step !== planStep &&
          !run.steps.has(streak.step)
        ) {
          current.set(streak.step, { ...streak, endedAt: run.at });
        }
      }
    }
  }

  return [...current.values()].map(({ tag: _, ...streak }) => streak);
};

type Loaded = RunOutcomes & { steps: Map<string, { outcome: Outcome; at: number | null }> };

/**
 * The steps whose oldest outcome among `runs` is a failure, so their streak may have started earlier, and
 * those of `follow` without an outcome there yet.
 */
const unsettled = (runs: ReadonlyArray<Loaded>, follow: ReadonlyArray<string>) => {
  const oldest = new Map<string, "passed" | "failed">();

  for (const run of runs.toReversed()) {
    if (run.plan !== "pending") oldest.set(planStep, run.plan === "planned" ? "passed" : "failed");

    for (const [step, { outcome }] of run.steps)
      if (outcome === "passed" || outcome === "failed") oldest.set(step, outcome);
  }

  return [
    ...[...oldest].flatMap(([step, outcome]) => (outcome === "failed" ? [step] : [])),
    ...follow.filter((step) => !oldest.has(step)),
  ];
};

/**
 * The trusted runs of a project's default branch since `from`, oldest first: the newest `page` with all
 * their steps, and older ones with only the steps that failed in the oldest run loaded so far, until each
 * of those passed or the runs end. Most steps passed in the newest runs, so this reads little. `follow` are
 * steps to find even when the newest runs lack them, such as a failing step only a nightly schedule runs.
 */
export const load = (
  project: string,
  branch: string,
  from: number,
  page = 30,
  follow: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runs: Array<Loaded> = [];
    let wanted: ReadonlyArray<string> | null = null;

    while (wanted === null || wanted.length > 0) {
      const before = runs[0]?.at ?? Number.MAX_SAFE_INTEGER;
      const names = wanted?.filter((name) => name !== planStep);

      // A run stopped after one of its steps failed ends as failed, and keeps why it was stopped. The tag of a
      // skipped step is read on its own, so the index answers for every other step: their rows are large.
      const rows = yield* sql<{
        id: string;
        created_at: number;
        status: string;
        stopped: number;
        planned_at: number | null;
        tag: string;
        name: string | null;
        step_status: string | null;
        error_tag: string | null;
        finished_at: number | null;
      }>`select r.id, r.created_at, r.status, r.planned_at, json_extract(r.event, '$._tag') as tag,
          r.status = 'cancelled' or (r.status = 'failed' and r.error is not null) as stopped,
          s.name, s.status as step_status, s.finished_at,
          case when s.status = 'skipped' then
            (select error_tag from steps where run_id = s.run_id and name = s.name) end as error_tag
        from (select * from runs where project = ${project} and branch = ${branch} and trust = 'trusted'
          and created_at >= ${from} and created_at < ${before} order by created_at desc limit ${wanted === null ? page : page * 4}) r
        left join steps s on s.run_id = r.id ${names === undefined ? sql`` : names.length === 0 ? sql`and 0` : sql`and ${sql.in("s.name", names)}`}
        order by r.created_at, r.id, s.position, s.name`;

      if (rows.length === 0) break;
      const older: Array<Loaded> = [];

      for (const row of rows) {
        let run = older.at(-1);

        if (run?.id !== row.id) {
          run = {
            id: row.id,
            at: row.created_at,
            tag: row.tag,
            plan:
              row.planned_at !== null
                ? "planned"
                : row.status === "errored"
                  ? "errored"
                  : "pending",
            partial: wanted !== null,
            steps: new Map(),
          };
          older.push(run);
        }

        if (row.name !== null)
          run.steps.set(row.name, {
            outcome: outcomeOf(row.step_status ?? "", row.error_tag, row.stopped === 1),
            at: row.finished_at,
          });
      }

      runs.unshift(...older);
      wanted = unsettled(runs, follow);
    }

    return runs;
  });

/**
 * Gives each streak the start recorded for its step while the runs read can't tell where it started, so
 * a streak older than retention keeps its labels, or while it started in the same run, so a rerun of its
 * first failed step doesn't make it a second alert. Records each streak's start and end. Open streaks
 * that `list` lacks, whose step had no outcome in the runs read, end at `now`.
 */
export const anchored = (project: string, list: ReadonlyArray<Streak>, now: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql<{
      step: string;
      first_run: string;
      since: number;
      ended_at: number | null;
    }>`select step, first_run, since, ended_at
      from streak_starts where project = ${project}`;

    const stored = new Map(rows.map((row) => [row.step, row]));

    // An ended streak that started in an older run than the recorded one is an older streak, which the runs
    // show again once a rerun passed the recorded one's failures: the record stays, and ends below if it
    // was open. Runs' steps finish out of order, so their runs' numbers (Workflow `create`) tell which is older.
    const number = (run: string) => Number(run.slice(run.lastIndexOf("-") + 1));

    const newer = list.filter((streak) => {
      const row = stored.get(streak.step);

      return (
        row === undefined ||
        streak.endedAt === null ||
        number(streak.firstRun) >= number(row.first_run)
      );
    });

    const result = yield* Effect.forEach(newer, (streak) =>
      Effect.gen(function* () {
        const row = stored.get(streak.step);

        // An open row is this streak if it started in the same run, even when a rerun of the step moved its
        // finish, or if the runs read can't tell where this one started. An ended one is if it ended at the
        // same pass, even when a rerun moved its first failure.
        const same =
          row !== undefined &&
          (row.ended_at === null
            ? row.first_run === streak.firstRun || !streak.settled
            : row.ended_at === streak.endedAt);

        const start = same
          ? { firstRun: row.first_run, since: row.since }
          : { firstRun: streak.firstRun, since: streak.since };

        if (row?.first_run !== start.firstRun || row.ended_at !== streak.endedAt) {
          yield* sql`insert into streak_starts (project, step, first_run, since, ended_at)
            values (${project}, ${streak.step}, ${start.firstRun}, ${start.since}, ${streak.endedAt})
            on conflict (project, step) do update set first_run = excluded.first_run, since = excluded.since, ended_at = excluded.ended_at`;
        }

        return { ...streak, ...start };
      }),
    );

    const listed = new Set(newer.map((s) => s.step));

    const lost = rows
      .filter((row) => row.ended_at === null && !listed.has(row.step))
      .map((row) => row.step);

    if (lost.length > 0)
      yield* sql`update streak_starts set ended_at = ${now} where project = ${project} and ${sql.in("step", lost)}`;

    return result;
  });

/**
 * When each step of the default branch's pipeline last passed or was reused in a trusted run since `from`,
 * or `from` for one that didn't. The steps are those of the newest planned run of each event, each cron
 * its own, so a step that left the pipeline drops out. A deploy that passes only when its target runs the
 * default branch's build says how long that target has lagged.
 */
export const lastPassed = (project: string, branch: string, from: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // Each step's newest pass comes from the steps_passed index, newest first, so this reads a few index
    // entries per step name instead of every step of a month of runs.
    return yield* sql<{ step: string; at: number }>`with trusted as materialized (
        select id, created_at, planned_at, json_extract(event, '$._tag') || coalesce(json_extract(event, '$.cron'), '') as tag from runs
        where project = ${project} and branch = ${branch} and trust = 'trusted' and created_at >= ${from}),
      newest as (
        select id from (select id, rank() over (partition by tag order by created_at desc) as n from trusted where planned_at is not null)
        where n = 1),
      current as (select distinct name from steps where run_id in (select id from newest))
      select c.name as step, coalesce((select s.finished_at from steps s
          where s.name = c.name and s.status in ('passed', 'reused') and s.run_id in (select id from trusted)
          order by s.finished_at desc limit 1), ${from}) as at
      from current c order by c.name`;
  });

/** A recovered streak's series stays at 0 this long, so the alert resolves even if a scrape missed the change. */
const keepRecovered = 86_400_000;

/**
 * Each step's streak over the trusted runs of the default branch since `from`, with the labels it keeps,
 * and each recorded one that recovered within `keepRecovered`, which the runs may no longer show: a
 * rerun that passed its only failure, or runs past the ones read.
 */
export const failing = (project: string, branch: string, from: number, now: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const open = yield* sql<{
      step: string;
      first_run: string;
    }>`select step, first_run from streak_starts where project = ${project} and ended_at is null`;

    const runs = yield* load(
      project,
      branch,
      from,
      30,
      open.map((row) => row.step),
    );

    const list = yield* anchored(
      project,
      streaks(runs, new Map(open.map((row) => [row.step, row.first_run]))),
      now,
    );

    const listed = new Set(list.map((streak) => streak.step));

    const recovered = yield* sql<{
      step: string;
      first_run: string;
      since: number;
      ended_at: number;
    }>`select step, first_run, since, ended_at from streak_starts
      where project = ${project} and ended_at > ${now - keepRecovered}`;

    return [
      ...list,
      ...recovered
        .filter((row) => !listed.has(row.step))
        .map((row): Streak => ({
          step: row.step,
          since: row.since,
          firstRun: row.first_run,
          runs: 0,
          settled: true,
          endedAt: row.ended_at,
        })),
    ];
  });

/**
 * Each host in `deploys` (Config `agents.deploys`)'s gauges, by host: its newest generation (0 before any
 * promotion), whether that generation's apply failed (1) and only a newer promotion goes on, and how many
 * seconds it hasn't run it (Hosts `driftSince`). A report from an agent that deployed the host before the
 * config named another says nothing of now.
 */
export const hostGauges = (
  deploys: Readonly<Record<string, { readonly agent: string }>>,
  wants: ReadonlyArray<Hosts.Desired>,
  newest: ReadonlyMap<string, ReadonlyArray<Hosts.Switch>>,
  reports: ReadonlyArray<Hosts.Kept>,
  now: number,
) =>
  Object.entries(deploys).map(([host, { agent }]) => {
    const want = wants.find((d) => d.host === host);
    const recent = newest.get(host) ?? [];

    const since = Hosts.driftSince(
      want,
      recent,
      reports.find((r) => r.host === host && r.agent === agent),
    );

    return {
      host,
      generation: want?.generation ?? 0,
      failed: recent.some(
        (s) => s.kind === "apply" && s.generation === want?.generation && s.status === "failed",
      )
        ? 1
        : 0,
      // A laptop asleep loses its apply's worker; only deaths on the host say its system can't apply.
      died: Hosts.diedInARow(
        want,
        recent.filter((s) => !s.agentWent),
      ),
      drift: since === null ? 0 : Math.max(0, Math.floor((now - since) / 1000)),
    };
  });

const when = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

/**
 * Exports `calder_failing_runs` per step of each default branch: how many of its trusted runs in a row the
 * step failed in, 0 once it passed again. Infra's alert on it messages Hauke once per streak and once more
 * when it ends. Its labels name when and where the streak started, so they hold still while it lasts. Each
 * host agents deploy gets `calder.host.generation`, `calder.host.apply_failed`, `calder.host.apply_died` and
 * `calder.host.drift_seconds` (`hostGauges`).
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* Config;
    const projects = yield* Projects;
    const telemetry = yield* Telemetry;
    const sql = yield* SqlClient.SqlClient;
    const link = (run: string) => `${config.publicUrl.replace(/\/$/, "")}/#/run/${run}`;

    const tick = Effect.gen(function* () {
      const now = Date.now();
      const points = [];
      const passes = [];

      for (const project of projects.all()) {
        const from = now - config.retention.days * 86_400_000;

        const list = yield* failing(project.name, project.defaultBranch, from, now).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );

        for (const { step, at } of yield* lastPassed(
          project.name,
          project.defaultBranch,
          from,
        ).pipe(Effect.provideService(SqlClient.SqlClient, sql))) {
          passes.push({
            attributes: { project: project.name, step },
            value: Math.floor(at / 1000),
          });
        }

        for (const streak of list) {
          if (streak.endedAt !== null && now - streak.endedAt > keepRecovered) continue;
          points.push({
            attributes: {
              project: project.name,
              step: streak.step,
              since: when.format(streak.since),
              first_run: streak.firstRun,
              url: link(streak.firstRun),
            },
            value: streak.endedAt === null ? streak.runs : 0,
          });
        }
      }

      yield* telemetry.gauge(
        "calder.failing_runs",
        "Runs of the default branch in a row in which the step failed; 0 once it passed again",
        points,
      );
      yield* telemetry.gauge(
        "calder.step.last_passed",
        "Unix seconds when the step last passed in a trusted run of the default branch; the retention window's start if it didn't",
        passes,
      );

      const deploys = config.agents?.deploys ?? {};

      const read = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
        Effect.provideService(effect, SqlClient.SqlClient, sql);

      const hosts = hostGauges(
        deploys,
        yield* read(Hosts.desired),
        new Map(
          yield* Effect.forEach(Object.keys(deploys), (host) =>
            Effect.map(read(Hosts.switches(host)), (recent) => [host, recent] as const),
          ),
        ),
        yield* read(Hosts.list),
        now,
      );

      yield* telemetry.gauge(
        "calder.host.generation",
        "The host's newest promoted generation, which its reconciler applies; 0 before any",
        hosts.map((h) => ({ attributes: { host: h.host }, value: h.generation })),
      );
      yield* telemetry.gauge(
        "calder.host.apply_failed",
        "1 while the host's newest generation failed to apply there and only a newer promotion goes on, else 0",
        hosts.map((h) => ({ attributes: { host: h.host }, value: h.failed })),
      );
      yield* telemetry.gauge(
        "calder.host.apply_died",
        "How many applies of the host's newest generation died on the host in a row, such as for a system the binary cache couldn't serve, while its reconciler goes on retrying; workers lost because the agent went don't count; 0 once one applied or failed",
        hosts.map((h) => ({ attributes: { host: h.host }, value: h.died })),
      );
      yield* telemetry.gauge(
        "calder.host.drift_seconds",
        "Seconds the host hasn't run its newest generation, by its newest switch or a reading its agent took after it; 0 while it runs it",
        hosts.map((h) => ({ attributes: { host: h.host }, value: h.drift })),
      );
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("exporting failing steps failed", cause)),
    );

    yield* tick.pipe(
      Effect.repeat(Schedule.spaced("1 minute")),
      Effect.delay("20 seconds"),
      Effect.forkScoped,
    );
  }),
);
