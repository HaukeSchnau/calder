import type { Domain } from "@calder-ci/api";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type { ApplyJob, HostSystem, JobEvent, JobResult, Probes } from "#/Protocol.ts";
import * as Counters from "./Counters.ts";
import { Jobs } from "./Jobs.ts";
import { Leases } from "./Leases.ts";

/** What a host's deploying agent last reported: null `system` when it sent none. */
export interface Report {
  readonly host: string;
  readonly agent: string;
  readonly system: HostSystem | null;
  readonly reportedAt: number;
}

/** Records what `agent`, the one that deploys `host`, reported on connecting. */
export const report = (state: Report) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { host, agent, system, reportedAt } = state;

    yield* sql`insert into host_states (host, running, profile, agent, reported_at)
      values (${host}, ${system?.running ?? null}, ${system?.profile ?? null}, ${agent}, ${reportedAt})
      on conflict (host) do update set running = excluded.running, profile = excluded.profile,
        agent = excluded.agent, reported_at = excluded.reported_at`;
  });

/**
 * Every host in `deploys` (Config `agents.deploys`), with its agent's connection as `agents` (Agents `usage`)
 * says, and the last switch its reconciler started (`applies`).
 */
export const view = (
  deploys: Readonly<Record<string, { readonly agent: string }>>,
  reports: ReadonlyArray<Report>,
  agents: ReadonlyArray<{
    readonly name: string;
    readonly connected: boolean;
    readonly leftAt: number | null;
  }>,
  applies: ReadonlyArray<Domain.HostApply & { readonly host: string }> = [],
): ReadonlyArray<Domain.HostState> => {
  const reported = new Map(reports.map((r) => [r.host, r]));

  return Object.entries(deploys)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([host, { agent }]) => {
      // A report from the agent that deployed the host before the config named another says nothing of now.
      const state = reported.get(host)?.agent === agent ? reported.get(host) : undefined;
      const usage = agents.find((a) => a.name === agent);

      return {
        host,
        agent,
        connected: usage?.connected ?? false,
        leftAt: usage?.leftAt ?? null,
        running: state?.system?.running ?? null,
        profile: state?.system?.profile ?? null,
        reportedAt: state?.reportedAt ?? null,
        apply: applies.find((a) => a.host === host) ?? null,
      };
    });
};

/** Each host's last switch its reconciler started. */
export const lastApplies = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    host: string;
    kind: Domain.HostApply["kind"];
    system: string;
    generation: number;
    status: Domain.HostApply["status"];
    reason: string;
    run_id: string | null;
    step: string | null;
    started_at: number;
    ended_at: number | null;
  }>`select host, kind, system, generation, status, reason, run_id, step, started_at, ended_at
    from host_applies where id in (select max(id) from host_applies group by host)`;

  return rows.map((r) => ({
    host: r.host,
    kind: r.kind,
    system: r.system,
    generation: r.generation,
    status: r.status,
    reason: r.reason,
    run: r.run_id,
    step: r.step,
    startedAt: r.started_at,
    endedAt: r.ended_at,
  }));
});

/** Every host's last report, by host. */
export const list = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    host: string;
    running: string | null;
    profile: string | null;
    agent: string;
    reported_at: number;
  }>`select host, running, profile, agent, reported_at from host_states order by host`;

  return rows.map((r): Report => ({
    host: r.host,
    agent: r.agent,
    system:
      r.running === null || r.profile === null ? null : { running: r.running, profile: r.profile },
    reportedAt: r.reported_at,
  }));
});

/** A trial a run's step asks for (`Deploy.trial`). */
export interface Trial {
  readonly host: string;
  readonly system: string;
  readonly probes: Probes;
  readonly run: string;
  readonly step: string;
  /** Hears the trial's log. */
  readonly onEvent: (event: JobEvent) => Effect.Effect<void>;
  /** Runs once the host's agent took the trial, or at once for one it already runs. */
  readonly onStart: Effect.Effect<void>;
  /** Hears what the trial waits for, and null once it doesn't. */
  readonly onWaiting: (reason: string | null) => Effect.Effect<void>;
  /**
   * Completes once the run no longer wants the trial, as when it is cancelled: one no agent took yet is
   * withdrawn, and one that started is waited for.
   */
  readonly stop: Effect.Effect<void>;
}

/**
 * One reconciler per host, the only place that starts a switch of a host other than `Deploy.host`'s:
 * an Apply job on the agent that deploys the host, one at a time per host, each recorded in `host_applies`
 * from the moment the agent took it. A restarted controller follows the Apply jobs its agents still run,
 * so a switch never starts beside another. Only trials (`Deploy.trial`) start them for now.
 */
export class Hosts extends Context.Service<
  Hosts,
  {
    /**
     * Runs a trial once no other switch of its host runs, under the fence the host already has, and waits
     * for its outcome: the worker's result, Died for a worker that was lost, or null for one withdrawn
     * (`stop`). The same step asking again, as after a restart, waits for the same trial or gets its
     * outcome. Interrupting the wait withdraws a trial no agent took yet; one that started finishes.
     */
    readonly trial: (trial: Trial) => Effect.Effect<JobResult | null>;
    /**
     * Waits until the host's reconciler runs no switch, running `waiting` first if it would wait.
     * `Deploy.host` waits for it while it holds the host's lease, which the reconciler waits for in turn,
     * so the two never switch a host at once.
     */
    readonly idle: (host: string, waiting: Effect.Effect<void>) => Effect.Effect<void>;
  }
>()("calder/controller/Hosts") {}

/** What the reconcilers need of the rest of the controller, which a test fakes. */
export interface World {
  /** Starts an Apply job on its host's agent and waits for its result (Jobs `run`), however long the host is away. */
  readonly run: (
    spec: ApplyJob,
    options: {
      readonly onEvent: (event: JobEvent) => Effect.Effect<void>;
      /** Runs once the agent took the job, before it hears of it. */
      readonly onPlacing: (job: string) => Effect.Effect<void>;
      readonly onWaiting: (reason: string) => Effect.Effect<void>;
    },
  ) => Effect.Effect<{ readonly result: JobResult; readonly id: string }>;
  /** The Apply jobs whose workers ran on while the controller restarted (Jobs `adopted`). */
  readonly adopted: () => ReadonlyArray<{ readonly id: string; readonly spec: ApplyJob }>;
  /** Follows an adopted Apply job to its result (Jobs `reattach`). */
  readonly reattach: (
    id: string,
    onEvent: (event: JobEvent) => Effect.Effect<void>,
  ) => Effect.Effect<JobResult>;
  /** Drops an Apply job's result from the journal once its outcome is recorded (Jobs `keepsResult`). */
  readonly forget: (id: string) => Effect.Effect<void>;
  /** Whether a `Deploy.host` holds the host's lease. */
  readonly leased: (host: string) => boolean;
  /** Completes once no `Deploy.host` holds the host's lease. */
  readonly unleased: (host: string) => Effect.Effect<void>;
}

/** The counter host leases draw their fences from (Leases), and so every fence a host deployed with. */
const fenceOf = (host: string) => `fence:host:${host}`;

/** A step's events, kept until a step listens, as after a restart. */
const listener = () => {
  const buffer: Array<JobEvent> = [];
  let target: ((event: JobEvent) => Effect.Effect<void>) | undefined;

  return {
    emit: (event: JobEvent) =>
      Effect.suspend(() => target?.(event) ?? Effect.sync(() => void buffer.push(event))),
    listen: (onEvent: (event: JobEvent) => Effect.Effect<void>) =>
      Effect.gen(function* () {
        while (buffer.length > 0) yield* onEvent(buffer.shift()!);
        target = onEvent;
      }),
  };
};

/** How a worker's result counts for the host: a lost worker, or one that died, switched nothing for sure. */
const statusOf = (result: JobResult) =>
  result._tag === "Passed"
    ? { status: "applied", reason: "" }
    : result._tag === "Failed"
      ? { status: "failed", reason: result.message }
      : { status: "died", reason: "message" in result ? result.message : result._tag };

export const make = (world: World) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const scope = yield* Scope.Scope;

    const db = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    // One switch at a time per host.
    const locks = new Map<string, Semaphore.Semaphore>();

    const lock = (host: string) => {
      let one = locks.get(host);

      if (one === undefined) {
        one = Semaphore.makeUnsafe(1);
        locks.set(host, one);
      }

      return one;
    };

    interface Attempt {
      readonly outcome: Deferred.Deferred<JobResult>;
      readonly listener: ReturnType<typeof listener>;
      /** Its agent took it, so it finishes whoever waits. */
      placed: boolean;
      /** The step that waits: told once the agent took it. */
      started: Effect.Effect<void>;
      fiber: Fiber.Fiber<void> | undefined;
    }

    // The trials this controller follows, by run and step.
    const attempts = new Map<string, Attempt>();
    const keyOf = (run: string, step: string) => `${run}\0${step}`;

    const opened = (spec: ApplyJob, job: string) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* db(sql`insert into host_applies (host, kind, generation, system, job, run_id, step, status, started_at)
          values (${spec.host}, ${spec.trial === null ? "apply" : "trial"}, ${spec.fence}, ${spec.system}, ${job},
            ${spec.trial?.run ?? null}, ${spec.trial?.step ?? null}, 'applying', ${now})
          on conflict (job) do nothing`);
      });

    /** Records the outcome of `job`, and what its step gets: a lost worker's says what the host runs. */
    const closed = (spec: ApplyJob, job: string, result: JobResult) =>
      Effect.gen(function* () {
        const { status, reason: said } = statusOf(result);

        const [state] =
          result._tag === "Lost"
            ? yield* db(
                sql<{
                  running: string | null;
                }>`select running from host_states where host = ${spec.host}`,
              )
            : [];

        const reason =
          state?.running === null || state?.running === undefined
            ? said
            : `${said}; ${spec.host} runs ${state.running}`;

        const outcome: JobResult =
          result._tag === "Lost" ? { _tag: "Died", message: reason } : result;

        const now = yield* Clock.currentTimeMillis;
        yield* db(sql`update host_applies set status = ${status}, reason = ${reason}, result = ${JSON.stringify(outcome)},
          ended_at = ${now} where job = ${job}`);
        yield* world.forget(job);

        return outcome;
      });

    // Apply jobs whose workers ran on while the controller restarted: followed before anything else may
    // switch their hosts. A row whose worker none runs any more ended unseen.
    const adopted = world.adopted();
    const now = yield* Clock.currentTimeMillis;

    const open = yield* db(
      sql<{ job: string }>`select job from host_applies where status = 'applying'`,
    );

    for (const { job } of open.filter((o) => !adopted.some((a) => a.id === o.job)))
      yield* db(sql`update host_applies set status = 'died', ended_at = ${now},
        reason = 'the controller restarted, and no agent runs its worker any more' where job = ${job}`);

    for (const { id, spec } of adopted) {
      yield* opened(spec, id);
      yield* lock(spec.host).take(1);

      const attempt: Attempt = {
        outcome: Deferred.makeUnsafe(),
        listener: listener(),
        placed: true,
        started: Effect.void,
        fiber: undefined,
      };

      const key = spec.trial === null ? undefined : keyOf(spec.trial.run, spec.trial.step);

      if (key !== undefined) attempts.set(key, attempt);
      attempt.fiber = yield* world.reattach(id, attempt.listener.emit).pipe(
        Effect.flatMap((result) => closed(spec, id, result)),
        Effect.flatMap((outcome) => Deferred.succeed(attempt.outcome, outcome)),
        Effect.ensuring(
          lock(spec.host)
            .release(1)
            .pipe(Effect.andThen(Effect.sync(() => key !== undefined && attempts.delete(key)))),
        ),
        Effect.asVoid,
        Effect.forkIn(scope),
      );
    }

    const start = (trial: Trial, key: string) =>
      Effect.gen(function* () {
        const attempt: Attempt = {
          outcome: Deferred.makeUnsafe(),
          listener: listener(),
          placed: false,
          started: trial.onStart,
          fiber: undefined,
        };

        const one = lock(trial.host);
        let held = false;

        const body = Effect.gen(function* () {
          // `Deploy.host` switches under the host's lease until it promotes instead: the two take turns.
          while (!held) {
            if (world.leased(trial.host))
              yield* trial.onWaiting(`${trial.host}'s deploy lease, which a deploy holds`);
            yield* world.unleased(trial.host);
            yield* trial.onWaiting(null);
            yield* one.take(1);
            held = !world.leased(trial.host);

            if (!held) yield* one.release(1);
          }

          // The host's own fence: a trial never draws one, or the host would refuse what it should run next.
          const fence = yield* db(Counters.current(fenceOf(trial.host)));

          const spec: ApplyJob = {
            _tag: "Apply",
            host: trial.host,
            fence,
            system: trial.system,
            probes: trial.probes,
            trial: { run: trial.run, step: trial.step },
          };

          const { result, id } = yield* world.run(spec, {
            onEvent: attempt.listener.emit,
            onPlacing: (job) =>
              opened(spec, job).pipe(
                Effect.andThen(Effect.sync(() => (attempt.placed = true))),
                Effect.andThen(Effect.suspend(() => attempt.started)),
              ),
            onWaiting: trial.onWaiting,
          });

          yield* Deferred.succeed(attempt.outcome, yield* closed(spec, id, result));
        }).pipe(
          Effect.ensuring(
            Effect.suspend(() => (held ? one.release(1) : Effect.void)).pipe(
              Effect.andThen(Effect.sync(() => attempts.delete(key))),
            ),
          ),
        );

        attempts.set(key, attempt);
        // The reconciler's, not the step's: a step that stops waiting leaves a started switch to finish.
        attempt.fiber = yield* Effect.forkIn(body, scope);

        return attempt;
      });

    return Hosts.of({
      trial: (trial) =>
        Effect.gen(function* () {
          const key = keyOf(trial.run, trial.step);
          let attempt = attempts.get(key);

          if (attempt === undefined) {
            const [ended] = yield* db(sql<{
              reason: string;
              result: string | null;
            }>`select reason, result from host_applies where run_id = ${trial.run} and step = ${trial.step}
              and status != 'applying' order by id desc limit 1`);

            if (ended !== undefined)
              return ended.result === null
                ? ({ _tag: "Died", message: ended.reason } satisfies JobResult)
                : (JSON.parse(ended.result) as JobResult);
            attempt = yield* start(trial, key);
          } else {
            attempt.started = trial.onStart;

            if (attempt.placed) yield* trial.onStart;
          }

          const followed = attempt;
          yield* followed.listener.listen(trial.onEvent);

          // Withdraws it unless its agent took it.
          const withdraw = Effect.suspend(() =>
            followed.placed || followed.fiber === undefined
              ? Effect.void
              : Fiber.interrupt(followed.fiber),
          );

          const outcome = Deferred.await(followed.outcome);

          const first = yield* Effect.raceFirst(
            Effect.map(outcome, (result) => ({ result })),
            Effect.as(trial.stop, undefined),
          ).pipe(Effect.onInterrupt(() => withdraw));

          if (first !== undefined) return first.result;

          if (followed.placed) return yield* outcome.pipe(Effect.onInterrupt(() => withdraw));
          yield* withdraw;

          return null;
        }),
      idle: (host, waiting) =>
        Effect.gen(function* () {
          const one = lock(host);

          if (Option.isSome(yield* one.withPermitsIfAvailable(1)(Effect.void))) return;
          yield* waiting;
          yield* one.withPermits(1)(Effect.void);
        }),
    });
  });

/** The reconcilers of the controller's hosts, on Jobs and the hosts' leases. */
export const layer = Layer.effect(Hosts)(
  Effect.gen(function* () {
    const jobs = yield* Jobs;
    const leases = yield* Leases;
    const sql = yield* SqlClient.SqlClient;
    const leased = (host: string) => leases.holder(`host:${host}`) !== undefined;

    return yield* make({
      run: (spec, options) =>
        jobs.run(spec, {
          pool: "trusted",
          host: spec.host,
          adoptable: true,
          keepsResult: true,
          onEvent: options.onEvent,
          onPlacing: options.onPlacing,
          onWaiting: options.onWaiting,
        }),
      adopted: () =>
        jobs
          .adopted()
          .flatMap((a) => (a.spec._tag === "Apply" ? [{ id: a.id, spec: a.spec }] : [])),
      reattach: (id, onEvent) => Effect.map(jobs.reattach(id, onEvent), (done) => done.result),
      forget: (id) => sql`delete from jobs where id = ${id}`.pipe(Effect.orDie, Effect.asVoid),
      leased,
      unleased: (host) =>
        Effect.gen(function* () {
          while (leased(host)) yield* Effect.sleep("2 seconds");
        }),
    });
  }),
);
