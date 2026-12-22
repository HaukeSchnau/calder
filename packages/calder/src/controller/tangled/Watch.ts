import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import { Hosting, type TangledRepo } from "#/controller/Forge.ts";
import { Intake } from "#/controller/Intake.ts";
import { Mirror } from "#/controller/Mirror.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import { behind } from "./Forge.ts";
import * as Knot from "./Knot.ts";

export class Watch extends Context.Service<
  Watch,
  {
    /** Asks the knot now what changed, or a second after it last did. Rings meanwhile count as one. */
    readonly ring: Effect.Effect<void>;
    /** Whether the knot ever listed the repository as public, which can't be undone. */
    readonly isPublic: (repo: string) => boolean;
  }
>()("calder/controller/tangled/Watch") {}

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
  const mirror = yield* Mirror;
  /** Every repository the knot listed, and it lists public ones only. */
  const listed = new Set<string>();
  /** The revision each repository was last looked at. */
  const known = new Map<TangledRepo, string>();
  /** The repositories being looked at, one look at a time each. */
  const looking = new Set<TangledRepo>();
  /** Each project's branches as of its last look. */
  const tips = new Map<TangledRepo, ReadonlyMap<string, string>>();
  const slots = yield* Semaphore.make(4);

  /**
   * Submits a round of each pull request whose branch moved, so that Tangled shows what was pushed. One the
   * knot refuses, such as of a branch that moved on, waits for the repository's next change.
   */
  const submitRounds = (project: Project) =>
    Effect.gen(function* () {
      if (knot.bot === null) return;
      const pulls = yield* behind(knot, project.repo);

      if (pulls.length === 0) return;
      yield* mirror.fetch(project.name);

      for (const pull of pulls) {
        const round = `a round of ${project.name}#${pull.number} at ${pull.sha.slice(0, 12)}`;
        const base = yield* mirror.mergeBase(project.name, pull.base, pull.sha);

        if (base === null) {
          yield* Effect.logWarning(
            `${round} has no base on ${pull.base}, so it waits for the next change`,
          );
          continue;
        }

        yield* knot.bot
          .submit(project.repo, pull.number, { base, head: pull.sha, branch: pull.head })
          .pipe(
            Effect.andThen(Effect.logInfo(`submitted ${round}`)),
            Effect.catchTags({
              XrpcRefused: (e) => Effect.logWarning(`the knot refused ${round}`, e),
            }),
          );
      }
    });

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

      if (project === undefined) return;
      yield* intake.sweep(project);
      // Last, so that no run waits for it.
      yield* submitRounds(project);
    });

  /** Looks at each repository whose revision moved, in the background. */
  const poll = Effect.gen(function* () {
    for (const [repo, revision] of yield* knot.revisions) {
      listed.add(repo);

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

  return { poll, isPublic: (repo: string) => listed.has(repo) };
});

export const layer = Layer.effect(Watch)(
  Effect.gen(function* () {
    const { poll, isPublic } = yield* make;
    const rung = yield* Queue.sliding<void>(1);

    yield* poll.pipe(
      Effect.catchCause((cause) => Effect.logWarning("polling the knot failed", cause)),
      // Anyone may ring, so a poll a second is the most that rings can cause.
      Effect.andThen(Effect.sleep("1 second")),
      Effect.andThen(Queue.take(rung).pipe(Effect.timeoutOption("9 seconds"))),
      Effect.forever,
      Effect.forkScoped,
    );

    return { ring: Effect.asVoid(Queue.offer(rung, undefined)), isPublic };
  }),
).pipe(Layer.provide(Knot.layer));
