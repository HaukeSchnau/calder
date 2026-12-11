// Run by evaluator.test.ts under Bun, as a worker runs: takes the lock at the path it is given, says
// "held", and holds it until it is killed.
import * as Effect from "effect/Effect";
import { lock } from "#/worker/Resolve.ts";

await Effect.runPromise(
  Effect.scoped(
    lock(process.argv[2]!).pipe(
      Effect.andThen(Effect.sync(() => console.log("held"))),
      Effect.andThen(Effect.never),
    ),
  ),
);
