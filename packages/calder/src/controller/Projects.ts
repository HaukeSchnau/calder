import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { Config } from "./Config.ts";
import { type Found, Hosting, isTangled, type Repo } from "./Forge.ts";
import { Visibility } from "./Visibility.ts";

export interface Project {
  readonly name: string;
  readonly repo: Repo;
  /** The repositories it had before this one, whose URLs flake inputs may still name. */
  readonly earlier?: ReadonlyArray<Repo>;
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
 * history stays, until their forge calls their repository by another name (`moved`) or the configuration
 * declares it under another one.
 */
export class Projects extends Context.Service<
  Projects,
  {
    readonly get: (name: string) => Project | undefined;
    readonly all: () => ReadonlyArray<Project>;
    /**
     * The project of a repository. One its forge offers Calder is enrolled when the revision `sha` or its
     * default branch carries `.calder/ci.ts`. `found` is what the forge says of it, when the caller has that.
     */
    readonly byRepo: (
      repo: string,
      at?: { readonly sha?: string | undefined; readonly found?: Found | undefined },
    ) => Effect.Effect<Project | undefined>;
    /**
     * A project whose repository Gitea now calls `to`, after a rename or a transfer. Gitea redirects the old
     * name, so the project would build the commits that the project of `to` builds. An enrolled one stops
     * being a project once none of its runs is unfinished, and its runs stay for retention to prune like any
     * other. Returns false for one the configuration declares, which stays a project and is logged once.
     */
    readonly moved: (project: Project, to: Repo) => Effect.Effect<boolean>;
  }
>()("calder/controller/Projects") {}

/** What Calder keeps per pull request, by its number, which each repository counts from 1. */
const perPull = ["comments", "pr_notes", "merges", "shipments", "pull_closes"];

export const layer = Layer.effect(Projects)(
  Effect.gen(function* () {
    const config = yield* Config;
    const hosting = yield* Hosting;
    const sql = yield* SqlClient.SqlClient;
    const visibility = yield* Visibility;
    const projects = new Map<string, Project>();

    const add = (project: Project) => {
      projects.set(project.name, project);
      visibility.name(project.name, project.repo);
    };

    const stored = yield* sql<{
      name: string;
      repo: Repo;
      default_branch: string;
    }>`select * from projects`.pipe(Effect.orDie);

    // Without a Gitea nothing answers for its repositories. Their rows and runs stay, for retention to prune.
    const served = stored.filter((row) => config.gitea !== null || isTangled(row.repo));

    for (const row of served)
      add({
        name: row.name,
        repo: row.repo,
        defaultBranch: row.default_branch,
        targets: null,
        secrets: {},
      });

    for (const [name, p] of Object.entries(config.projects)) {
      add({
        name,
        repo: p.repo,
        defaultBranch: p.defaultBranch,
        targets: p.targets ?? null,
        secrets: p.secrets ?? {},
        defaultBranchSecrets: p.defaultBranchSecrets ?? {},
        largeEvaluations: p.largeEvaluations === true,
        retryDeploys: p.retryDeploys !== false,
        reach: p.reach ?? [],
      });
    }

    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const find = (repo: string) => [...projects.values()].find((p) => same(p.repo, repo));

    /**
     * The project with its earlier repositories. Where its repository is another than the last one it had,
     * what Calder kept of that one's pull requests goes, once. One that its forge only renamed is the same
     * still. A forge that doesn't say so counts as another: a merge request kept wrongly could merge the new
     * repository's pull request of that number, and one dropped wrongly is asked for again.
     */
    const settled = (project: Project) =>
      Effect.gen(function* () {
        const [last] = yield* sql<{
          id: number;
          repo: Repo;
        }>`select id, repo from project_repos where project = ${project.name} order by id desc limit 1`;

        const note = sql`insert into project_repos (project, repo, since) values (${project.name}, ${project.repo}, ${Date.now()})`;

        if (last === undefined) yield* note;
        else if (!same(last.repo, project.repo)) {
          const renamed = yield* hosting.nameNow(last.repo).pipe(
            Effect.map((name) => same(name, project.repo)),
            Effect.timeout("30 seconds"),
            Effect.catchCause(() => Effect.succeed(false)),
          );

          if (renamed)
            yield* sql`update project_repos set repo = ${project.repo} where id = ${last.id}`;
          else {
            yield* sql.withTransaction(
              Effect.gen(function* () {
                for (const table of perPull)
                  yield* sql`delete from ${sql(table)} where project = ${project.name}`;
                yield* sql`delete from output_limits where project = ${project.name} and pr != 0`;
                yield* note;
              }),
            );
            yield* Effect.logInfo(
              `${project.name} moved from ${last.repo} to ${project.repo}, so Calder forgot the old pull requests' comments and merge requests`,
            );
          }
        }

        const earlier = yield* sql<{
          repo: Repo;
        }>`select distinct repo from project_repos where project = ${project.name} and lower(repo) != lower(${project.repo})`;

        return { ...project, earlier: earlier.map((row) => row.repo) };
      }).pipe(Effect.orDie);

    for (const project of projects.values()) add(yield* settled(project));

    const byRepo: Projects["Service"]["byRepo"] = (repo, at = {}) =>
      Effect.gen(function* () {
        const known = find(repo);

        if (known !== undefined) return known;

        // One a project moved away from holds an old copy of its code, not another project.
        if ([...projects.values()].some((p) => p.earlier?.some((r) => same(r, repo)) === true))
          return undefined;
        const found = at.found ?? (yield* hosting.offered(repo));

        if (found === undefined) return undefined;

        const enrolling: Project = {
          name: found.name.toLowerCase(),
          repo: found.repo,
          defaultBranch: found.defaultBranch,
          targets: null,
          secrets: {},
        };

        const carries =
          (at.sha !== undefined && (yield* hosting.carriesPipeline(found.repo, at.sha))) ||
          (yield* hosting.carriesPipeline(found.repo, found.defaultBranch));

        if (!carries) return undefined;

        // Another event of the repository may have enrolled it meanwhile, or another repository has the name:
        // only the insert that took it enrolls it.
        if (projects.has(enrolling.name)) return find(repo);
        const project = yield* settled(enrolling);

        // The row and the map change together, also when the caller goes away meanwhile.
        const enrolled = yield* Effect.uninterruptible(
          sql`insert into projects (name, repo, default_branch, created_at)
        values (${project.name}, ${project.repo}, ${project.defaultBranch}, ${Date.now()}) on conflict do nothing
        returning name`.pipe(
            Effect.orDie,
            Effect.tap((rows) => Effect.sync(() => rows.length > 0 && add(project))),
          ),
        );

        if (enrolled.length === 0) return find(repo);
        yield* Effect.logInfo(`enrolled ${project.repo} as ${project.name}`);

        return project;
      });

    /** Drops an enrolled project that never ran and whose default branch carries no ci.ts. */
    const forget = (project: Project) =>
      Effect.gen(function* () {
        if (yield* hosting.carriesPipeline(project.repo, project.defaultBranch)) return;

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

    /** Drops an enrolled project whose commits another project builds. */
    const drop = (project: Project, why: string) =>
      Effect.gen(function* () {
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

        if (gone.length > 0) yield* Effect.logInfo(`dropped ${project.name}: ${why}`);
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

        yield* drop(
          project,
          `Gitea calls ${project.repo} ${to} now, whose project builds its commits`,
        );

        return true;
      });

    // Webhooks enroll a repository on its next push; this finds the ones that carry ci.ts already.
    const scan = hosting.repos.pipe(
      Effect.flatMap(
        Effect.forEach(
          (found) => {
            const { repo, defaultBranch } = found;
            const known = find(repo);

            if (known === undefined) return byRepo(repo, { found });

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
    );

    const enrolled = served.flatMap((row) =>
      config.projects[row.name] === undefined ? [projects.get(row.name)!] : [],
    );

    const tidy = (project: Project) => {
      const declared = Object.entries(config.projects).find(([, p]) => same(p.repo, project.repo));

      return declared === undefined
        ? forget(project)
        : drop(project, `the configuration declares ${project.repo} as ${declared[0]}`);
    };

    yield* Effect.forEach(enrolled, tidy, { concurrency: 4, discard: true }).pipe(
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
