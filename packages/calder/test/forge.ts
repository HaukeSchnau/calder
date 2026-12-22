import * as Layer from "effect/Layer";
import type { Config } from "#/controller/Config.ts";
import { Gitea } from "#/controller/Gitea.ts";
import * as Forge from "#/controller/gitea/Forge.ts";
import { config } from "./config.ts";

/** A fake of Gitea's client, with the forge's ports over it as the controller has them. */
export const gitea = (fake: Gitea["Service"], overrides: Partial<Config["Service"]> = {}) =>
  Forge.hosting.pipe(
    Layer.provideMerge(Layer.succeed(Gitea)(fake)),
    Layer.provide(config(overrides)),
  );
