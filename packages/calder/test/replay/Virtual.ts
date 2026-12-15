import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Scheduler from "effect/Scheduler";

interface Timer {
  readonly at: number;
  readonly seq: number;
  wake: (() => void) | null;
}

class Timers {
  private readonly heap: Array<Timer> = [];

  private static before(a: Timer, b: Timer) {
    return a.at < b.at || (a.at === b.at && a.seq < b.seq);
  }

  push(timer: Timer) {
    const heap = this.heap;
    heap.push(timer);
    let i = heap.length - 1;

    while (i > 0) {
      const parent = (i - 1) >> 1;

      if (!Timers.before(heap[i]!, heap[parent]!)) break;
      [heap[i], heap[parent]] = [heap[parent]!, heap[i]!];
      i = parent;
    }
  }

  pop(): Timer | undefined {
    const heap = this.heap;
    const top = heap[0];
    const last = heap.pop();

    if (top === undefined || last === undefined || heap.length === 0) return top;
    heap[0] = last;
    let i = 0;

    while (true) {
      const left = 2 * i + 1;
      const right = left + 1;
      let first = i;

      if (left < heap.length && Timers.before(heap[left]!, heap[first]!)) first = left;

      if (right < heap.length && Timers.before(heap[right]!, heap[first]!)) first = right;

      if (first === i) break;
      [heap[i], heap[first]] = [heap[first]!, heap[i]!];
      i = first;
    }

    return top;
  }
}

/**
 * Runs `effect` on a clock that starts at `start` and jumps from one due timer to the next. Before each
 * jump every fiber runs until it waits again, so everything a wake-up sets off happens at the wake-up's
 * own time. Effect's TestClock moves on after one yield instead, which puts a chain of wake-ups at later
 * timers' times. Returns how the effect ended and how many timers fired.
 */
export const run = <A, E>(effect: Effect.Effect<A, E>, start: number) => {
  let now = start;
  let seq = 0;
  let ticks = 0;
  const timers = new Timers();
  const nanos = () => BigInt(now) * 1_000_000n;

  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (duration) =>
      Effect.callback<void>((resume) => {
        const ms = Duration.toMillis(duration);

        if (ms <= 0) return resume(Effect.void);

        if (!Number.isFinite(ms)) return;
        const timer: Timer = { at: now + ms, seq: seq++, wake: () => resume(Effect.void) };
        timers.push(timer);

        return Effect.sync(() => {
          timer.wake = null;
        });
      }),
  };

  const tasks: Array<() => void> = [];

  const drain = () => {
    while (tasks.length > 0) for (const task of tasks.splice(0)) task();
  };

  const dispatcher: Scheduler.SchedulerDispatcher = {
    scheduleTask: (task) => void tasks.push(task),
    flush: drain,
  };

  const mixed = new Scheduler.MixedScheduler();

  const scheduler: Scheduler.Scheduler = {
    executionMode: "async",
    shouldYield: (fiber) => mixed.shouldYield(fiber),
    makeDispatcher: () => dispatcher,
  };

  const fiber = Effect.runFork(effect.pipe(Effect.provideService(Clock.Clock, clock)), {
    scheduler,
  });

  let exit: Exit.Exit<A, E> | undefined;

  while (true) {
    drain();
    exit = fiber.pollUnsafe();

    if (exit !== undefined) break;
    const timer = timers.pop();

    if (timer === undefined)
      throw new Error(`stuck at ${now}: every fiber waits and no timer is set`);

    if (timer.wake === null) continue;
    now = timer.at;
    ticks++;
    timer.wake();
  }

  return { exit, now, ticks };
};
