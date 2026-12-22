import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as forge from "./forge.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as Projects from "#/controller/Projects.ts";
import { config } from "./config.ts";
import { insertRun, layer } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const unused = () => Effect.die("unused");

/** Gitea where `files` lists the `repo@ref:path` that exist, and `repos` the owner's repositories. */
const gitea = (
  files: ReadonlyArray<string>,
  repos: ReadonlyArray<{ readonly repo: string; readonly defaultBranch: string }> = [],
) =>
  forge.gitea(
    {
      status: unused,
      requiredChecks: unused,
      head: unused,
      pullTitle: unused,
      comment: unused,
      repos: () => Effect.succeed(repos),
      hasFile: (repo, ref, path) => Effect.succeed(files.includes(`${repo}@${ref}:${path}`)),
      fullName: (repo) => Effect.succeed(repo),
      pull: unused,
      mergedPull: unused,
      mergePull: unused,
      openPulls: unused,
      closedPulls: unused,
    },
    { owners: ["schnau"] },
  );

const projects = (
  files: ReadonlyArray<string>,
  repos?: ReadonlyArray<{ readonly repo: string; readonly defaultBranch: string }>,
) =>
  Projects.layer.pipe(
    Layer.provide([
      gitea(files, repos),
      config({ owners: ["schnau"], projects: { configured: { repo: "schnau/configured" } } }),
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
              found: {
                repo: "schnau/default",
                name: "default",
                defaultBranch: "trunk",
                offered: true,
              },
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
