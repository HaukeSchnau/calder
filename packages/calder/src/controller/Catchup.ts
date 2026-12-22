import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { Intake } from "./Intake.ts";
import { Projects } from "./Projects.ts";

/**
 * A forge gives up on telling a controller that restarts. Shortly after start and every five minutes, each
 * project gets the runs a fact missed (Intake `sweep`). Each pass reads the projects anew, as enrolling and
 * dropping change them.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const projects = yield* Projects;
    const intake = yield* Intake;

    yield* Effect.suspend(() =>
      Effect.forEach(projects.all(), intake.sweep, { discard: true }),
    ).pipe(
      Effect.delay("30 seconds"),
      Effect.repeat(Schedule.spaced("5 minutes")),
      Effect.forkScoped,
    );
  }),
);
