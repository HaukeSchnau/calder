import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { type At, type GiteaRepo, Hosting, isTangled, Pulls, type TangledRepo } from "./Forge.ts";
import * as Gitea from "./gitea/Forge.ts";
import type { Project } from "./Projects.ts";
import * as Tangled from "./tangled/Forge.ts";

// Both forges behind the seam while repositories move. Goes with Gitea, when tangled/Forge.ts provides the
// ports itself.

export const hosting = Layer.effect(Hosting)(
  Effect.gen(function* () {
    const gitea = yield* Gitea.hosting;
    const tangled = yield* Tangled.hosting;

    // One forge that is down hides none of the other's.
    const listed = (repos: Hosting["Service"]["repos"]) =>
      repos.pipe(
        Effect.catchDefect((defect) =>
          Effect.logWarning("listing a forge's repositories failed", defect).pipe(Effect.as([])),
        ),
      );

    return {
      repos: Effect.zipWith(listed(gitea.repos), listed(tangled.repos), (a, b) => [...a, ...b]),
      describe: (repo) => (isTangled(repo) ? tangled.describe(repo) : gitea.describe(repo)),
      head: (repo, branch) =>
        isTangled(repo) ? tangled.head(repo, branch) : gitea.head(repo, branch),
      carriesPipeline: (repo, ref) =>
        isTangled(repo) ? tangled.carriesPipeline(repo, ref) : gitea.carriesPipeline(repo, ref),
      remote: (repo, access) =>
        isTangled(repo) ? tangled.remote(repo, access) : gitea.remote(repo),
      urls: (repo) => (isTangled(repo) ? tangled.urls(repo) : gitea.urls(repo)),
    };
  }),
);

export const pulls = Layer.effect(Pulls)(
  Effect.gen(function* () {
    const gitea = yield* Gitea.pulls;
    const tangled = yield* Tangled.pulls;

    const at = <A>(
      project: Project,
      onGitea: (project: At<GiteaRepo>) => A,
      onTangled: (project: At<TangledRepo>) => A,
    ) =>
      isTangled(project.repo)
        ? onTangled({ ...project, repo: project.repo })
        : onGitea({ ...project, repo: project.repo });

    return {
      get: (project, number) =>
        at(
          project,
          (p) => gitea.get(p, number),
          (p) => tangled.get(p, number),
        ),
      open: (project) => at(project, gitea.open, tangled.open),
      closedSince: (project, since) =>
        at(
          project,
          (p) => gitea.closedSince(p, since),
          (p) => tangled.closedSince(p, since),
        ),
      comment: (project, number, markdown, existing) =>
        at(
          project,
          (p) => gitea.comment(p, number, markdown, existing),
          (p) => tangled.comment(p, number, markdown, existing),
        ),
      land: (project, pull) =>
        at(
          project,
          (p) => gitea.land(p, pull),
          (p) => tangled.land(p, pull),
        ),
      landed: (project, pull) =>
        at(
          project,
          () => gitea.landed(),
          (p) => tangled.landed(p, pull),
        ),
    };
  }),
);
