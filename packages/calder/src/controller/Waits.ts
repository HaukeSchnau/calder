import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Telemetry from "./Telemetry.ts";

/**
 * What a job waits for: a free slot, room in a host's memory, an agent whose host refuses work for now, such
 * as for its disk or its maintenance, an agent that runs its kind of job to connect, or other work whose
 * outcome it needs.
 */
export type Reason = "slot" | "memory" | "refused" | "agent" | "dependency";

/** Where a job waits: one of the controller's pools, the agents' queue of a platform, or its step's dependencies. */
export interface Queue {
  readonly pool: string;
  readonly platform?: string;
}

interface Wait {
  readonly queue: Queue;
  readonly why: () => Reason;
  /** What it waited for since `at`. */
  reason: Reason;
  at: number;
  readonly waited: Map<Reason, number>;
}

/** The histogram's upper bounds, in seconds. */
export const bounds = [1, 5, 15, 60, 300, 900, 1800, 3600, 7200, 14_400];

/** Where steps wait for the outcome of other work, before they queue for a pool. */
export const steps: Queue = { pool: "steps" };

const labels = (queue: Queue, reason: Reason) => ({
  pool: queue.pool,
  ...(queue.platform === undefined ? {} : { platform: queue.platform }),
  reason,
});

/**
 * Every wait of a job right now, and how long the finished ones took. A wait's reason is read when it starts
 * and at every `look`, and the time until the next look counts for it. `now` is a clock that never steps, in
 * whole milliseconds, so what was over as its wait began took none.
 */
export const make = (now: () => number = () => Math.round(performance.now())) => {
  /** Unix ms. */
  const started = Date.now();
  const waits = new Set<Wait>();
  const series = new Map<string, Telemetry.HistogramPoint>();
  /** Queues that had a wait: they go on reporting 0, so a series doesn't end at its last length. */
  const lengths = new Map<string, Telemetry.Point>();

  const credit = (wait: Wait) => {
    const at = now();
    wait.waited.set(wait.reason, (wait.waited.get(wait.reason) ?? 0) + at - wait.at);
    wait.at = at;
  };

  const record = (queue: Queue, reason: Reason, seconds: number) => {
    const attributes = labels(queue, reason);
    const key = JSON.stringify(attributes);

    const point = series.get(key) ?? {
      attributes,
      count: 0,
      sum: 0,
      buckets: Array.from({ length: bounds.length + 1 }, () => 0),
    };

    const bucket = bounds.findIndex((bound) => seconds <= bound);
    series.set(key, {
      attributes,
      count: point.count + 1,
      sum: point.sum + seconds,
      buckets: point.buckets.with(bucket, point.buckets.at(bucket)! + 1),
    });
  };

  /** Starts a wait; what it returns ends it, once. */
  const begin = (queue: Queue, why: () => Reason) => {
    const wait: Wait = { queue, why, reason: why(), at: now(), waited: new Map() };
    waits.add(wait);

    return () => {
      if (!waits.delete(wait)) return;
      credit(wait);

      for (const [reason, ms] of wait.waited) if (ms > 0) record(queue, reason, ms / 1000);
    };
  };

  return {
    started,
    begin,
    /** Runs `effect`, which waits in `queue` for `reason` until it ends. */
    during: <A, E, R>(queue: Queue, reason: Reason, effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => begin(queue, () => reason)),
        () => effect,
        (end) => Effect.sync(end),
      ),
    /** Reads every wait's reason again, and returns each queue's length by reason and the finished waits. */
    look: () => {
      for (const [key, point] of lengths) lengths.set(key, { ...point, value: 0 });

      for (const wait of waits) {
        credit(wait);
        wait.reason = wait.why();
        const attributes = labels(wait.queue, wait.reason);
        const key = JSON.stringify(attributes);
        lengths.set(key, { attributes, value: (lengths.get(key)?.value ?? 0) + 1 });
      }

      return { lengths: [...lengths.values()], waited: [...series.values()] };
    },
  };
};

export type Tracker = ReturnType<typeof make>;

/** The controller's waits: its pools, its agents' queue and its steps register theirs here. */
export const Waits = Context.Reference<Tracker>("calder/controller/Waits", {
  defaultValue: () => make(),
});

/**
 * Exports `calder.queue.length`, the jobs that wait, and `calder.wait.duration`, how long those that no
 * longer wait did, by pool and reason. A job that waited for two reasons counts once for each, with the time
 * it spent on it, so the sums add up to the time all jobs waited.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const waits = yield* Waits;
    const telemetry = yield* Telemetry.Telemetry;

    const send = Effect.fnUntraced(function* ({ lengths, waited }: ReturnType<typeof waits.look>) {
      yield* telemetry.gauge(
        "calder.queue.length",
        "Jobs that wait, by what they wait for",
        lengths,
      );
      yield* telemetry.histogram(
        "calder.wait.duration",
        "Seconds a job waited in a queue for one reason, once it no longer waits; jobs that never waited don't count",
        { start: waits.started, bounds, points: waited },
      );
    });

    let sending = false;

    // An export the collector doesn't answer takes longer than the time to the next look, which goes on without it.
    const tick = Effect.suspend(() => {
      const seen = waits.look();

      if (sending) return Effect.void;
      sending = true;

      return Effect.forkChild(
        send(seen).pipe(Effect.ensuring(Effect.sync(() => (sending = false)))),
      );
    });

    yield* tick.pipe(Effect.repeat(Schedule.spaced("15 seconds")), Effect.forkScoped);
  }),
);
