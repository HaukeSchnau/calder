import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { named, report, tracked } from "#/controller/Stopping.ts";

describe("a stopping controller's report", () => {
  it.effect("names the layer whose finalizers still run, and only until they end", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const waiting = Layer.effectDiscard(Effect.addFinalizer(() => Deferred.await(gate)));
      const inner = named("Inner", Layer.empty);
      const outer = named("Outer", waiting).pipe(Layer.provide(inner));
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(outer, scope);
      expect(report(Date.now())).toEqual([]);

      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void), {
        startImmediately: true,
      });

      yield* Effect.yieldNow;
      expect(report(Date.now()).map((line) => line.split(" ")[0])).toEqual(["Outer"]);

      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(closing);
      expect(report(Date.now())).toEqual([]);
    }),
  );

  it.effect("lists a worker call while it runs", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();

      const call = yield* Effect.forkChild(tracked("cachePublish", Deferred.await(gate)), {
        startImmediately: true,
      });

      expect(report(Date.now())).toEqual(["worker calls in flight: cachePublish for 0 s"]);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(call);
      expect(report(Date.now())).toEqual([]);
    }),
  );
});
