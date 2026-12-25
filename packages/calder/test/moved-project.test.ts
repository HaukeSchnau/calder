import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vite-plus/test";
import * as Comments from "#/controller/Comments.ts";
import type { GiteaRepo } from "#/controller/Forge.ts";
import * as Mirror from "#/controller/Mirror.ts";
import * as Projects from "#/controller/Projects.ts";
import { config } from "./config.ts";
import { unused } from "./drive.ts";
import * as forge from "./forge.ts";
import { layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const git = (...args: ReadonlyArray<string>) =>
  execFileSync("git", args, {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  }).trim();

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

/** What Calder keeps per pull request, counted per project, in the order `fill` fills the tables. */
const kept = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{ project: string; n: number }>`select project, count(*) as n from (
    select project from comments union all select project from pr_notes union all select project from merges
    union all select project from shipments union all select project from pull_closes
    union all select project from output_limits where pr != 0
  ) group by project order by project`;
});

const fill = (project: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`insert into comments (project, pr, step, comment_id) values (${project}, 7, '', 70)`;
    yield* sql`insert into pr_notes (project, pr, step, run_id, markdown, at) values (${project}, 7, 's', 'r', 'm', 1)`;
    yield* sql`insert into merges (project, pr, base, status, message, requested_at) values (${project}, 7, 'main', 'waiting', null, 1)`;
    yield* sql`insert into shipments (project, sha, pr, run_id, comment_id) values (${project}, 'a', 7, 'r', 71)`;
    yield* sql`insert into pull_closes (project, pr, settled) values (${project}, 7, 1)`;
    yield* sql`insert or replace into output_limits (project, step, pr, keep, run) values (${project}, 's', 7, 0, 1), (${project}, 's', 0, 9, 1)`;
  });

/**
 * Starts a controller on the test's database whose configuration gives the project `app` the repository
 * `repo`, and runs `use` with it. Gitea has the repositories of `names`, by the names it was asked for, and
 * records its comments.
 */
const start = <A, E>(
  options: {
    readonly repo: GiteaRepo;
    readonly names?: Record<string, GiteaRepo>;
    readonly listed?: ReadonlyArray<GiteaRepo>;
    readonly down?: boolean;
    readonly state?: string;
    readonly gitea?: string;
    readonly comments?: Array<string>;
  },
  use: Effect.Effect<A, E, Projects.Projects | Mirror.Mirror | Comments.Comments>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const settings = {
      stateDir: options.state ?? mkdtempSync(join(tmpdir(), "calder-state-")),
      owners: ["schnau"],
      gitea: { url: `file://${options.gitea ?? "/forge"}`, tokenFile: "", webhookSecretFile: "" },
      projects: {
        app: { repo: options.repo, defaultBranch: "main" },
        other: { repo: "schnau/other" as const, defaultBranch: "main" },
      },
    };

    const layer = Layer.mergeAll(Mirror.layer, Comments.layer).pipe(
      Layer.provideMerge(Projects.layer),
      Layer.provide([
        Layer.succeed(SqlClient.SqlClient)(sql),
        config(settings),
        processes,
        forge.gitea(
          {
            repo: (repo) =>
              options.down === true
                ? Effect.die(new Error("Gitea is down"))
                : Effect.succeed({
                    repo: options.names?.[repo] ?? (repo as GiteaRepo),
                    defaultBranch: "main",
                  }),
            repos: () =>
              Effect.succeed(
                (options.listed ?? []).map((repo) => ({ repo, defaultBranch: "main" })),
              ),
            hasFile: () => Effect.succeed(true),
            comment: (repo, pr, _body, existing) =>
              Effect.sync(() => {
                options.comments?.push(`${repo}#${pr} ${existing ?? "new"}`);

                return existing ?? 100 + (options.comments?.length ?? 0);
              }),
            status: unused,
            head: unused,
            pull: unused,
            mergePull: unused,
            openPulls: unused,
            closedPulls: unused,
          },
          settings,
        ),
      ]),
    );

    return yield* use.pipe(Effect.provide(layer), Effect.scoped);
  });

const none = Effect.void;

describe("a project whose repository changes", () => {
  it.effect("forgets the old one's pull requests once, and no other project's", () =>
    Effect.gen(function* () {
      yield* fill("app");
      yield* fill("other");

      const both = [
        { project: "app", n: 6 },
        { project: "other", n: 6 },
      ];

      // The first start of this version, and any later one that changes nothing, keep them.
      yield* start({ repo: "schnau/app" }, none);
      yield* start({ repo: "schnau/App" }, none);
      expect(yield* kept).toEqual(both);

      yield* start({ repo: "schnau/new" }, none);
      expect(yield* kept).toEqual([{ project: "other", n: 6 }]);

      yield* fill("app");
      yield* start({ repo: "schnau/new" }, none);
      expect(yield* kept).toEqual(both);

      // Back again, the first repository's numbers are others than the second's.
      yield* start({ repo: "schnau/app" }, none);
      expect(yield* kept).toEqual([{ project: "other", n: 6 }]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("keeps them when Gitea only renamed it, but not when Gitea can't say so", () =>
    Effect.gen(function* () {
      yield* start({ repo: "schnau/app" }, none);
      yield* fill("app");

      const earlier = yield* start(
        { repo: "schnau/renamed", names: { "schnau/app": "schnau/renamed" } },
        Effect.map(Projects.Projects, (projects) => projects.get("app")?.earlier),
      );

      expect(yield* kept).toEqual([{ project: "app", n: 6 }]);
      expect(earlier).toEqual([]);

      yield* start({ repo: "schnau/again", down: true }, none);
      expect(yield* kept).toEqual([]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("leaves no second project of the repository it moved away from", () =>
    Effect.gen(function* () {
      yield* start({ repo: "schnau/old-name" }, none);

      const projects = yield* start(
        { repo: "schnau/new", listed: ["schnau/old-name", "schnau/new", "schnau/unrelated"] },
        Effect.gen(function* () {
          const projects = yield* Projects.Projects;
          // Lets the startup scan, which runs in the background, finish.
          yield* Effect.yieldNow.pipe(Effect.repeat({ times: 50 }));
          yield* projects.byRepo("schnau/old-name", { sha: "abc" });

          return projects.all().map((p) => p.name);
        }),
      );

      expect(projects).toEqual(["app", "other", "unrelated"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.live(
    "fetches the new one, answers flake inputs under the old one's URLs, and comments anew",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const state = mkdtempSync(join(tmpdir(), "calder-state-"));
        const gitea = mkdtempSync(join(tmpdir(), "calder-forge-"));
        const comments: Array<string> = [];
        const work = join(gitea, "work");
        git("init", "-q", "-b", "main", work);

        /** Pushes a commit to `main` of a new repository. */
        const create = (repo: string) => {
          const dir = join(gitea, `${repo}.git`);
          git("init", "-q", "--bare", dir);
          git("-C", work, "commit", "-q", "--allow-empty", "-m", repo);
          git("-C", work, "push", "-q", dir, "HEAD:refs/heads/main");

          return git("-C", work, "rev-parse", "HEAD");
        };

        /** The run `id` of pull request 7 says something, and Calder comments a few seconds later. */
        const say = (id: string, at: number) =>
          Effect.gen(function* () {
            yield* sql`insert into runs (id, project, number, event, sha, branch, pr, commit_title, author, commit_time, trust, status,
              created_at, trace_id, span_id) values (${id}, 'app', ${at}, '{"_tag":"PullRequest","number":7}', ${id}, 'feature', 7, 't',
              'h', 0, 'pr', 'running', ${at}, 't', 's')`;
            yield* (yield* Comments.Comments).note(id, "preview", id);
            yield* Effect.sleep("3500 millis");
          });

        const heads = Effect.gen(function* () {
          const mirror = yield* Mirror.Mirror;
          yield* mirror.fetch("app");

          return {
            main: git("--git-dir", mirror.path("app"), "rev-parse", "refs/heads/main"),
            urls: Object.entries(mirror.byUrl())
              .filter(([, path]) => path === mirror.path("app"))
              .map(([url]) => url),
          };
        });

        const url = (repo: string) => [`ssh://git@/${repo}.git`, `file://${gitea}/${repo}.git`];
        const old = create("schnau/app");
        const moved = create("schnau/new");
        const common = { state, gitea, comments };

        const before = yield* start(
          { ...common, repo: "schnau/app" },
          Effect.andThen(say("app-1", 1), heads),
        );

        expect(before).toEqual({ main: old, urls: url("schnau/app") });

        const after = yield* start(
          { ...common, repo: "schnau/new" },
          Effect.gen(function* () {
            yield* say("app-2", 2);
            yield* say("app-3", 3);
            const found = yield* heads;
            yield* (yield* Mirror.Mirror).push("app", moved, "refs/heads/pushed");

            return found;
          }),
        );

        expect(after.main).toBe(moved);
        expect(after.urls.toSorted()).toEqual(
          [...url("schnau/app"), ...url("schnau/new")].toSorted(),
        );
        expect(comments).toEqual(["schnau/app#7 new", "schnau/new#7 new", "schnau/new#7 102"]);
        // What Calder pushes goes to the new one too.
        expect(git("--git-dir", join(gitea, "schnau/new.git"), "rev-parse", "pushed")).toBe(moved);
        expect(git("--git-dir", join(gitea, "schnau/app.git"), "branch", "--list", "pushed")).toBe(
          "",
        );
      }).pipe(Effect.provide(sqlite)),
    { timeout: 30_000 },
  );
});
