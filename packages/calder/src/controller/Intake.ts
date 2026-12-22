import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Closes } from "./Closes.ts";
import { type Closing, Hosting, type PullHead, Pulls, type Repo } from "./Forge.ts";
import { Mirror } from "./Mirror.ts";
import { type Project, Projects } from "./Projects.ts";
import { type RunInput, Runs } from "./Workflow.ts";

/** Something a forge vouches for: Gitea by signing its webhook, Tangled by answering when Calder asks it. */
export type Fact =
  | { readonly _tag: "Pushed"; readonly branch: string; readonly sha: string }
  /** A pull request that opened, reopened or whose head moved. */
  | { readonly _tag: "Proposed"; readonly pull: PullHead }
  | { readonly _tag: "Closed"; readonly closing: Closing };

/**
 * Turns what happens at a forge into runs. A forge's adapter tells it facts as they come and may lose some, such
 * as while the controller restarts: `sweep` finds what they missed. Both start a run once, whichever is first.
 */
export class Intake extends Context.Service<
  Intake,
  {
    /**
     * Takes a fact and answers whether the repository is a project's, enrolling it if the fact brings a
     * pipeline. The run starts on its own after that.
     */
    readonly tell: (repo: Repo, fact: Fact) => Effect.Effect<boolean>;
    /** Starts the runs the project's default branch, open pull requests and closings should have and don't. */
    readonly sweep: (project: Project) => Effect.Effect<void>;
  }
>()("calder/controller/Intake") {}

const pullRequest = (project: Project, pull: PullHead): RunInput => ({
  project: project.name,
  event: {
    _tag: "PullRequest",
    number: pull.number,
    base: pull.base,
    head: pull.head,
    fork: pull.fork,
  },
  sha: pull.sha,
  fork: pull.fork,
});

export const layer = Layer.effect(Intake)(
  Effect.gen(function* () {
    const projects = yield* Projects;
    const hosting = yield* Hosting;
    const pulls = yield* Pulls;
    const mirror = yield* Mirror;
    const runs = yield* Runs;
    const closes = yield* Closes;
    // Heads already looked at, so a revision whose plan matches no rule isn't planned again and again.
    const seen = new Set<string>();

    const start = (input: RunInput) =>
      Effect.gen(function* () {
        const short = `${input.project}@${input.sha.slice(0, 12)}`;
        yield* mirror.fetch(input.project);

        if (!(yield* mirror.hasPipeline(input.project, input.sha)))
          return yield* Effect.logInfo(
            `${input.event._tag} for ${short} has no .calder/ci.ts, ignored`,
          );
        yield* Effect.logInfo(`${input.event._tag} for ${short}`);
        yield* runs.ensure(input);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`taking ${input.project}@${input.sha} failed`, cause),
        ),
        Effect.forkDetach,
      );

    const ensure = (input: RunInput) =>
      Effect.gen(function* () {
        const key = `${input.project}|${input.sha}|${JSON.stringify(input.event)}`;

        if (seen.has(key)) return;
        yield* mirror.fetch(input.project);

        // Seen only once it ran or can't, so a sweep after a failure tries again.
        if (yield* mirror.hasPipeline(input.project, input.sha)) yield* runs.ensure(input);
        seen.add(key);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `catching up on ${input.project}@${input.sha.slice(0, 12)} failed`,
            cause,
          ),
        ),
      );

    return {
      tell: (repo, fact) =>
        Effect.gen(function* () {
          const sha =
            fact._tag === "Pushed"
              ? fact.sha
              : fact._tag === "Proposed"
                ? fact.pull.sha
                : undefined;

          const project = yield* projects.byRepo(repo, { sha });

          if (project === undefined) return false;

          switch (fact._tag) {
            case "Pushed":
              // `calder check` pushes its working copies here and starts their runs itself.
              if (!fact.branch.startsWith("calder/check/"))
                yield* start({
                  project: project.name,
                  event: { _tag: "Push", branch: fact.branch },
                  sha: fact.sha,
                });
              break;
            case "Proposed":
              yield* start(pullRequest(project, fact.pull));
              break;
            case "Closed":
              yield* closes.close(project, fact.closing).pipe(Effect.forkDetach);
          }

          return true;
        }),
      sweep: (project) =>
        Effect.gen(function* () {
          const found = yield* hosting.describe(project.repo);

          if (found === undefined)
            return yield* Effect.logWarning(`${project.name}'s forge has no ${project.repo}`);

          if (
            found.repo.toLowerCase() !== project.repo.toLowerCase() &&
            (yield* projects.moved(project, found.repo))
          )
            return;
          const head = yield* hosting.head(project.repo, project.defaultBranch);
          yield* ensure({
            project: project.name,
            event: { _tag: "Push", branch: project.defaultBranch },
            sha: head,
          });

          for (const pull of yield* pulls.open(project)) yield* ensure(pullRequest(project, pull));

          yield* closes.catchUp(project);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(`catching up on ${project.name} failed`, cause),
          ),
        ),
    };
  }),
);
