import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { Gitea } from "#/controller/Gitea.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import * as Scheduler from "#/controller/Scheduler.ts";
import { type RunInput, Runs } from "#/controller/Workflow.ts";
import { unused } from "./drive.ts";
import { insertRun, layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const project: Project = {
  name: "app",
  repo: "o/app",
  defaultBranch: "main",
  targets: null,
  secrets: {},
};

const hourly = "23 * * * *";
const at = (time: string) => new Date(`2026-12-07T${time}`).getTime();

const daily = "40 4 * * *";

/**
 * The scheduler of `app`, whose newest hourly run started at `newest`, and the runs it starts. With
 * `failing`, Gitea fails its first answer.
 */
const scheduler = (newest: number | null, options: { readonly failing?: boolean } = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`insert into schedules (project, cron) values ('app', ${hourly}), ('app', ${daily})`;

    if (newest !== null)
      yield* insertRun("app-1", {
        at: newest,
        event: JSON.stringify({ _tag: "Schedule", cron: hourly }),
      });
    // A newer run of another event says nothing about the schedule.
    yield* insertRun("app-2", { at: at("11:59:00") });
    let answers = 0;
    const started: Array<RunInput> = [];

    const { catchUp } = yield* Scheduler.make.pipe(
      Effect.provide([
        Layer.succeed(SqlClient.SqlClient)(sql),
        Layer.succeed(Projects)({
          get: () => project,
          all: () => [project],
          byRepo: () => Effect.succeed(project),
        }),
        Layer.succeed(Runs)({
          create: (input) =>
            Effect.sync(() => void started.push(input)).pipe(Effect.as({} as never)),
          ensure: unused,
          cancel: unused,
          rerun: unused,
          audit: unused,
          local: (_claim, effect) => effect,
        }),
        Layer.succeed(Gitea)({
          head: () =>
            options.failing === true && answers++ === 0
              ? Effect.die(new Error("Gitea is away"))
              : Effect.succeed("main-sha"),
          openPulls: unused,
          closedPulls: unused,
          status: unused,
          requiredChecks: unused,
          pullTitle: unused,
          comment: unused,
          dispatch: unused,
          repos: unused,
          hasFile: unused,
          pull: unused,
          mergedPull: unused,
          updatePull: unused,
          mergePull: unused,
        }),
      ]),
    );

    return { catchUp, started };
  });

describe("a schedule after the controller's start", () => {
  it.effect("runs once for the ticks it missed while the controller was down", () =>
    Effect.gen(function* () {
      const { catchUp, started } = yield* scheduler(at("09:23:01"));
      // Down from before 10:23 until after 11:23.
      yield* catchUp(at("11:40:00"));

      expect(started).toEqual([
        { project: "app", event: { _tag: "Schedule", cron: hourly }, sha: "main-sha" },
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("waits for its next tick when it missed none", () =>
    Effect.gen(function* () {
      const { catchUp, started } = yield* scheduler(at("11:23:01"));
      yield* catchUp(at("11:40:00"));

      expect(started).toEqual([]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("counts the runs that started by the start, not those the minutes since started", () =>
    Effect.gen(function* () {
      const { catchUp, started } = yield* scheduler(at("09:23:01"));
      // The regular loop's first tick, while the catch-up came to this schedule only now.
      yield* insertRun("app-3", {
        at: at("11:41:01"),
        event: JSON.stringify({ _tag: "Schedule", cron: hourly }),
      });
      yield* catchUp(at("11:40:00"));

      expect(started.length).toBe(1);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("goes on with the other schedules when one fails", () =>
    Effect.gen(function* () {
      const { catchUp, started } = yield* scheduler(at("09:23:01"), { failing: true });
      yield* insertRun("app-4", {
        at: at("04:40:01") - 86_400_000,
        event: JSON.stringify({ _tag: "Schedule", cron: daily }),
      });
      // Both are due, and Gitea fails the first one's answer.
      yield* catchUp(at("11:40:00"));

      expect(started.length).toBe(1);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("has nothing to catch up before its first run", () =>
    Effect.gen(function* () {
      const { catchUp, started } = yield* scheduler(null);
      yield* catchUp(at("11:40:00"));

      expect(started).toEqual([]);
    }).pipe(Effect.provide(sqlite)),
  );
});
