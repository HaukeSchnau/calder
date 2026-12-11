import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { Config } from "./Config.ts";
import { Gitea } from "./Gitea.ts";

export interface Project {
  readonly name: string;
  /** Gitea `owner/name`. */
  readonly repo: string;
  readonly defaultBranch: string;
  /** Promotion endpoints, when configured; otherwise Calder asks the fleet which hosts run the app. */
  readonly targets: ReadonlyArray<string> | null;
  /** Secrets steps may be granted: name to a file the controller can read. */
  readonly secrets: { readonly [name: string]: string };
  /** Secrets only runs of the default branch get (Config's `defaultBranchSecrets`). */
  readonly defaultBranchSecrets?: { readonly [name: string]: string };
  /** Pull requests' plans and build evaluations run in the larger pull-request unit (Config's `largeEvaluations`). */
  readonly largeEvaluations?: boolean;
  /** False keeps Calder from rerunning the head's failed deploy (Config's `retryDeploys`). */
  readonly retryDeploys?: boolean;
  /** Hosts its pull requests' tasks may reach on private addresses (Config's `reach`). */
  readonly reach?: ReadonlyArray<string>;
}

/**
 * Every repository of an allowed owner that carries `.calder/ci.ts` is a project; configuration only adds
 * overrides (another name, fixed targets, secrets). Enrolled projects that ran are kept, so their
 * history stays, until Gitea calls their repository by another name (`moved`).
 */
export class Projects extends Context.Service<
  Projects,
  {
    readonly get: (name: string) => Project | undefined;
    readonly all: () => ReadonlyArray<Project>;
    /**
     * The project of a repository. One of an allowed owner is enrolled when the revision `sha` or its
     * default branch carries `.calder/ci.ts`. Its default branch is `defaultBranch`, from Gitea's list of the
     * owner's repositories, or Gitea's answer.
     */
    readonly byRepo: (
      repo: string,
      at?: { readonly sha?: string | undefined; readonly defaultBranch?: string | undefined },
    ) => Effect.Effect<Project | undefined>;
    /**
     * A project whose repository Gitea now calls `to`, after a rename or a transfer. Gitea redirects the old
     * name, so the project would build the commits that the project of `to` builds. An enrolled one stops
     * being a project once none of its runs is unfinished, and its runs stay for retention to prune like any
     * other. Returns false for one the configuration declares, which stays a project and is logged once.
     */
    readonly moved: (project: Project, to: string) => Effect.Effect<boolean>;
  }
>()("calder/controller/Projects") {}

export const layer = Layer.effect(Projects)(
  Effect.gen(function* () {
    const config = yield* Config;
    const gitea = yield* Gitea;
    const sql = yield* SqlClient.SqlClient;
    const projects = new Map<string, Project>();
    const add = (project: Project) => projects.set(project.name, project);

    const stored = yield* sql<{
      name: string;
      repo: string;
      default_branch: string;
    }>`select * from projects`.pipe(Effect.orDie);

    for (const row of stored)
      add({
        name: row.name,
        repo: row.repo,
        defaultBranch: row.default_branch,
        targets: null,
        secrets: {},
      });
    const branchFromRepo = new Set<string>();

    for (const [name, p] of Object.entries(config.projects)) {
      if (p.defaultBranch === undefined) branchFromRepo.add(name);
      add({
        name,
        repo: p.repo,
        defaultBranch: p.defaultBranch ?? "main",
        targets: p.targets ?? null,
        secrets: p.secrets ?? {},
        defaultBranchSecrets: p.defaultBranchSecrets ?? {},
        largeEvaluations: p.largeEvaluations === true,
        retryDeploys: p.retryDeploys !== false,
        reach: p.reach ?? [],
      });
    }

    const hasPipeline = (repo: string, ref: string) => gitea.hasFile(repo, ref, ".calder/ci.ts");

    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const find = (repo: string) => [...projects.values()].find((p) => same(p.repo, repo));

    const byRepo: Projects["Service"]["byRepo"] = (repo, at = {}) =>
      Effect.gen(function* () {
        const known = find(repo);

        if (known !== undefined) return known;
        const [owner, name] = repo.split("/");

        if (owner === undefined || name === undefined || !config.owners.includes(owner))
          return undefined;

        const project: Project = {
          name: name.toLowerCase(),
          repo,
          defaultBranch:
            at.defaultBranch ??
            (yield* gitea.repos(owner)).find((r) => r.repo.toLowerCase() === repo.toLowerCase())
              ?.defaultBranch ??
            "main",
          targets: null,
          secrets: {},
        };

        const carries =
          (at.sha !== undefined && (yield* hasPipeline(repo, at.sha))) ||
          (yield* hasPipeline(repo, project.defaultBranch));

        if (!carries) return undefined;

        if (!same(yield* gitea.fullName(repo), repo)) return undefined;

        // Another event of the repository may have enrolled it meanwhile, or another repository has the name:
        // only the insert that took it enrolls it.
        if (projects.has(project.name)) return find(repo);

        // The row and the map change together, also when the caller goes away meanwhile.
        const enrolled = yield* Effect.uninterruptible(
          sql`insert into projects (name, repo, default_branch, created_at)
        values (${project.name}, ${repo}, ${project.defaultBranch}, ${Date.now()}) on conflict do nothing
        returning name`.pipe(
            Effect.orDie,
            Effect.tap((rows) => Effect.sync(() => rows.length > 0 && add(project))),
          ),
        );

        if (enrolled.length === 0) return find(repo);
        yield* Effect.logInfo(`enrolled ${repo} as ${project.name}`);

        return project;
      });

    /** Drops an enrolled project that never ran and whose default branch carries no ci.ts. */
    const forget = (project: Project) =>
      Effect.gen(function* () {
        if (yield* hasPipeline(project.repo, project.defaultBranch)) return;

        // Only while no run exists, decided in one statement, and the map follows the row.
        const gone = yield* Effect.uninterruptible(
          sql`delete from projects where name = ${project.name}
          and not exists (select 1 from runs where project = ${project.name}) returning name`.pipe(
            Effect.tap((rows) =>
              Effect.sync(() => rows.length > 0 && projects.delete(project.name)),
            ),
          ),
        );

        if (gone.length === 0) return;
        yield* Effect.logInfo(
          `forgot ${project.repo}: it never ran and ${project.defaultBranch} has no .calder/ci.ts`,
        );
      });

    /** Declared projects whose repository moved, which Calder logged. */
    const declaredMoved = new Set<string>();

    const moved: Projects["Service"]["moved"] = (project, to) =>
      Effect.gen(function* () {
        if (config.projects[project.name] !== undefined) {
          if (!declaredMoved.has(project.name))
            yield* Effect.logWarning(
              `Gitea calls ${project.repo} ${to} now, but the configuration declares ${project.name} with ${project.repo}`,
            );
          declaredMoved.add(project.name);

          return false;
        }

        // Only while none of its runs is unfinished (Workflow.ts resumes those), decided in one statement: a run
        // that ended outlives its project, one that still runs needs it. The map follows the row.
        const gone = yield* Effect.uninterruptible(
          sql`delete from projects where name = ${project.name} and not exists (select 1 from runs
          where project = ${project.name}
            and (status in ('queued', 'planning', 'running') or (status = 'cancelled' and finished_at is null)))
          returning name`.pipe(
            Effect.orDie,
            Effect.tap((rows) =>
              Effect.sync(() => rows.length > 0 && projects.delete(project.name)),
            ),
          ),
        );

        if (gone.length > 0)
          yield* Effect.logInfo(
            `dropped ${project.name}: Gitea calls ${project.repo} ${to} now, whose project builds its commits`,
          );

        return true;
      });

    // Webhooks enroll a repository on its next push; this finds the ones that carry ci.ts already.
    const scan = Effect.forEach(
      config.owners,
      (owner) =>
        gitea.repos(owner).pipe(
          Effect.flatMap(
            Effect.forEach(
              ({ repo, defaultBranch }) => {
                const known = find(repo);

                if (known === undefined) return byRepo(repo, { defaultBranch });

                if (branchFromRepo.has(known.name)) add({ ...known, defaultBranch });

                // One that enrolled itself kept the default branch its first webhook named, before Calder
                // asked Gitea, and whose runs are the default branch's is Gitea's to say.
                if (
                  config.projects[known.name] === undefined &&
                  known.defaultBranch !== defaultBranch
                ) {
                  add({ ...known, defaultBranch });

                  return sql`update projects set default_branch = ${defaultBranch} where name = ${known.name}`.pipe(
                    Effect.orDie,
                  );
                }

                return Effect.void;
              },
              { concurrency: 4, discard: true },
            ),
          ),
        ),
      { discard: true },
    );

    const enrolled = stored.flatMap((row) =>
      config.projects[row.name] === undefined ? [projects.get(row.name)!] : [],
    );

    yield* Effect.forEach(enrolled, forget, { concurrency: 4, discard: true }).pipe(
      Effect.andThen(scan),
      Effect.catchCause((cause) => Effect.logWarning("scanning for projects failed", cause)),
      Effect.forkScoped,
    );

    return {
      get: (name) => projects.get(name),
      all: () => [...projects.values()].toSorted((a, b) => a.name.localeCompare(b.name)),
      byRepo,
      moved,
    };
  }),
);
