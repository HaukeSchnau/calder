import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { Config } from "#/controller/Config.ts";
import { Gitea } from "#/controller/Gitea.ts";
import * as Forge from "#/controller/gitea/Forge.ts";
import { Statuses } from "#/controller/Statuses.ts";
import { config } from "./config.ts";

/** A journal in which every status reached Gitea. */
export const allSent = Layer.succeed(Statuses)({
  post: () => Effect.void,
  unsent: () => Effect.succeed(false),
  drained: Effect.void,
});

/**
 * A fake of Gitea's client, with the forge's ports over it as the controller has them. Fresh, since Effect
 * otherwise shares one build of the ports between a test's fakes. Its merges wait for the journal `statuses`.
 */
export const giteaWith =
  (statuses: Layer.Layer<Statuses, never, Gitea>) =>
  (fake: Gitea["Service"], overrides: Partial<Config["Service"]> = {}) =>
    Layer.fresh(
      Layer.mergeAll(Forge.hosting, Forge.pulls).pipe(
        Layer.provide(statuses),
        Layer.provideMerge(Layer.succeed(Gitea)(fake)),
        Layer.provide(config(overrides)),
      ),
    );

export const gitea = giteaWith(allSent);
