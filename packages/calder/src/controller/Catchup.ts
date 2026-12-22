import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { Intake } from "./Intake.ts";
import { Projects } from "./Projects.ts";

/**
 * Gitea gives up on a webhook the controller missed while it restarted, so shortly after start and every five
 * minutes each project gets the runs it should have (Intake `sweep`). This is one such pass.
 */
export const make = Effect.gen(function* () {
  const projects = yield* Projects;
  const intake = yield* Intake;

  // Each pass reads the projects anew, as enrolling and dropping change them.
  return Effect.suspend(() => Effect.forEach(projects.all(), intake.sweep, { discard: true }));
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* make;
    yield* sweep.pipe(
      Effect.delay("30 seconds"),
      Effect.repeat(Schedule.spaced("5 minutes")),
      Effect.forkScoped,
    );
  }),
);
