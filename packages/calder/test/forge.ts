import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { Config } from "#/controller/Config.ts";
import { Hosting, Pulls } from "#/controller/Forge.ts";
import { Gitea } from "#/controller/Gitea.ts";
import * as Forge from "#/controller/gitea/Forge.ts";
import { Intake, layer as intake } from "#/controller/Intake.ts";
import { Projects } from "#/controller/Projects.ts";
import { config } from "./config.ts";

/** The forge's ports over a fake of Gitea's client, and the fake itself. */
export const gitea = (
  fake: Gitea["Service"],
  overrides: Partial<Config["Service"]> = {},
): Layer.Layer<Gitea | Hosting | Pulls> =>
  Layer.mergeAll(
    Layer.effect(Hosting)(Forge.hosting as Effect.Effect<never, never, Gitea | Config>),
    Layer.effect(Pulls)(Forge.pulls as Effect.Effect<never, never, Gitea>),
  ).pipe(Layer.provideMerge(Layer.succeed(Gitea)(fake)), Layer.provide(config(overrides)));

/** One pass of the catch-up over every project, with an intake of its own. */
export const catchUp = Effect.gen(function* () {
  const projects = yield* Projects;
  const { sweep } = yield* Intake;

  return Effect.suspend(() => Effect.forEach(projects.all(), sweep, { discard: true }));
}).pipe(Effect.provide(intake));
