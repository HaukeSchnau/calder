import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Config } from "./Config.ts";
import { Hosting, isTangled, Pulls } from "./Forge.ts";
import * as Gitea from "./gitea/Forge.ts";
import * as Tangled from "./tangled/Forge.ts";
import * as Knot from "./tangled/Knot.ts";

// Both forges behind the ports while repositories move from one to the other. A controller without a knot has
// Gitea's alone, and one without a Gitea the knot's.

const bothHosting = Layer.effect(Hosting)(
  Effect.gen(function* () {
    // Built, not provided, since the knot's looks up handles in the background for as long as this layer lives.
    const gitea = Context.get(yield* Layer.build(Gitea.hosting), Hosting);
    const tangled = Context.get(yield* Layer.build(Tangled.hosting), Hosting);
    const of = (repo: string) => (isTangled(repo) ? tangled : gitea);

    /** One forge that is down hides none of the other's repositories. */
    const listed = ({ repos }: Hosting["Service"]) =>
      repos.pipe(
        Effect.catchDefect((defect) =>
          Effect.logWarning("listing a forge's repositories failed", defect).pipe(Effect.as([])),
        ),
      );

    return {
      repos: Effect.map(Effect.forEach([gitea, tangled], listed, { concurrency: 2 }), (all) =>
        all.flat(),
      ),
      offered: (repo) => of(repo).offered(repo),
      nameNow: (repo) => of(repo).nameNow(repo),
      head: (repo, branch) => of(repo).head(repo, branch),
      carriesPipeline: (repo, ref) => of(repo).carriesPipeline(repo, ref),
      remote: (repo) => of(repo).remote(repo),
      push: (repo) => of(repo).push(repo),
      address: (repo) => of(repo).address(repo),
      urls: (repo) => of(repo).urls(repo),
    };
  }),
);

const bothPulls = Layer.effect(Pulls)(
  Effect.gen(function* () {
    const gitea = yield* Pulls.pipe(Effect.provide(Gitea.pulls));
    const tangled = yield* Pulls.pipe(Effect.provide(Tangled.pulls));
    const of = (repo: string) => (isTangled(repo) ? tangled : gitea);

    return {
      get: (repo, number) => of(repo).get(repo, number),
      open: (repo) => of(repo).open(repo),
      closedSince: (repo, since) => of(repo).closedSince(repo, since),
      comment: (repo, number, markdown, existing) =>
        of(repo).comment(repo, number, markdown, existing),
      land: (repo, pull) => of(repo).land(repo, pull),
      landed: (repo, pull) => of(repo).landed(repo, pull),
    };
  }),
);

export const hosting = Layer.unwrap(
  Effect.map(Config, ({ gitea, tangled }) =>
    tangled === null
      ? Gitea.hosting
      : (gitea === null ? Tangled.hosting : bothHosting).pipe(Layer.provide(Knot.layer)),
  ),
);

export const pulls = Layer.unwrap(
  Effect.map(Config, ({ gitea, tangled }) =>
    tangled === null
      ? Gitea.pulls
      : (gitea === null ? Tangled.pulls : bothPulls).pipe(Layer.provide(Knot.layer)),
  ),
);
