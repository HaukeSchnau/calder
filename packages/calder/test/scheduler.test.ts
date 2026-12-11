import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as Agents from "#/controller/Agents.ts";
import { Gitea } from "#/controller/Gitea.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import * as Scheduler from "#/controller/Scheduler.ts";
import { type RunInput, Runs } from "#/controller/Workflow.ts";
import { unused } from "./drive.ts";
import { insertRun, insertStep, layer as sqlite } from "./sqlite.ts";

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
 * The scheduler of `app`, whose newest hourly run started at `newest`, and the runs it starts, which
 * stay queued. With `failing`, Gitea fails its first answer; with `refusing`, the first start fails.
 * The agents of the hosts in `away` are away.
 */
const scheduler = (
  newest: number | null,
  options: {
    readonly failing?: boolean;
    readonly refusing?: boolean;
    readonly away?: ReadonlyArray<string>;
  } = {},
) =>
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
    let refused = options.refusing !== true;
    const started: Array<RunInput> = [];

    const { tick, catchUp } = yield* Scheduler.make.pipe(
      Effect.provide([
        Layer.succeed(SqlClient.SqlClient)(sql),
        Layer.succeed(Agents.Agents)({
          ...Agents.make(null),
          awaySince: (host) =>
            Effect.succeed(options.away?.includes(host) === true ? { since: 0, left: true } : null),
        }),
        Layer.succeed(Projects)({
          get: () => project,
          all: () => [project],
          byRepo: () => Effect.succeed(project),
          moved: unused,
        }),
        Layer.succeed(Runs)({
          create: (input) =>
            refused
              ? Effect.gen(function* () {
                  started.push(input);
                  yield* insertRun(`app-${100 + started.length}`, {
                    at: at("12:00:00"),
                    status: "queued",
                    sha: input.sha,
                    event: JSON.stringify(input.event),
                  }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

                  return {} as never;
                })
              : Effect.sync(() => (refused = true)).pipe(
                  Effect.andThen(Effect.die(new Error("the mirror is away"))),
                ),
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
          fullName: unused,
          pull: unused,
          mergedPull: unused,
          updatePull: unused,
          mergePull: unused,
        }),
      ]),
    );

    return { tick, catchUp, started };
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

describe("a schedule that comes due while its head's commit still runs", () => {
  it.effect("waits until that run ended, then runs once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { tick, started } = yield* scheduler(at("10:23:01"));
      // main's push run of the head's commit, still evaluating as fleet's was on 27 Nov.
      yield* insertRun("app-3", { at: at("11:20:00"), status: "running", sha: "main-sha" });

      yield* tick(new Date(at("11:23:00")));
      yield* tick(new Date(at("11:24:00")));
      expect(started).toEqual([]);

      yield* sql`update runs set status = 'passed' where id = 'app-3'`;
      yield* tick(new Date(at("11:25:00")));
      yield* tick(new Date(at("11:26:00")));

      expect(started).toEqual([
        { project: "app", event: { _tag: "Schedule", cron: hourly }, sha: "main-sha" },
      ]);
    }).pipe(Effect.provide(sqlite)),
  );
});

describe("a schedule that comes due while its head's commit only waits for a host that is away", () => {
  it.effect("runs beside that run", () =>
    Effect.gen(function* () {
      const { tick, started } = yield* scheduler(at("10:23:01"), { away: ["mbp"] });
      // fleet-1757 on 8 Dec: every step ended but the deploy of mbp, which slept for hours.
      yield* insertRun("app-3", { at: at("11:20:00"), status: "running", sha: "main-sha" });
      yield* insertStep("app-3", "mbp-system");
      yield* insertStep("app-3", "deploy-mbp", { status: "queued", deploys: "mbp" });
      // A check after the deploy, and the setup it starts from, which waits for the check to ask for it.
      yield* insertStep("app-3", "smoke", { status: "pending" });
      yield* insertStep("app-3", "install", { status: "pending" });

      yield* tick(new Date(at("11:23:00")));

      expect(started).toEqual([
        { project: "app", event: { _tag: "Schedule", cron: hourly }, sha: "main-sha" },
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("waits while that run works on something else, then runs once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { tick, started } = yield* scheduler(at("10:23:01"), { away: ["mbp"] });
      yield* insertRun("app-3", { at: at("11:20:00"), status: "running", sha: "main-sha" });
      yield* insertStep("app-3", "deploy-mbp", { status: "queued", deploys: "mbp" });
      // tower's agent is there and deploys it.
      yield* insertStep("app-3", "deploy-tower", { status: "running", deploys: "tower" });

      yield* tick(new Date(at("11:23:00")));
      expect(started).toEqual([]);

      yield* sql`update steps set status = 'passed' where run_id = 'app-3' and name = 'deploy-tower'`;
      yield* tick(new Date(at("11:24:00")));
      yield* tick(new Date(at("11:25:00")));

      expect(started).toEqual([
        { project: "app", event: { _tag: "Schedule", cron: hourly }, sha: "main-sha" },
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("skips the tick while its own run waits for that host, adding no deploy of it", () =>
    Effect.gen(function* () {
      const { tick, started } = yield* scheduler(at("10:23:01"), { away: ["mbp"] });
      yield* insertRun("app-3", {
        at: at("11:23:01"),
        status: "running",
        sha: "main-sha",
        event: JSON.stringify({ _tag: "Schedule", cron: hourly }),
      });
      yield* insertStep("app-3", "deploy-mbp", { status: "queued", deploys: "mbp" });

      yield* tick(new Date(at("12:23:00")));

      expect(started).toEqual([]);
    }).pipe(Effect.provide(sqlite)),
  );
});

describe("a schedule whose own run still runs its head's commit", () => {
  it.effect("skips the tick", () =>
    Effect.gen(function* () {
      const { tick, catchUp, started } = yield* scheduler(at("09:23:01"));
      yield* catchUp(at("11:40:00"));
      yield* tick(new Date(at("12:23:00")));

      expect(started.length).toBe(1);
    }).pipe(Effect.provide(sqlite)),
  );
});

describe("a schedule that waits for its head's commit", () => {
  it.effect("keeps waiting when its start fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { tick, started } = yield* scheduler(at("10:23:01"), { refusing: true });
      yield* insertRun("app-3", { at: at("11:20:00"), status: "running", sha: "main-sha" });
      yield* tick(new Date(at("11:23:00")));
      yield* sql`update runs set status = 'passed' where id = 'app-3'`;
      yield* tick(new Date(at("11:24:00")));
      yield* tick(new Date(at("11:25:00")));

      expect(started).toEqual([
        { project: "app", event: { _tag: "Schedule", cron: hourly }, sha: "main-sha" },
      ]);
    }).pipe(Effect.provide(sqlite)),
  );
});
