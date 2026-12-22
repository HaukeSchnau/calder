import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import { Config } from "#/controller/Config.ts";
import { Hosting, type TangledRepo } from "#/controller/Forge.ts";
import { Intake } from "#/controller/Intake.ts";
import { Projects } from "#/controller/Projects.ts";
import * as Knot from "./Knot.ts";

/**
 * Follows the knot. Every push and every record, such as a pull request's, moves its repository's revision, so
 * one request says which repositories changed, and only those are looked at. What Calder acts on is what the
 * knot answers then, never what a caller says.
 */
export const make = Effect.gen(function* () {
  const knot = yield* Knot.Knot;
  const hosting = yield* Hosting;
  const projects = yield* Projects;
  const intake = yield* Intake;
  /** The revision each repository was last looked at. */
  const known = new Map<TangledRepo, string>();
  /** The repositories being looked at, one look at a time each. */
  const looking = new Set<TangledRepo>();
  /** Each project's branches as of its last look. */
  const tips = new Map<TangledRepo, ReadonlyMap<string, string>>();
  const slots = yield* Semaphore.make(4);

  const look = (repo: TangledRepo) =>
    Effect.gen(function* () {
      const found = yield* hosting.offered(repo);

      if (found === undefined && !projects.all().some((p) => p.repo === repo)) return;
      const refs = yield* knot.refs(repo);

      if (refs === undefined) return;
      const before = tips.get(repo);

      // The first look can't tell which branches moved, so what was pushed to others than the default one
      // while the controller was down gets no run, as with Gitea.
      for (const [branch, sha] of before === undefined ? [] : refs.branches) {
        if (before?.get(branch) === sha) continue;
        const project = yield* projects.byRepo(repo, { sha, found });

        // The sweep below starts the default branch's.
        if (project !== undefined && branch !== project.defaultBranch)
          yield* intake.tell(project, { _tag: "Pushed", branch, sha });
      }

      tips.set(repo, refs.branches);
      const project = yield* projects.byRepo(repo, { found });

      if (project !== undefined) yield* intake.sweep(project);
    });

  /** Looks at each repository whose revision moved, in the background. */
  return Effect.gen(function* () {
    for (const [repo, revision] of yield* knot.revisions) {
      if (known.get(repo) === revision || looking.has(repo)) continue;
      looking.add(repo);
      yield* slots
        .withPermits(1)(look(repo))
        .pipe(
          // Only a look that worked counts, so the next poll repeats one that didn't.
          Effect.andThen(Effect.sync(() => known.set(repo, revision))),
          Effect.catchCause((cause) => Effect.logWarning(`looking at ${repo} failed`, cause)),
          Effect.ensuring(Effect.sync(() => looking.delete(repo))),
          Effect.forkScoped,
        );
    }
  });
});

/** Polls the knot, if there is one. */
export const layer = Layer.unwrap(
  Effect.map(Config, ({ tangled }) =>
    tangled === null
      ? Layer.empty
      : Layer.effectDiscard(
          Effect.gen(function* () {
            const poll = yield* make;
            yield* poll.pipe(
              Effect.catchCause((cause) => Effect.logWarning("polling the knot failed", cause)),
              Effect.repeat(Schedule.spaced("10 seconds")),
              Effect.forkScoped,
            );
          }),
        ).pipe(Layer.provide(Knot.layer)),
  ),
);
