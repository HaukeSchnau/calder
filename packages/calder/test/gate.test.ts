import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Gate from "#/controller/Gate.ts";

describe("a deploy's point of no return", () => {
  it.effect("withdraws a job superseded before its worker said it may stop, once it says so", () =>
    Effect.gen(function* () {
      const gate = Gate.make();
      let forgotten = false;
      gate.forgets(Effect.sync(() => void (forgotten = true)));

      const withdrawn = yield* Effect.forkChild(gate.withdraw, { startImmediately: true });
      yield* Effect.yieldNow;
      expect(withdrawn.pollUnsafe()).toBeUndefined();

      gate.stoppable();
      yield* Fiber.join(withdrawn);
      expect(forgotten).toBe(true);
      expect(gate.pass()).toBe(false);
    }),
  );
});
