import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Exec from "#/Exec.ts";
import * as Fleet from "#/controller/Fleet.ts";
import * as Telemetry from "#/controller/Telemetry.ts";
import type { Project } from "#/controller/Projects.ts";
import { config } from "./config.ts";

describe("Fleet", () => {
  it.effect("counts a host that never answered as unknown, and asks it again", () =>
    Effect.gen(function* () {
      const answers: Array<Effect.Effect<Fleet.Health, string>> = [
        Effect.fail("connection refused"),
        Effect.succeed({ apps: ["calder"] }),
      ];

      const healthOf = Fleet.remembered(() => answers.shift()!).cached;
      expect(yield* healthOf("http://host-b:18100")).toBeNull();
      expect(yield* healthOf("http://host-b:18100")).toEqual({ apps: ["calder"] });
    }),
  );

  it.effect(
    "deploys to each host with the system its /health reports, the controller's when it reports none",
    () =>
      Effect.gen(function* () {
        const health: Record<string, unknown> = {
          m1: { ok: true, apps: ["calder"], system: "aarch64-darwin" },
          tower: { ok: true, apps: ["calder"] },
          "srv-1": { ok: true, apps: ["other"], system: "aarch64-linux" },
        };

        const client = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify(health[new URL(request.url).hostname])),
            ),
          ),
        );

        const fleet = yield* Effect.provide(
          Effect.service(Fleet.Fleet),
          Fleet.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                config({
                  fleet: [
                    "http://m1:18100",
                    { url: "http://tower:18100", wake: ["true"], optional: false },
                    "http://srv-1:18100",
                  ],
                }),
                Layer.succeed(Telemetry.Telemetry)({} as Telemetry.Telemetry["Service"]),
                Layer.succeed(HttpClient.HttpClient)(client),
                Layer.succeed(Exec.SpawnerTag)(
                  ChildProcessSpawner.make(() => Effect.die("unused")),
                ),
              ),
            ),
          ),
        );

        const project: Project = {
          name: "calder",
          repo: "schnau/calder",
          defaultBranch: "main",
          targets: null,
          secrets: {},
        };

        expect(yield* fleet.deployTargets(project, "calder")).toEqual({
          targets: [
            { url: "http://m1:18100", system: "aarch64-darwin" },
            { url: "http://tower:18100", system: "x86_64-linux" },
          ],
          unreachable: [],
        });
      }),
  );

  it.effect("leaves an optional endpoint that doesn't answer out of the promotion", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        ["srv-1", "dev"].includes(new URL(request.url).hostname)
          ? Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ ok: true, apps: ["calder"] })),
              ),
            )
          : (Effect.fail(new Error("connection refused")) as never),
      );

      const fleet = yield* Effect.provide(
        Effect.service(Fleet.Fleet),
        Fleet.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              config({
                fleet: [
                  "http://srv-1:18100",
                  { url: "http://m1:18100", optional: true },
                  "http://srv-2:18100",
                  { url: "http://dev:18100", optional: true },
                ],
              }),
              Layer.succeed(Telemetry.Telemetry)({} as Telemetry.Telemetry["Service"]),
              Layer.succeed(HttpClient.HttpClient)(client),
              Layer.succeed(Exec.SpawnerTag)(ChildProcessSpawner.make(() => Effect.die("unused"))),
            ),
          ),
        ),
      );

      const project: Project = {
        name: "calder",
        repo: "schnau/calder",
        defaultBranch: "main",
        targets: null,
        secrets: {},
      };

      const resolving = yield* Effect.forkChild(fleet.deployTargets(project, "calder"));
      yield* TestClock.adjust("2 minutes");
      expect(yield* Fiber.join(resolving)).toEqual({
        targets: [
          { url: "http://srv-1:18100", system: "x86_64-linux" },
          { url: "http://dev:18100", system: "x86_64-linux" },
        ],
        unreachable: ["http://srv-2:18100"],
      });
    }),
  );

  const asleep = (answersAfter: number) => {
    let asked = 0;

    return () => Effect.sync(() => (++asked > answersAfter ? { apps: ["calder"] } : null));
  };

  it.effect(
    "wakes a sleeping host at most once per two minutes and waits five minutes for it",
    () =>
      Effect.gen(function* () {
        const woken: Array<string> = [];

        const wake = (command: ReadonlyArray<string>) =>
          Effect.sync(() => woken.push(command.join(" ")));

        // Asked every 5 seconds, the host first answers after three minutes, past the minute others get.
        const ask = Fleet.patiently(asleep(36), wake);

        const tower = {
          url: "http://tower:18100",
          wake: ["systemctl", "start", "calder-wake@tower.service"],
          optional: false,
        };

        const probing = yield* Effect.forkChild(ask(tower));
        yield* TestClock.adjust("3 minutes");
        expect(yield* Fiber.join(probing)).toEqual({ apps: ["calder"] });
        expect(woken).toEqual([
          "systemctl start calder-wake@tower.service",
          "systemctl start calder-wake@tower.service",
        ]);
      }),
  );

  it.effect(
    "wakes a host that answered before and fell asleep, rather than trusting its last answer",
    () =>
      Effect.gen(function* () {
        let awake = true;

        const healthOf = Fleet.remembered(() =>
          awake ? Effect.succeed({ apps: ["calder"] }) : Effect.fail("connection refused"),
        );

        expect(yield* healthOf.cached("http://tower:18100")).toEqual({ apps: ["calder"] });
        awake = false;
        const woken: Array<string> = [];

        const ask = Fleet.patiently(healthOf.fresh, (command) =>
          Effect.sync(() => woken.push(command.join(" "))),
        );

        const probing = yield* Effect.forkChild(
          ask({ url: "http://tower:18100", wake: ["wake-tower"], optional: false }),
        );

        yield* TestClock.adjust("10 seconds");
        expect(woken).toEqual(["wake-tower"]);
        expect(probing.pollUnsafe()).toBeUndefined();
        awake = true;
        yield* TestClock.adjust("5 seconds");
        expect(yield* Fiber.join(probing)).toEqual({ apps: ["calder"] });
      }),
  );

  it.effect(
    "gives up on a host without a wake command after a minute, and on one with it after five",
    () =>
      Effect.gen(function* () {
        const woken: Array<string> = [];

        const ask = Fleet.patiently(asleep(Infinity), (command) =>
          Effect.sync(() => woken.push(command.join(" "))),
        );

        const plain = yield* Effect.forkChild(
          ask({ url: "http://host-b:18100", wake: undefined, optional: false }),
        );

        const sleeper = yield* Effect.forkChild(
          ask({ url: "http://tower:18100", wake: ["wake-tower"], optional: false }),
        );

        yield* TestClock.adjust("70 seconds");
        expect(yield* Fiber.join(plain)).toBeNull();
        expect(sleeper.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("4 minutes");
        expect(yield* Fiber.join(sleeper)).toBeNull();
        expect(woken).toEqual(["wake-tower", "wake-tower", "wake-tower"]);
      }),
  );

  it.effect(
    "reads an older host's status as not updating, and a deferred task by its name alone",
    () =>
      Effect.gen(function* () {
        const base = {
          revision: "a",
          storePath: "/nix/store/a",
          previous: null,
          pending: null,
          since: 1,
          healthy: true,
        };

        const statuses: Record<string, unknown> = {
          old: base,
          new: {
            ...base,
            pending: "b",
            deferred: { task: "wait-for-idle", output: "editing main.ts", checkedAt: 2 },
            updating: false,
            lastFailure: null,
            future: "ignored",
          },
        };

        const client = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify(statuses[new URL(request.url).hostname])),
            ),
          ),
        );

        const fleet = yield* Effect.provide(
          Effect.service(Fleet.Fleet),
          Fleet.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                config({ fleet: [] }),
                Layer.succeed(Telemetry.Telemetry)({} as Telemetry.Telemetry["Service"]),
                Layer.succeed(HttpClient.HttpClient)(client),
                Layer.succeed(Exec.SpawnerTag)(
                  ChildProcessSpawner.make(() => Effect.die("unused")),
                ),
              ),
            ),
          ),
        );

        expect(yield* fleet.status("http://old:18100", "calder")).toEqual({
          ...base,
          deferred: null,
          updating: false,
          lastFailure: null,
        });
        expect(yield* fleet.status("http://new:18100", "calder")).toEqual({
          ...base,
          pending: "b",
          deferred: { task: "wait-for-idle" },
          updating: false,
          lastFailure: null,
        });
      }),
  );
});
