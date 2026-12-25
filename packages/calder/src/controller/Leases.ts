import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Counters from "./Counters.ts";
import { Jobs, type Lease } from "./Jobs.ts";

export type Grant =
  | { readonly _tag: "Held"; readonly fence: number }
  | { readonly _tag: "Replaced"; readonly by: number }
  /** The run no longer deploys what it was for, as `reason` says; it neither held the lease nor counts as the step's newest run. */
  | { readonly _tag: "Stale"; readonly reason: string };

export interface Holder {
  readonly job: string;
  readonly run: number;
  /** The step asking: what it deploys, such as one host, which only the same step of a newer run replaces. */
  readonly step: string;
  /**
   * Asked when the lease would go to this holder: why the run no longer deploys, such as its branch's head
   * having moved on, or undefined while it does. A stale run gives way without counting as the step's
   * newest, so a rerun of an older revision doesn't keep the head's run from deploying. A check that fails
   * or takes longer than `staleAfter` counts as current, unless `unsure` says otherwise.
   */
  readonly stale?: Effect.Effect<string | undefined>;
  /** What `stale` would say as far as that is known without waiting, asked when it fails or takes too long. */
  readonly unsure?: Effect.Effect<string | undefined>;
  /** Run as the grant is recorded, together with it: notes that the run deploys, or says why it doesn't after all. */
  readonly begin?: Effect.Effect<string | undefined>;
}

interface Waiter extends Holder {
  readonly granted: Deferred.Deferred<Grant>;
}

interface State {
  holder: Holder | undefined;
  /** In the order they asked. */
  waiters: Array<Waiter>;
}

/** Where grants outlive the controller. */
export interface Store {
  /** A fencing token higher than any it returned before for the project. */
  readonly nextFence: (project: string) => Effect.Effect<number>;
  /** Records the holder, and its run as the newest whose step held the lease, unless its `begin` says why not. */
  readonly held: (
    project: string,
    holder: Holder,
    fence: number,
  ) => Effect.Effect<string | undefined | void>;
  readonly released: (project: string, job: string) => Effect.Effect<void>;
  /** Records what the holder deploys. */
  readonly kept: (project: string, job: string, lease: Lease) => Effect.Effect<void>;
}

/** What the store kept, so a restart neither lets an older deploy in nor starts a second one beside a running one. */
export interface Saved {
  /** The newest run each step held the lease in. */
  readonly newest: ReadonlyArray<{
    readonly project: string;
    readonly step: string;
    readonly run: number;
  }>;
  /** Holders from before the restart whose workers still run. */
  readonly holders: ReadonlyArray<Holder & { readonly project: string; readonly fence: number }>;
}

/**
 * One deploy at a time per project, latest wins per step: once a step of a run held the lease, the
 * same step of an older run never gets it. Other steps of a newer run don't replace it, nor does the
 * same step of a newer run that still waits, which may be cancelled before its turn. Every grant
 * carries a fencing token from a counter that survives restarts, so a promotion endpoint can refuse
 * a stale holder.
 */
export class Leases extends Context.Service<
  Leases,
  {
    readonly acquire: (project: string, holder: Holder) => Effect.Effect<Grant>;
    readonly release: (project: string, job: string) => Effect.Effect<void>;
    readonly holder: (project: string) => Holder | undefined;
    readonly fenceOf: (project: string, job: string) => number | undefined;
    /** Records what the holder deploys, so the job of its adopted worker has it after a restart. */
    readonly keep: (project: string, job: string, lease: Lease) => Effect.Effect<void>;
  }
>()("calder/controller/Leases") {}

/** How long a staleness check may take before the run counts as current, so a slow Gitea delays no deploy for long. */
export const staleAfter = "10 seconds";

export const make = (
  store: Store,
  saved: Saved = { newest: [], holders: [] },
): Leases["Service"] => {
  const states = new Map<string, State>();
  const fences = new Map<string, number>();
  const newest = new Map(saved.newest.map((n) => [`${n.project}/${n.step}`, n.run]));
  const newestOf = (project: string, step: string) => newest.get(`${project}/${step}`) ?? 0;

  const state = (project: string) => {
    let s = states.get(project);

    if (s === undefined) {
      s = { holder: undefined, waiters: [] };
      states.set(project, s);
    }

    return s;
  };

  for (const { project, fence, ...holder } of saved.holders) {
    state(project).holder = holder;
    fences.set(`${project}/${holder.job}`, fence);
  }

  /**
   * Grants under way, which the same job asking again waits for: its fence counts once it is kept, and a
   * grant that failed to be kept counts as none.
   */
  const granting = new Map<string, Deferred.Deferred<number | undefined>>();

  const grant = (project: string, holder: Holder): Effect.Effect<Grant> =>
    Effect.gen(function* () {
      const key = `${project}/${holder.job}`;
      const kept = Deferred.makeUnsafe<number | undefined>();
      granting.set(key, kept);
      state(project).holder = holder;

      return yield* Effect.gen(function* () {
        const fence = yield* store.nextFence(project);
        const reason = yield* store.held(project, holder, fence);

        return typeof reason === "string"
          ? ({ _tag: "Stale", reason } as const)
          : ({ _tag: "Held", fence } as const);
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            granting.delete(key);

            if (exit._tag === "Success" && exit.value._tag === "Held") {
              fences.set(key, exit.value.fence);
              newest.set(
                `${project}/${holder.step}`,
                Math.max(newestOf(project, holder.step), holder.run),
              );
              Deferred.doneUnsafe(kept, Effect.succeed(exit.value.fence));
            } else {
              // Not kept: the lease is free again for whoever asks next.
              if (state(project).holder === holder) state(project).holder = undefined;
              Deferred.doneUnsafe(kept, Effect.undefined);
            }
          }),
        ),
      );
    });

  // Who gets a lease is decided one call at a time per lease, since a staleness check waits for Gitea in
  // between; other leases go on meanwhile.
  const decisions = new Map<string, Semaphore.Semaphore>();

  const decide = (project: string) => {
    let one = decisions.get(project);

    if (one === undefined) {
      one = Semaphore.makeUnsafe(1);
      decisions.set(project, one);
    }

    return one.withPermits(1);
  };

  /** Why a holder's run no longer deploys, or undefined while it does, or when that can't be told in time. */
  const staleness = (holder: Holder) =>
    (holder.stale ?? Effect.undefined).pipe(
      Effect.timeout(staleAfter),
      Effect.catchCause(() => holder.unsure ?? Effect.undefined),
    );

  /**
   * Hands the free lease to the step that asked first, in the newest run waiting with that step that still
   * deploys what it was for, and tells the older runs waiting with it that they were replaced. Deploys of
   * the same run take it in turn. The staleness checks may be interrupted; once the decision is made, the
   * lease and every answer change together.
   */
  const next = (project: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const s = state(project);
      const first = s.waiters[0];

      if (s.holder !== undefined || first === undefined) return;

      const same = s.waiters
        .filter((waiter) => waiter.step === first.step)
        .toSorted((a, b) => b.run - a.run);

      const floor = newestOf(project, first.step);
      const stale: Array<{ readonly waiter: Waiter; readonly reason: string }> = [];
      let chosen: Waiter | undefined;

      for (const waiter of same) {
        if (waiter.run < floor) break;
        const reason = yield* staleness(waiter);

        if (reason === undefined) {
          chosen = waiter;
          break;
        }

        stale.push({ waiter, reason });
      }

      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          // A waiter that gave up while its staleness was checked is gone.
          const waiting = (waiter: Waiter) => s.waiters.includes(waiter);
          const winner = chosen !== undefined && waiting(chosen) ? chosen : undefined;
          const by = Math.max(winner?.run ?? 0, floor);
          const losers = stale.filter((x) => waiting(x.waiter));

          const replaced = same.filter(
            (waiter) =>
              waiter !== winner &&
              waiter.run < by &&
              waiting(waiter) &&
              !losers.some((x) => x.waiter === waiter),
          );

          // The grant is kept before anyone hears of it. One that couldn't be kept, or whose run doesn't deploy
          // after all, ends its waiter alone:
          // the others wait on, and the next handoff considers them again.
          if (winner !== undefined) {
            const granted = yield* Effect.exit(grant(project, winner));

            if (granted._tag === "Failure" || granted.value._tag !== "Held") {
              s.waiters = s.waiters.filter((waiter) => waiter !== winner);
              yield* Deferred.done(winner.granted, granted);

              return;
            }

            yield* Deferred.succeed(winner.granted, granted.value);
          }

          s.waiters = s.waiters.filter(
            (waiter) =>
              waiter !== winner &&
              !replaced.includes(waiter) &&
              !losers.some((x) => x.waiter === waiter),
          );

          yield* Effect.forEach(
            losers,
            ({ waiter, reason }) => Deferred.succeed(waiter.granted, { _tag: "Stale", reason }),
            { discard: true },
          );
          yield* Effect.forEach(
            replaced,
            (waiter) => Deferred.succeed(waiter.granted, { _tag: "Replaced", by }),
            { discard: true },
          );
        }),
      );
      yield* next(project);
    });

  const release: Leases["Service"]["release"] = (project, job) =>
    Effect.gen(function* () {
      const s = state(project);
      s.waiters = s.waiters.filter((waiter) => waiter.job !== job);

      if (s.holder?.job !== job) return;
      fences.delete(`${project}/${job}`);
      s.holder = undefined;
      // Once the holder is cleared, a later release finds nothing to do, so the handover to the next
      // waiter must finish even if this caller's worker goes away. Staleness checks are capped at
      // `staleAfter`, so this can't hang.
      yield* Effect.uninterruptible(decide(project)(next(project)));
      yield* store.released(project, job);
    });

  return {
    acquire: (project, holder) =>
      Effect.gen(function* () {
        const s = state(project);

        // A worker that lost its connection asks again for the lease it already holds, or is being
        // granted: the fence counts once the grant is kept.
        const held =
          fences.get(`${project}/${holder.job}`) ??
          (yield* Effect.fromNullishOr(granting.get(`${project}/${holder.job}`)).pipe(
            Effect.flatMap(Deferred.await),
            Effect.orElseSucceed(() => undefined),
          ));

        if (s.holder?.job === holder.job && held !== undefined)
          return { _tag: "Held", fence: held } satisfies Grant;
        const by = newestOf(project, holder.step);

        if (holder.run < by) return { _tag: "Replaced", by } satisfies Grant;
        const granted = yield* Deferred.make<Grant>();

        // Queued and given up together: a worker that disconnects, or a run cancelled while it waits, leaves
        // no waiter behind that the lease could later go to with nobody to release it.
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.sync(() => s.waiters.push({ ...holder, granted })).pipe(
            Effect.andThen(
              restore(decide(project)(next(project)).pipe(Effect.andThen(Deferred.await(granted)))),
            ),
            Effect.onInterrupt(() => release(project, holder.job)),
          ),
        );
      }),
    release,
    holder: (project) => states.get(project)?.holder,
    fenceOf: (project, job) => fences.get(`${project}/${job}`),
    keep: (project, job, lease) =>
      fences.has(`${project}/${job}`) ? store.kept(project, job, lease) : Effect.void,
  };
};

export const layer = Layer.effect(Leases)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const jobs = yield* Jobs;

    const db = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    const store: Store = {
      nextFence: (project) => db(Counters.nextAtLeast(`fence:${project}`, Date.now())),
      held: (project, holder, fence) =>
        db(
          sql.withTransaction(
            Effect.gen(function* () {
              const reason = holder.begin === undefined ? undefined : yield* holder.begin;

              if (reason !== undefined) return reason;
              yield* sql`insert into lease_steps (project, step, run) values (${project}, ${holder.step}, ${holder.run})
          on conflict (project, step) do update set run = max(run, ${holder.run})`;
              yield* sql`insert or replace into lease_holders (project, job, run, step, fence)
          values (${project}, ${holder.job}, ${holder.run}, ${holder.step}, ${fence})`;

              return undefined;
            }),
          ),
        ),
      released: (project, job) =>
        db(sql`delete from lease_holders where project = ${project} and job = ${job}`).pipe(
          Effect.asVoid,
        ),
      kept: (project, job, lease) =>
        db(
          sql`update lease_holders set lease = ${JSON.stringify(lease)} where project = ${project} and job = ${job}`,
        ).pipe(Effect.asVoid),
    };

    // A holder whose worker the restart adopted keeps the lease until that worker ends, and its job what it
    // deploys; the others are gone, or have finished and hold nothing (Jobs `settled`).
    const holders = yield* db(
      sql<
        Saved["holders"][number] & { lease: string | null }
      >`select project, job, run, step, fence, lease from lease_holders`,
    );

    const running = new Set(jobs.adopted().flatMap((a) => (a.finished ? [] : [a.id])));
    const adopted = holders.filter((h) => running.has(h.job));

    for (const h of adopted)
      if (h.lease !== null) jobs.get(h.job)!.lease = JSON.parse(h.lease) as Lease;
    yield* Effect.forEach(
      holders.filter((h) => !adopted.includes(h)),
      (h) => store.released(h.project, h.job),
      { discard: true },
    );

    const newest = yield* db(
      sql<Saved["newest"][number]>`select project, step, run from lease_steps`,
    );

    const leases = make(store, { newest, holders: adopted.map(({ lease: _, ...h }) => h) });
    yield* Effect.forEach(
      adopted,
      (h) => Scope.addFinalizer(jobs.get(h.job)!.scope, leases.release(h.project, h.job)),
      { discard: true },
    );

    return leases;
  }),
);
