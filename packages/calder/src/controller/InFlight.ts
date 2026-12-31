import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

/** A key a job holds: `landed` completes when it lets go, `raised` raises its job's claim (Slots `raised`). */
interface Flight {
  readonly landed: Deferred.Deferred<void>;
  readonly raised?: Deferred.Deferred<void> | undefined;
  /** Whose job holds it, where whoever took it said so (`takeNow`). */
  readonly by?: string | undefined;
}

/** Keys a job holds until it lets go of them, each on its own or all at once. */
export interface Claim {
  /** Completes once a run that waits for one of the keys raised it (`claim`'s `raise`). */
  readonly raised: Deferred.Deferred<void>;
  /** Lets go of `keys` that this claim still holds, or of all of them. */
  readonly release: (keys?: ReadonlyArray<string>) => Effect.Effect<void>;
}

/**
 * Result keys whose jobs run right now, in any run: a run that needs one waits for it instead of
 * repeating the work, then looks for its result.
 */
export const make = () => {
  const keys = new Map<string, Flight>();
  /** How many jobs hold each key `mark` marked. */
  const holders = new Map<string, number>();

  /** Holds the keys of `wanted` that nobody holds, at once: nothing runs between looking and taking. */
  const hold = (wanted: ReadonlyArray<string>, by?: string): Claim => {
    const raised = Deferred.makeUnsafe<void>();
    const mine = new Map<string, Flight>();

    for (const k of new Set(wanted)) {
      if (keys.has(k)) continue;
      const flight = { landed: Deferred.makeUnsafe<void>(), raised, by };
      keys.set(k, flight);
      mine.set(k, flight);
    }

    return {
      raised,
      release: (some) =>
        Effect.sync(() => {
          for (const k of some ?? [...mine.keys()]) {
            const flight = mine.get(k);

            if (flight === undefined) continue;
            mine.delete(k);

            if (keys.get(k) === flight) keys.delete(k);
            Deferred.doneUnsafe(flight.landed, Effect.void);
          }
        }),
    };
  };

  /** Waits until none of `wanted` is in flight any more, raising the jobs it waits for with `raise`. */
  const landing = (wanted: ReadonlyArray<string>, options: { readonly raise?: boolean } = {}) =>
    Effect.suspend(() => {
      const flights = [...new Set(wanted.flatMap((k) => keys.get(k) ?? []))];

      if (options.raise === true)
        for (const f of flights)
          if (f.raised !== undefined) Deferred.doneUnsafe(f.raised, Effect.void);

      return Effect.forEach(flights, (f) => Deferred.await(f.landed), { discard: true });
    });

  const claim = (
    wanted: ReadonlyArray<string>,
    options: { readonly raise?: boolean } = {},
  ): Effect.Effect<Claim> =>
    Effect.suspend(() =>
      wanted.some((k) => keys.has(k))
        ? landing(wanted, options).pipe(Effect.andThen(claim(wanted, options)))
        : Effect.succeed(hold(wanted)),
    );

  /**
   * Marks `wanted` as in flight from now on, beside other jobs that hold them: each stays in flight until
   * the last of its jobs lands. Returns what lands them for this job.
   */
  const mark = (wanted: ReadonlyArray<string>) =>
    Effect.sync(() => {
      for (const k of wanted) {
        if (!keys.has(k)) keys.set(k, { landed: Deferred.makeUnsafe<void>() });
        holders.set(k, (holders.get(k) ?? 0) + 1);
      }

      return Effect.sync(() => {
        for (const k of wanted) {
          const left = (holders.get(k) ?? 1) - 1;

          if (left > 0) {
            holders.set(k, left);
            continue;
          }

          holders.delete(k);
          const flight = keys.get(k);
          keys.delete(k);

          if (flight !== undefined) Deferred.doneUnsafe(flight.landed, Effect.void);
        }
      });
    });

  return {
    has: (key: string) => keys.has(key),
    /** Whose jobs hold keys of `wanted` now, as they said (`takeNow`). */
    holders: (wanted: ReadonlyArray<string>) => wanted.flatMap((k) => keys.get(k)?.by ?? []),
    /**
     * Holds `wanted` once no other job does, waiting for those that do. A run takes its keys before it
     * looks for their results, so another run that looks meanwhile waits instead of running them too. With
     * `raise`, for work that isn't background work, the jobs it waits for no longer yield to other work
     * while they wait for a slot.
     */
    claim,
    /** Holds those of `wanted` nobody holds, without waiting for the others: work that runs regardless. */
    take: (wanted: ReadonlyArray<string>) => Effect.sync(() => hold(wanted)),
    /** `take`, at once, for a caller that has just looked whether the keys are free, and says whose job takes them. */
    takeNow: hold,
    /** Marks keys in flight once a job started, such as the derivation a build builds (`mark`). */
    mark,
    landing,
    /**
     * Holds `wanted` beside any other job that holds them, such as each of the workers a restart adopted
     * with the same key: a key stays held until the last of them lets go.
     */
    hold: (wanted: ReadonlyArray<string>) =>
      Effect.map(mark(wanted), (landed): Claim => {
        let left = true;

        return {
          raised: Deferred.makeUnsafe<void>(),
          release: () =>
            Effect.suspend(() => {
              if (!left) return Effect.void;
              left = false;

              return landed;
            }),
        };
      }),
  };
};
