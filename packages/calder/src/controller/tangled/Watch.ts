import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import type { TangledRepo } from "#/controller/Forge.ts";
import { Intake } from "#/controller/Intake.ts";
import { Mirror } from "#/controller/Mirror.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import { headOf, isOwn } from "./Forge.ts";
import { Knot } from "./Knot.ts";

/**
 * Follows the knot. What reaches Calder from outside only says where to look: a call of the public
 * `notifyEvent`, which anyone can make, or a revision that moved. Calder then asks the knot itself, so a forged
 * call starts nothing the repository's own state doesn't ask for.
 */
export class Watch extends Context.Service<
  Watch,
  {
    /** Looks at a repository soon, and at one of its branches a push moved. One look at a time per repository. */
    readonly nudge: (repo: TangledRepo, branch?: string) => Effect.Effect<void>;
  }
>()("calder/controller/tangled/Watch") {}

export const layer = Layer.effect(Watch)(
  Effect.gen(function* () {
    const knot = yield* Knot;
    const intake = yield* Intake;
    const projects = yield* Projects;
    const mirror = yield* Mirror;
    /** Repositories to look at, with the branches a push moved; one waits at most once. */
    const waiting = new Map<TangledRepo, Set<string>>();
    const rung = yield* Queue.sliding<void>(1);

    const nudge: Watch["Service"]["nudge"] = (repo, branch) =>
      Effect.suspend(() => {
        const branches = waiting.get(repo) ?? new Set();
        waiting.set(repo, branches);

        if (branch !== undefined) branches.add(branch);

        return Queue.offer(rung, undefined).pipe(Effect.asVoid);
      });

    /** Submits a round for each open pull request whose branch moved past its newest one. */
    const submitRounds = (project: Project, repo: TangledRepo, tips: ReadonlyMap<string, string>) =>
      Effect.gen(function* () {
        const behind = (yield* knot.tickets(repo)).filter(
          (t) => t.state === "open" && isOwn(repo, t) && headOf(repo, t, tips).sha !== t.round.head,
        );

        if (behind.length === 0) return;
        yield* mirror.fetch(project.name);

        for (const ticket of behind) {
          const { base, head, sha } = headOf(repo, ticket, tips);
          const target = tips.get(base);

          if (target === undefined) continue;
          yield* knot.submit(repo, ticket.number, {
            base: yield* mirror.mergeBase(project.name, target, sha),
            head: sha,
            branch: head,
          });
        }
      });

    const look = (repo: TangledRepo, pushed: ReadonlySet<string>) =>
      Effect.gen(function* () {
        const tips = yield* knot.branches(repo);

        // Enrolls the repository too, when the push brings its pipeline.
        for (const branch of pushed) {
          const sha = tips.get(branch);

          if (sha !== undefined) yield* intake.tell(repo, { _tag: "Pushed", branch, sha });
        }

        const project = yield* projects.byRepo(repo);

        if (project === undefined) return;
        // The runs don't wait for a round, and a failed one is the next look's.
        yield* submitRounds(project, repo, tips).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(`submitting rounds of ${project.name} failed`, cause),
          ),
        );
        yield* intake.sweep(project);
      });

    yield* Effect.gen(function* () {
      yield* Queue.take(rung);
      const now = [...waiting];
      waiting.clear();
      yield* Effect.forEach(now, ([repo, branches]) => look(repo, branches), {
        concurrency: 4,
        discard: true,
      });
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("looking at the knot failed", cause)),
      Effect.forever,
      Effect.forkScoped,
    );

    let known: ReadonlyMap<TangledRepo, string> = new Map();

    // Finds what no call brought: a pull request opened, closed or retargeted, and a lost push.
    yield* Effect.gen(function* () {
      const revisions = yield* knot.revisions;

      for (const [repo, rev] of revisions) if (known.get(repo) !== rev) yield* nudge(repo);
      known = revisions;
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("reading the knot's revisions failed", cause)),
      Effect.repeat(Schedule.spaced("10 seconds")),
      Effect.forkScoped,
    );

    return { nudge };
  }),
);
