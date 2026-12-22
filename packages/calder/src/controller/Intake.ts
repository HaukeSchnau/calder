import { Event } from "@calder-ci/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Closes } from "./Closes.ts";
import { type Closing, Hosting, type PullHead, Pulls } from "./Forge.ts";
import { Mirror } from "./Mirror.ts";
import { type Project, Projects } from "./Projects.ts";
import { type RunInput, Runs } from "./Workflow.ts";

/** Something that happened at a forge, which it vouches for, as Gitea does by signing its webhook. */
export type Fact =
  | { readonly _tag: "Pushed"; readonly branch: string; readonly sha: string }
  /** A pull request that opened, reopened or whose head moved. */
  | { readonly _tag: "Proposed"; readonly pull: PullHead }
  | { readonly _tag: "Closed"; readonly closing: Closing };

/**
 * Turns what happens at a forge into runs. A forge's adapter tells the facts as they come and may lose some,
 * such as those of a controller that restarts, which `sweep` finds. Each starts its run once, whoever is first.
 */
export class Intake extends Context.Service<
  Intake,
  {
    /** Starts a fact's run in the background. Answers false for one that Calder ignores. */
    readonly tell: (project: Project, fact: Fact) => Effect.Effect<boolean>;
    /**
     * Starts the runs that the project's default branch head, open pull requests and closings should have and
     * don't. A project whose repository its forge now calls by another name gets none (Projects `moved`).
     */
    readonly sweep: (project: Project) => Effect.Effect<void>;
  }
>()("calder/controller/Intake") {}

const pushed = (project: Project, branch: string, sha: string): RunInput => ({
  project: project.name,
  event: { _tag: "Push", branch },
  sha,
});

const proposed = (project: Project, pull: PullHead): RunInput => ({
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

const short = (input: RunInput) => `${input.project}@${input.sha.slice(0, 12)}`;

export const layer = Layer.effect(Intake)(
  Effect.gen(function* () {
    const projects = yield* Projects;
    const hosting = yield* Hosting;
    const pulls = yield* Pulls;
    const mirror = yield* Mirror;
    const runs = yield* Runs;
    const closes = yield* Closes;
    // Heads already swept, so a revision whose plan matches no rule isn't planned again and again.
    const seen = new Set<string>();

    /** Starts the run unless there is one. Answers false when the revision carries no pipeline. */
    const ensure = (input: RunInput) =>
      Effect.gen(function* () {
        yield* mirror.fetch(input.project);
        const carries = yield* mirror.hasPipeline(input.project, input.sha);

        if (carries) yield* runs.ensure(input);

        return carries;
      });

    const start = (input: RunInput) =>
      ensure(input).pipe(
        Effect.tap((carries) =>
          Effect.logInfo(
            `${Event.describe(input.event)} of ${short(input)}${carries ? "" : " has no .calder/ci.ts, ignored"}`,
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logError(`taking ${Event.describe(input.event)} of ${short(input)} failed`, cause),
        ),
        Effect.forkDetach,
      );

    const catchUp = (input: RunInput) =>
      Effect.gen(function* () {
        const key = `${input.project}|${input.sha}|${JSON.stringify(input.event)}`;

        if (seen.has(key)) return;
        yield* ensure(input);
        // Seen only once it ran or can't, so a sweep after a failure tries again.
        seen.add(key);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`catching up on ${short(input)} failed`, cause),
        ),
      );

    return {
      tell: (project, fact) =>
        Effect.gen(function* () {
          switch (fact._tag) {
            case "Pushed":
              // `calder check` pushes its working copies here and starts their runs itself.
              if (fact.branch.startsWith("calder/check/")) return false;
              yield* start(pushed(project, fact.branch, fact.sha));
              break;
            case "Proposed":
              if (!fact.pull.offered) return false;
              yield* start(proposed(project, fact.pull));
              break;
            case "Closed":
              yield* closes.close(project, fact.closing).pipe(Effect.forkDetach);
          }

          return true;
        }),
      sweep: (project) =>
        Effect.gen(function* () {
          const name = yield* hosting.nameNow(project.repo);

          if (
            name.toLowerCase() !== project.repo.toLowerCase() &&
            (yield* projects.moved(project, name))
          )
            return;
          const head = yield* hosting.head(project.repo, project.defaultBranch);
          yield* catchUp(pushed(project, project.defaultBranch, head));

          for (const pull of yield* pulls.open(project.repo))
            if (pull.offered) yield* catchUp(proposed(project, pull));

          yield* closes.catchUp(project);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(`catching up on ${project.name} failed`, cause),
          ),
        ),
    };
  }),
);
