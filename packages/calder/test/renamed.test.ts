import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as Catchup from "#/controller/Catchup.ts";
import { Closes } from "#/controller/Closes.ts";
import * as Intake from "#/controller/Intake.ts";
import type { GiteaRepo } from "#/controller/Forge.ts";
import { Mirror } from "#/controller/Mirror.ts";
import * as Projects from "#/controller/Projects.ts";
import * as Rows from "#/controller/Rows.ts";
import { Runs } from "#/controller/Workflow.ts";
import { config } from "./config.ts";
import * as forge from "./forge.ts";
import { drive, unused } from "./drive.ts";
import { insertRun, layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

/** Gitea's names of repositories since renamed, whose old names it redirects to these. */
const renamed: Record<string, GiteaRepo> = {
  "schnau/hummel": "schnau/beetkompass",
  "schnau/busy": "schnau/bee",
  "schnau/declared": "schnau/elsewhere",
};

/**
 * Calder's projects with Gitea answering through its redirects, Gitea's names of renamed repositories, which a
 * test may add to, and the projects the catch-up ran.
 */
const world = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ensured: Array<string> = [];
  const names = { ...renamed };

  const layer = Intake.layer.pipe(
    Layer.provideMerge(Projects.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(SqlClient.SqlClient)(sql),
        config({
          owners: ["schnau"],
          projects: { declared: { repo: "schnau/declared", defaultBranch: "main" } },
        }),
        forge.gitea(
          {
            repo: (repo) =>
              Effect.succeed({
                repo: names[repo] ?? (repo as GiteaRepo),
                defaultBranch: "main",
              }),
            head: () => Effect.succeed("head"),
            openPulls: () => Effect.succeed([]),
            repos: () => Effect.succeed([]),
            hasFile: () => Effect.succeed(true),
            status: unused,
            comment: unused,
            pull: unused,
            mergePull: unused,
            closedPulls: unused,
          },
          { owners: ["schnau"] },
        ),
        Layer.succeed(Mirror)({
          path: () => "/mirror",
          fetch: () => Effect.void,
          hasPipeline: () => Effect.succeed(true),
          mergeBase: unused,
          branches: () => Effect.succeed(null),
          ref: unused,
          join: unused,
          pipelineTree: unused,
          commit: unused,
          between: unused,
          contains: unused,
          pipelineDir: unused,
          flake: () => "",
          byUrl: () => ({}),
          train: unused,
          merge: unused,
          conflicts: unused,
          trainOf: unused,
          push: unused,
        }),
        Layer.succeed(Runs)({
          create: unused,
          ensure: (input) =>
            Effect.sync(() => void ensured.push(input.project)).pipe(Effect.as({} as never)),
          cancel: unused,
          rerun: unused,
          audit: unused,
          local: (_claim, effect) => effect,
        }),
        Layer.succeed(Closes)({ close: unused, catchUp: () => Effect.void }),
      ),
    ),
  );

  return { ensured, names, layer };
});

describe("a project whose repository Gitea renamed", () => {
  it.effect(
    "stops being one once its runs ended, without catching up meanwhile, unless the configuration declares it",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        for (const name of ["hummel", "busy", "kept"])
          yield* sql`insert into projects (name, repo, default_branch, created_at) values (${name}, ${`schnau/${name}`}, 'main', 0)`;

        // hummel's runs of beetkompass's commits failed for want of beetkompass's secrets.
        yield* insertRun("hummel-1", { at: 1, status: "failed" });
        yield* insertRun("busy-1", { at: 1, status: "running" });
        const { ensured, names, layer } = yield* world;

        const projects = yield* Effect.gen(function* () {
          const projects = yield* Projects.Projects;
          const sweep = yield* Catchup.make;
          // Enrolled after the controller started, and renamed since.
          yield* projects.byRepo("schnau/late", { sha: "abc" });
          names["schnau/late"] = "schnau/later";
          yield* sweep;
          const first = projects.all().map((p) => p.name);
          yield* sql`update runs set status = 'passed' where id = 'busy-1'`;
          yield* sweep;

          return [first, projects.all().map((p) => p.name)];
        }).pipe(Effect.provide(layer));

        expect(projects).toEqual([
          ["busy", "declared", "kept"],
          ["declared", "kept"],
        ]);
        expect(ensured).toEqual(["declared", "kept"]);
        expect(yield* sql`select name from projects order by name`).toEqual([{ name: "kept" }]);
        expect(yield* sql`select id from runs order by id`).toEqual([
          { id: "busy-1" },
          { id: "hummel-1" },
        ]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("isn't enrolled again by its old name", () =>
    Effect.gen(function* () {
      const { layer } = yield* world;

      const enrolled = yield* Effect.gen(function* () {
        const projects = yield* Projects.Projects;

        return yield* projects.byRepo("schnau/hummel", { sha: "abc" });
      }).pipe(Effect.provide(layer));

      expect(enrolled).toBeUndefined();
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`select name from projects`).toEqual([]);
    }).pipe(Effect.provide(sqlite)),
  );
});

describe("a run whose project is gone", () => {
  it.live("is cancelled instead of planned, and tells Gitea nothing", () =>
    Effect.gen(function* () {
      const { status, jobs, statuses, read } = yield* drive({
        steps: [],
        unplanned: true,
        gone: true,
        read: Effect.map(Rows.loadRun("app-2"), (run) => run?.error),
      });

      expect(status).toBe("cancelled");
      expect(read).toBe("app is no longer a project");
      expect(jobs).toEqual([]);
      expect(statuses).toEqual(new Map());
    }),
  );
});
