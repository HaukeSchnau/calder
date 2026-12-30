import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import type { GiteaRepo } from "#/controller/Forge.ts";
import type { Found } from "#/controller/Gitea.ts";
import * as Projects from "#/controller/Projects.ts";
import { config } from "./config.ts";
import * as forge from "./forge.ts";
import { insertRun, layer } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const unused = () => Effect.die("unused");

/** Gitea where `files` lists the `repo@ref:path` that exist, and `repos` the owner's repositories. */
const gitea = (files: ReadonlyArray<string>, repos: ReadonlyArray<Found> = []) =>
  forge.gitea(
    {
      status: unused,
      head: unused,
      comment: unused,
      repos: () => Effect.succeed(repos),
      hasFile: (repo, ref, path) => Effect.succeed(files.includes(`${repo}@${ref}:${path}`)),
      repo: (repo) =>
        Effect.succeed(
          repos.find((r) => r.repo === repo) ?? { repo: repo as GiteaRepo, defaultBranch: "main" },
        ),
      pull: unused,
      mergePull: unused,
      openPulls: unused,
      closedPulls: unused,
    },
    { owners: ["schnau"] },
  );

const projects = (files: ReadonlyArray<string>, repos?: ReadonlyArray<Found>) =>
  Projects.layer.pipe(
    Layer.provide([
      gitea(files, repos),
      config({
        owners: ["schnau"],
        projects: { configured: { repo: "schnau/configured", defaultBranch: "main" } },
      }),
    ]),
  );

/** Lets the startup scan, which runs in the background, finish. */
const scanned = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

describe("Projects", () => {
  it.effect(
    "takes the default branch of a repository a webhook enrols from Gitea, which the webhook can't say",
    () =>
      Effect.gen(function* () {
        const project = yield* Effect.gen(function* () {
          const p = yield* Projects.Projects;
          yield* scanned;

          return yield* p.byRepo("schnau/pushed", { sha: "abc" });
        }).pipe(
          Effect.provide(
            projects(
              ["schnau/pushed@abc:.calder/ci.ts"],
              [{ repo: "schnau/pushed", defaultBranch: "trunk" }],
            ),
          ),
        );

        expect(project?.defaultBranch).toBe("trunk");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("takes an enrolled repository's default branch from Gitea when it starts", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // From before Calder asked Gitea, when its first webhook named main. It ran, so Calder keeps it.
      yield* sql`insert into projects (name, repo, default_branch, created_at) values ('old', 'schnau/old', 'main', 0)`;
      yield* insertRun("old-1", { at: 1 });

      const branch = yield* Effect.gen(function* () {
        const p = yield* Projects.Projects;
        yield* scanned;

        return p.get("old")?.defaultBranch;
      }).pipe(
        Effect.provide(
          projects(
            ["schnau/old@trunk:.calder/ci.ts"],
            [{ repo: "schnau/old", defaultBranch: "trunk" }],
          ),
        ),
      );

      expect(branch).toBe("trunk");
      expect(yield* sql`select default_branch from projects where name = 'old'`).toEqual([
        { default_branch: "trunk" },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("serves no project of Gitea without one, and keeps its runs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`insert into projects (name, repo, default_branch, created_at) values ('old', 'schnau/old', 'main', 0)`;
      yield* insertRun("old-1", { at: 1 });
      const repo = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";

      const names = yield* Effect.gen(function* () {
        return (yield* Projects.Projects).all().map((project) => project.name);
      }).pipe(
        Effect.provide(
          Projects.layer.pipe(
            Layer.provide([
              gitea([]),
              config({ gitea: null, projects: { ours: { repo, defaultBranch: "main" } } }),
            ]),
          ),
        ),
      );

      expect(names).toEqual(["ours"]);
      expect(yield* sql`select id from runs`).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "keeps one project of a repository that enrolled before the configuration named it",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`insert into projects (name, repo, default_branch, created_at) values ('own-name', 'schnau/configured', 'main', 0)`;
        yield* insertRun("own-name-1", { at: 1 });

        const names = yield* Effect.gen(function* () {
          const p = yield* Projects.Projects;
          yield* scanned;

          return p.all().map((project) => project.name);
        }).pipe(Effect.provide(projects(["schnau/configured@main:.calder/ci.ts"])));

        expect(names).toEqual(["configured"]);
        expect(yield* sql`select name from projects`).toEqual([]);
        expect(yield* sql`select id from runs`).toHaveLength(1);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "enrols a repository once the pushed revision or its default branch carries ci.ts",
    () =>
      Effect.gen(function* () {
        const enrolled = yield* Effect.gen(function* () {
          const p = yield* Projects.Projects;
          yield* scanned;

          return [
            yield* p.byRepo("schnau/pushed", { sha: "abc" }),
            yield* p.byRepo("schnau/default", {
              found: { repo: "schnau/default", name: "default", defaultBranch: "trunk" },
            }),
            yield* p.byRepo("schnau/none", { sha: "abc" }),
            yield* p.byRepo("other/pushed", { sha: "abc" }),
          ].map((project) => project?.name);
        }).pipe(
          Effect.provide(
            projects([
              "schnau/pushed@abc:.calder/ci.ts",
              "schnau/default@trunk:.calder/ci.ts",
              "other/pushed@abc:.calder/ci.ts",
            ]),
          ),
        );

        expect(enrolled).toEqual(["pushed", "default", undefined, undefined]);
        const sql = yield* SqlClient.SqlClient;
        expect(yield* sql<{ name: string }>`select name from projects order by name`).toEqual([
          { name: "default" },
          { name: "pushed" },
        ]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "forgets enrolled projects that never ran and whose default branch carries no ci.ts",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        for (const name of ["idle", "ran", "carries", "configured"]) {
          yield* sql`insert into projects (name, repo, default_branch, created_at) values (${name}, ${`schnau/${name}`}, 'main', 0)`;
        }

        yield* insertRun("ran-1", { at: 0 });

        const left = yield* Effect.gen(function* () {
          const p = yield* Projects.Projects;
          yield* scanned;

          return p.all().map((project) => project.name);
        }).pipe(Effect.provide(projects(["schnau/carries@main:.calder/ci.ts"])));

        expect(left).toEqual(["carries", "configured", "ran"]);
        expect(yield* sql<{ name: string }>`select name from projects order by name`).toEqual([
          { name: "carries" },
          { name: "configured" },
          { name: "ran" },
        ]);
      }).pipe(Effect.provide(layer)),
  );
});
