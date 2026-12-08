import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as InFlight from "#/controller/InFlight.ts";

describe("InFlight", () => {
  it.effect("lets a run wait for keys another run's job holds, then holds them itself", () =>
    Effect.gen(function* () {
      const flights = InFlight.make();
      const first = yield* flights.claim(["a", "b"]);
      expect(flights.has("a")).toBe(true);
      const waiter = yield* Effect.forkChild(flights.claim(["b", "c"]));
      yield* Effect.yieldNow;
      expect(waiter.pollUnsafe()).toBeUndefined();
      // Taking nothing it waits for, it holds nothing yet.
      expect(flights.has("c")).toBe(false);
      yield* first.release();
      const second = yield* Fiber.join(waiter);
      expect(flights.has("a")).toBe(false);
      expect(flights.has("c")).toBe(true);
      yield* second.release();
      // Nothing in flight: no wait.
      yield* flights.landing(["b", "c"]);
    }),
  );

  it.effect("lets go of one key at a time, and takes only free keys without waiting", () =>
    Effect.gen(function* () {
      const flights = InFlight.make();
      const shards = yield* flights.claim(["one", "two"]);
      yield* shards.release(["one"]);
      expect(flights.has("one")).toBe(false);
      expect(flights.has("two")).toBe(true);
      const taken = yield* flights.take(["one", "two"]);
      // "two" is still the first claim's.
      yield* taken.release();
      expect(flights.has("two")).toBe(true);
      yield* shards.release();
      expect(flights.has("two")).toBe(false);
    }),
  );

  it.effect("raises the claim it waits for", () =>
    Effect.gen(function* () {
      const flights = InFlight.make();
      const background = yield* flights.claim(["k"]);
      const waiter = yield* Effect.forkChild(flights.claim(["k"], { raise: true }));
      yield* Effect.yieldNow;
      expect(Deferred.isDoneUnsafe(background.raised)).toBe(true);
      yield* background.release();
      yield* Fiber.join(waiter);
    }),
  );

  it.effect("keeps a key a second job marked in flight until that job lands too", () =>
    Effect.gen(function* () {
      const flights = InFlight.make();
      const first = yield* flights.mark(["drv"]);
      const second = yield* flights.mark(["drv"]);
      const waiter = yield* Effect.forkChild(flights.landing(["drv"]));
      yield* first;
      expect(flights.has("drv")).toBe(true);
      yield* second;
      expect(flights.has("drv")).toBe(false);
      yield* Fiber.join(waiter);
    }),
  );
});
