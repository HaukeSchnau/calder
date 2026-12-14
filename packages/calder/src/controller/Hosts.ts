import type { Domain } from "@calder-ci/api";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type { ApplyJob, HostSystem, JobEvent, JobResult, Probes } from "#/Protocol.ts";
import * as Counters from "./Counters.ts";
import { Jobs, neverStarted } from "./Jobs.ts";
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
  /**
   * Puts the system where the host's agent realises it, or says why it couldn't, which ends the trial as
   * died. Runs only before a trial starts, not for one the step already has.
   */
  readonly publish: Effect.Effect<string | undefined>;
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
     * Runs a trial once no other switch of its host runs, and waits for its outcome: the worker's result,
     * Died for a worker that was lost, or null for one withdrawn (`stop`). The same step asking again, as
     * after a restart, waits for the same trial or gets its outcome, until a retry of the step retires it
     * (`retire`). A step that stops waiting withdraws a trial no agent took yet; one that started finishes.
     */
    readonly trial: (trial: Trial) => Effect.Effect<JobResult | null>;
    /**
     * The outcome of a step's trial without starting one: waits for the one under way, or undefined when
     * the step has none, as for a cancelled run that a restart left.
     */
    readonly settled: (run: string, step: string) => Effect.Effect<JobResult | undefined>;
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
      /** Completes once the job is no longer wanted: one no agent took yet ends without a worker. */
      readonly withdraw: Effect.Effect<void>;
    },
  ) => Effect.Effect<{ readonly result: JobResult; readonly id: string }>;
  /** The Apply jobs whose workers ran on while the controller restarted (Jobs `adopted`). */
  readonly adopted: () => ReadonlyArray<{ readonly id: string; readonly spec: ApplyJob }>;
  /**
   * Follows an adopted Apply job to its result (Jobs `reattach`), or null when its worker never started it:
   * it asked for its job only after the restart (Jobs `notStarted`).
   */
  readonly reattach: (
    id: string,
    onEvent: (event: JobEvent) => Effect.Effect<void>,
  ) => Effect.Effect<JobResult | null>;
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

/** Retires the trials of a run's steps that ended, so the steps' retry runs them again (Runs `retry`). */
export const retire = (run: string, steps: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`update host_applies set retired = 1 where run_id = ${run} and ${sql.in("step", steps)}
      and status != 'applying'`;
  });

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
      /** The trial's outcome, or null when no switch ran: it was withdrawn, or its worker never started it. */
      readonly outcome: Deferred.Deferred<JobResult | null>;
      readonly withdraw: Deferred.Deferred<void>;
      readonly listener: ReturnType<typeof listener>;
      /** Its agent took it, so it finishes whoever waits. */
      placed: boolean;
      /** Its job, once its agent took it: the job of its `host_applies` row. */
      job: string | undefined;
      /** The step that waits: told once the agent took it. */
      started: Effect.Effect<void>;
    }

    const attempt = (job: string | undefined, started: Effect.Effect<void>): Attempt => ({
      outcome: Deferred.makeUnsafe(),
      withdraw: Deferred.makeUnsafe(),
      listener: listener(),
      placed: job !== undefined,
      job,
      started,
    });

    // The trials this controller follows, by run and step.
    const attempts = new Map<string, Attempt>();
    const keyOf = (run: string, step: string) => `${run}\0${step}`;

    /** Lets go of an attempt, unless its step started another since. */
    const drop = (key: string | undefined, attempt: Attempt) =>
      Effect.sync(() => {
        if (key !== undefined && attempts.get(key) === attempt) attempts.delete(key);
      });

    /**
     * The outcome of an attempt whose own work failed, as when the jobs journal can't be written on a full
     * disk: died, so its step ends rather than waits, and so does its row where it can still be written. A
     * stopping controller's interruption stays one.
     */
    const broke =
      (failed: Attempt) =>
      (cause: Cause.Cause<never>): Effect.Effect<JobResult | null> => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        const reason = `the host's reconciler failed: ${Cause.pretty(cause).split("\n")[0]}`;
        const outcome: JobResult = { _tag: "Died", message: reason };

        return Effect.gen(function* () {
          if (failed.job === undefined) return outcome;
          const now = yield* Clock.currentTimeMillis;
          yield* sql`update host_applies set status = 'died', reason = ${reason}, result = ${JSON.stringify(outcome)},
            ended_at = ${now} where job = ${failed.job} and status = 'applying'`.pipe(
            Effect.ignoreCause,
          );

          return outcome;
        });
      };

    /** Gone from `attempts` before its step hears of it, so a step that asks again starts afresh. */
    const decided = (key: string | undefined, attempt: Attempt, outcome: JobResult | null) =>
      drop(key, attempt).pipe(Effect.andThen(Deferred.succeed(attempt.outcome, outcome)));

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

    /** A step's trial that ended, and wasn't retired by a retry of the step. */
    const ended = (run: string, step: string) =>
      Effect.map(
        db(sql<{
          reason: string;
          result: string | null;
        }>`select reason, result from host_applies where run_id = ${run} and step = ${step}
          and status != 'applying' and retired = 0 order by id desc limit 1`),
        ([row]): JobResult | undefined =>
          row === undefined
            ? undefined
            : row.result === null
              ? { _tag: "Died", message: row.reason }
              : (JSON.parse(row.result) as JobResult),
      );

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

    // One permit per host, however many of its workers ran on, so the restart never waits on itself. Each is
    // known before the layer is up, so a step that asks finds its trial.
    for (const host of new Set(adopted.map((a) => a.spec.host))) {
      yield* lock(host).take(1);
      const follows: Array<Effect.Effect<void>> = [];

      for (const { id, spec } of adopted.filter((a) => a.spec.host === host)) {
        yield* opened(spec, id);
        const followed = attempt(id, Effect.void);
        const key = spec.trial === null ? undefined : keyOf(spec.trial.run, spec.trial.step);

        if (key !== undefined) attempts.set(key, followed);

        // One whose worker never started it switched nothing, and leaves no row.
        follows.push(
          world.reattach(id, followed.listener.emit).pipe(
            Effect.flatMap((result) =>
              result === null
                ? db(sql`delete from host_applies where job = ${id}`).pipe(
                    Effect.andThen(world.forget(id)),
                    Effect.as(null),
                  )
                : closed(spec, id, result),
            ),
            Effect.catchCause(broke(followed)),
            Effect.flatMap((outcome) => decided(key, followed, outcome)),
            Effect.ensuring(drop(key, followed)),
          ),
        );
      }

      yield* Effect.all(follows, { concurrency: "unbounded", discard: true }).pipe(
        Effect.ensuring(lock(host).release(1)),
        Effect.forkIn(scope),
      );
    }

    const start = (trial: Trial, key: string) =>
      Effect.gen(function* () {
        const started = attempt(undefined, trial.onStart);
        const withdrawn = Deferred.await(started.withdraw);
        const one = lock(trial.host);
        let held = false;

        /** Waits for `wait`, unless the trial is withdrawn first: then false. */
        const unless = (wait: Effect.Effect<unknown>) =>
          Effect.raceFirst(Effect.as(wait, true), Effect.as(withdrawn, false));

        const body = Effect.gen(function* () {
          // `Deploy.host` switches under the host's lease until it promotes instead: the two take turns. Each
          // holds its own first and then looks at the other's: the lease, then the reconciler's permit
          // (`idle`), against the permit, then the lease. The permit is taken only where nothing interrupts,
          // so a withdrawn trial never keeps it.
          while (!held) {
            if (world.leased(trial.host))
              yield* trial.onWaiting(`${trial.host}'s deploy lease, which a deploy holds`);

            if (!(yield* unless(world.unleased(trial.host)))) return null;
            yield* trial.onWaiting(null);

            if (!(yield* unless(one.withPermits(1)(Effect.void)))) return null;
            held = yield* one.takeIfAvailable(1);

            if (held && world.leased(trial.host)) {
              yield* one.release(1);
              held = false;
            }
          }

          if (Deferred.isDoneUnsafe(started.withdraw)) return null;

          // The fence the host's newest deploy drew: a trial never draws one.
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
            onEvent: started.listener.emit,
            // An agent that takes it once it was withdrawn never hears of it (Agents `run`'s `placing`).
            onPlacing: (job) =>
              Deferred.isDoneUnsafe(started.withdraw)
                ? Effect.die(new Error("the trial was withdrawn"))
                : opened(spec, job).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        started.placed = true;
                        started.job = job;
                      }),
                    ),
                    Effect.andThen(Effect.suspend(() => started.started)),
                  ),
            onWaiting: trial.onWaiting,
            withdraw: withdrawn,
          });

          if (!started.placed && Deferred.isDoneUnsafe(started.withdraw)) return null;

          return yield* closed(spec, id, result);
        }).pipe(
          Effect.catchCause(broke(started)),
          Effect.flatMap((outcome) => decided(key, started, outcome)),
          Effect.ensuring(
            Effect.suspend(() => (held ? one.release(1) : Effect.void)).pipe(
              Effect.andThen(drop(key, started)),
            ),
          ),
        );

        attempts.set(key, started);
        // The reconciler's, not the step's: a step that stops waiting only withdraws it.
        yield* Effect.forkIn(body, scope);

        return started;
      });

    return Hosts.of({
      trial: (trial) =>
        Effect.gen(function* () {
          const key = keyOf(trial.run, trial.step);

          // Again while a worker a restart left never started its trial, which then switched nothing.
          while (true) {
            let followed = attempts.get(key);

            if (followed === undefined) {
              const outcome = yield* ended(trial.run, trial.step);

              if (outcome !== undefined) return outcome;

              // A run that stopped, or stops meanwhile, gets no trial, whatever the publish says.
              const published = yield* Effect.raceFirst(
                Effect.as(trial.stop, undefined),
                Effect.map(trial.publish, (unpublished) => ({ unpublished })),
              );

              if (published === undefined) return null;

              if (published.unpublished !== undefined)
                return { _tag: "Died", message: published.unpublished } satisfies JobResult;
              followed = yield* start(trial, key);
            } else {
              followed.started = trial.onStart;

              if (followed.placed) yield* trial.onStart;
            }

            const current = followed;
            const withdraw = Deferred.succeed(current.withdraw, undefined);
            yield* current.listener.listen(trial.onEvent);

            const first = yield* Effect.raceFirst(
              Effect.map(Deferred.await(current.outcome), (outcome) => ({ outcome })),
              Effect.as(trial.stop, undefined),
            ).pipe(Effect.onInterrupt(() => withdraw));

            // Its own outcome says what came of a withdrawal: null, or the result of one its agent took.
            if (first === undefined)
              return yield* withdraw.pipe(
                Effect.andThen(Deferred.await(current.outcome)),
                Effect.onInterrupt(() => withdraw),
              );

            if (first.outcome !== null) return first.outcome;
          }
        }),
      settled: (run, step) =>
        Effect.suspend(() => {
          const followed = attempts.get(keyOf(run, step));

          return followed === undefined
            ? ended(run, step)
            : Effect.map(Deferred.await(followed.outcome), (outcome) => outcome ?? undefined);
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
          withdraw: options.withdraw,
        }),
      adopted: () =>
        jobs
          .adopted()
          .flatMap((a) => (a.spec._tag === "Apply" ? [{ id: a.id, spec: a.spec }] : [])),
      reattach: (id, onEvent) =>
        Effect.map(jobs.reattach(id, onEvent), (done) =>
          neverStarted(done.result) ? null : done.result,
        ),
      forget: (id) => sql`delete from jobs where id = ${id}`.pipe(Effect.orDie, Effect.asVoid),
      leased,
      unleased: (host) =>
        Effect.gen(function* () {
          while (leased(host)) yield* Effect.sleep("2 seconds");
        }),
    });
  }),
);
