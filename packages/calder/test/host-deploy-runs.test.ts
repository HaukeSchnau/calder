import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { Deploy } from "@calder-ci/core";
import { vi } from "vite-plus/test";
import type { Trial } from "#/controller/Hosts.ts";
import { notStarted } from "#/controller/Jobs.ts";
import * as Landing from "#/controller/Landing.ts";
import { RunsCore } from "#/controller/Runs.ts";
import { Runs } from "#/controller/Workflow.ts";
import type { JobResult, PlannedStep } from "#/Protocol.ts";
import * as Values from "#/Values.ts";
import { drive, sha, step, unused } from "./drive.ts";
import { insertRun } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const system = `/nix/store/${"d".repeat(32)}-nixos-system-tower-26.05`;

const build: PlannedStep = {
  ...step,
  name: "tower",
  kind: "build",
  needs: [],
  detail: "checks.x86_64-linux.tower",
  build: {
    attr: "checks.x86_64-linux.tower",
    drv: `/nix/store/${"e".repeat(32)}-nixos-system-tower-26.05.drv`,
    out: system,
    system: "x86_64-linux",
  },
};

const deploy: PlannedStep = {
  ...step,
  name: "deploy-tower",
  kind: "deploy",
  needs: ["tower"],
  neverReuse: true,
  detail: "tower from tower",
  deploy: {
    host: "tower",
    system: "tower",
    probes: { units: ["sshd.service"], urls: [], withinMs: 180_000 },
  },
};

const test = {
  ...step,
  name: "test",
  kind: "task",
  needs: [],
  detail: "test",
  task: {
    shell: null,
    keyBase: "test",
    inputs: [],
    interpolates: [],
    shards: null,
    each: null,
    deps: "deps",
    outputs: [],
    secrets: [],
    platform: null,
  },
} as unknown as PlannedStep;

const deploys = { tower: { agent: "tower", projects: ["app"] } };

const passed: JobResult = { _tag: "Passed", value: null, outputs: {}, key: null };

const generations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{
    host: string;
    generation: number;
    system: string;
    run_id: string;
    step: string;
  }>`select host, generation, system, run_id, step from host_generations order by generation`;
});

const failedApply: JobResult = {
  _tag: "Failed",
  error: Values.encode(
    Deploy.DeployFailed.make({
      host: "tower",
      previous: "/nix/store/old",
      current: "/nix/store/old",
      reason: "sshd.service isn't active",
      rolledBack: true,
    }),
  ),
  tag: "DeployFailed",
  message: "sshd.service isn't active; tower went back to /nix/store/old",
  key: null,
  outputs: {},
};

describe("a host deploy in a run", () => {
  it.live(
    "promotes the system its build passed with, and passes once the host's reconciler applied it",
    () =>
      Effect.gen(function* () {
        const { status, jobs, applied, steps, read, logs } = yield* drive({
          steps: [build, deploy],
          value: (name) => (name === "tower" ? system : null),
          deploys,
          read: generations,
        });

        expect(status).toBe("passed");
        expect(jobs).toEqual(["tower", "apply tower"]);
        const [promoted] = read as ReadonlyArray<{ readonly generation: number }>;

        expect(promoted).toMatchObject({
          host: "tower",
          system,
          run_id: "app-2",
          step: "deploy-tower",
        });
        expect(applied).toEqual([
          {
            _tag: "Apply",
            host: "tower",
            fence: promoted!.generation,
            system,
            probes: deploy.deploy!.probes,
            trial: null,
          },
        ]);
        expect(steps.get("deploy-tower")).toMatchObject({
          status: "passed",
          value: { type: "@calder-ci/core/Deployed", json: { value: { current: system } } },
        });
        expect(logs).toContain(
          `app-2 deploy-tower: tower's reconciler applies generation ${promoted!.generation}`,
        );
      }),
  );

  it.live("passes at once as a promotion, which the host's reconciler applies after", () =>
    Effect.gen(function* () {
      const promote: PlannedStep = { ...deploy, deploy: { ...deploy.deploy!, promote: true } };

      const { steps, applied, read } = yield* drive({
        steps: [build, promote],
        value: (name) => (name === "tower" ? system : null),
        deploys,
        applies: () => Effect.never,
        read: generations,
      });

      const [promoted] = read as ReadonlyArray<{ readonly generation: number }>;

      expect(steps.get("deploy-tower")).toMatchObject({
        status: "passed",
        value: {
          type: "@calder-ci/core/Promoted",
          json: { value: { host: "tower", generation: promoted!.generation, system } },
        },
      });
      expect(applied.map((a) => a.fence)).toEqual([promoted!.generation]);
    }),
  );

  it.live("fails with the host's DeployFailed when its apply failed and the host went back", () =>
    Effect.gen(function* () {
      const { status, steps } = yield* drive({
        steps: [build, deploy],
        value: (name) => (name === "tower" ? system : null),
        deploys,
        applies: () => Effect.succeed(failedApply),
      });

      expect(status).toBe("failed");
      expect(steps.get("deploy-tower")).toMatchObject({
        status: "failed",
        error: { tag: "DeployFailed", message: failedApply.message },
      });
    }),
  );

  it.live("comes only from the projects the controller's config lets deploy the host", () =>
    Effect.gen(function* () {
      const { jobs, steps } = yield* drive({
        steps: [build, deploy],
        value: (name) => (name === "tower" ? system : null),
        deploys: { tower: { agent: "tower", projects: ["infra"] } },
      });

      expect(jobs).toEqual(["tower"]);
      expect(steps.get("deploy-tower")).toMatchObject({
        status: "failed",
        error: {
          tag: "DeployRefused",
          message: "app may not deploy tower (agents.deploys in the controller's config)",
        },
      });
    }),
  );

  it.live("pins the host's system in the binary cache before it promotes it", () =>
    Effect.gen(function* () {
      const order: Array<string> = [];

      const { status } = yield* drive({
        steps: [build, deploy],
        value: (name) => (name === "tower" ? system : null),
        deploys,
        cache: {
          has: () => Effect.succeed(true),
          publish: unused,
          pin: (name, path) => Effect.sync(() => order.push(`pin ${name} ${path}`) > 0),
        },
        applies: (spec) =>
          Effect.sync(() => order.push(`apply ${spec.system}`)).pipe(Effect.as(passed)),
      });

      expect(status).toBe("passed");
      expect(order).toEqual([`pin host-tower ${system}`, `apply ${system}`]);
    }),
  );

  it.live("dies with the reason, and promotes nothing, when the cache can't keep the system", () =>
    Effect.gen(function* () {
      const { jobs, steps, read } = yield* drive({
        steps: [build, deploy],
        value: (name) => (name === "tower" ? system : null),
        deploys,
        cache: {
          has: () => Effect.succeed(false),
          publish: unused,
          pin: (_, path) =>
            Effect.fail({
              reason: `the binary cache doesn't serve ${path}, and this host's store doesn't have it`,
              served: false,
            }),
        },
        read: generations,
      });

      expect(jobs).toEqual(["tower"]);
      expect(read).toEqual([]);
      expect(steps.get("deploy-tower")).toMatchObject({
        status: "died",
        error: {
          tag: "Died",
          message: `keeping ${system} in the binary cache as host-tower failed: the binary cache doesn't serve ${system}, and this host's store doesn't have it`,
        },
      });
    }),
  );

  it.live(
    "deploys when only the pin fails for a system the cache serves, which the agent fetches",
    () =>
      Effect.gen(function* () {
        const { status, jobs } = yield* drive({
          steps: [build, deploy],
          value: (name) => (name === "tower" ? system : null),
          deploys,
          cache: {
            has: () => Effect.succeed(true),
            publish: unused,
            pin: () => Effect.fail({ reason: "nix-cache-publish: ssh refused", served: true }),
          },
        });

        expect(status).toBe("passed");
        expect(jobs).toContain("apply tower");
      }),
  );

  it.live("deploys the controller's own host whatever its publisher does", () =>
    Effect.gen(function* () {
      // Its system is in this store. A fleet change that broke srv-2's publisher must not keep out its fix.
      const own: PlannedStep = {
        ...deploy,
        name: "deploy-test",
        deploy: { ...deploy.deploy!, host: "test" },
      };

      const { status, jobs } = yield* drive({
        steps: [build, own],
        value: (name) => (name === "tower" ? system : null),
        deploys: { test: { agent: "test", projects: ["app"] } },
        cache: {
          has: () => Effect.succeed(false),
          publish: unused,
          pin: () => Effect.fail({ reason: "nix-cache-signing failed", served: false }),
        },
      });

      expect(status).toBe("passed");
      expect(jobs).toContain("apply test");
    }),
  );

  it.live("stops pinning when its run is cancelled, and promotes nothing", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();

      const { jobs, steps, read } = yield* drive({
        steps: [build, deploy],
        value: (name) => (name === "tower" ? system : null),
        deploys,
        // A publish that never ends, as of a closure copy to a stalled cache.
        cache: {
          has: () => Effect.succeed(false),
          publish: unused,
          pin: () =>
            Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            ),
        },
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(asked);
          yield* (yield* RunsCore).cancel("app-2", "cancelled by hauke");
        }),
        read: generations,
      });

      expect(jobs).not.toContain("apply tower");
      expect(read).toEqual([]);
      expect(steps.get("deploy-tower")?.status).toBe("cancelled");
      expect(Deferred.isDoneUnsafe(interrupted)).toBe(true);
    }),
  );

  it.live("is skipped once a newer run promoted the same step of the host", () =>
    Effect.gen(function* () {
      const { applied, steps, read } = yield* drive({
        steps: [build, deploy],
        value: (name) => (name === "tower" ? system : null),
        deploys,
        cache: { has: () => Effect.succeed(true), publish: unused, pin: unused },
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`insert into host_generations (host, generation, system, probes, project, run_id, run,
            step, revision, created_at) values ('tower', 5, '/nix/store/newer', ${JSON.stringify(deploy.deploy!.probes)},
            'app', 'app-3', 3, 'deploy-tower', 'r', 1)`;
        }),
        read: Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`select gave_way from runs where id = 'app-2'`,
        ),
      });

      expect(applied.every((a) => a.system === "/nix/store/newer")).toBe(true);
      expect(read).toEqual([{ gave_way: 1 }]);
      expect(steps.get("deploy-tower")).toMatchObject({
        status: "skipped",
        error: {
          message: "#3 promoted deploy-tower of tower since, so this older run doesn't deploy",
        },
      });
    }),
  );

  it.live.each([
    ["still builds", "running", "passed", { began: "deploy-tower", gave_way: null }],
    ["has only the same deploy left", "passed", "skipped", { began: null, gave_way: 1 }],
  ] as const)("of an older run whose newer one %s (%s) ends %s", ([, built, ends, facts]) =>
    Effect.gen(function* () {
      const newer = "6".repeat(40);
      let sql: SqlClient.SqlClient | undefined;

      // Comes once the older run is under way, so that the controller doesn't drive it too.
      const comes = Effect.gen(function* () {
        const db = sql!;

        if ((yield* db`select 1 from runs where id = 'app-3'`).length > 0) return;
        yield* insertRun("app-3", { at: 3, status: "running", branch: "main", sha: newer });
        yield* db`update runs set head = 1 where id = 'app-3'`;

        for (const [position, spec] of [build, deploy].entries())
          yield* db`insert into steps (run_id, name, kind, status, spec, position, span_id)
            values ('app-3', ${spec.name}, ${spec.kind}, ${spec === build ? built : "pending"},
              ${JSON.stringify(spec)}, ${position}, 's')`;
      });

      const { steps, read } = yield* drive({
        steps: [build, deploy],
        value: (name) => (name === "tower" ? system : null),
        deploys,
        cache: {
          has: () =>
            Effect.suspend(() => Effect.provideService(comes, SqlClient.SqlClient, sql!)).pipe(
              Effect.orDie,
              Effect.as(true),
            ),
          publish: unused,
          pin: () => Effect.succeed(true),
        },
        defaultBranch: { head: newer, ancestors: [sha] },
        seed: Effect.map(SqlClient.SqlClient, (client) => {
          sql = client;
        }),
        read: Effect.flatMap(
          SqlClient.SqlClient,
          (client) =>
            client`select began, gave_way from runs where id in ('app-2', 'app-3') order by id`,
        ),
      });

      expect(read).toEqual([facts, { began: null, gave_way: null }]);
      expect(steps.get("deploy-tower")?.status).toBe(ends);
    }),
  );

  it.live("of the head's failed run goes ahead when that runs again days after an update", () =>
    Effect.gen(function* () {
      let tests = 0;
      let known: unknown;

      const status = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ status: string }>`select status from runs where id = 'app-2'`,
      ).pipe(Effect.map((rows) => rows[0]!.status));

      const until = (ended: string) =>
        Effect.repeat(status, {
          until: (now) => now === ended,
          schedule: Schedule.spaced("10 millis"),
        });

      const { steps } = yield* drive({
        steps: [test, build, { ...deploy, after: ["test"] }],
        value: (name) => (name === "tower" ? system : null),
        result: (name) =>
          name === "test" && tests++ === 0
            ? ({ _tag: "Failed", error: null, outputs: {}, key: null } as unknown as JobResult)
            : undefined,
        deploys,
        defaultBranch: { head: sha, ancestors: ["app-1"] },
        meanwhile: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* until("failed");
          // As a controller from before left them: app-1 deployed, and app-2 is the head's.
          const then = Date.now() - 9 * 86_400_000;
          yield* sql`update runs set branch = 'main', head = null, created_at = ${then} + number`;
          yield* sql`insert into host_generations (host, generation, system, probes, project, run_id, run, step,
            revision, created_at) values ('tower', 1, '/nix/store/old', '{}', 'app', 'app-1', 1, 'deploy-tower', 'r', ${then})`;
          yield* Landing.catchUp;
          yield* (yield* Runs).rerun("app-2");
          known = yield* sql`select number, head, began from runs order by number`;
          yield* until("passed");
        }).pipe(Effect.orDie),
      });

      expect(known).toEqual([
        { number: 1, head: 1, began: "deploy-tower" },
        { number: 2, head: 1, began: null },
      ]);
      expect(steps.get("deploy-tower")?.status).toBe("passed");
    }),
  );

  it.live("gives way once a newer generation went to the host instead of its own", () =>
    Effect.gen(function* () {
      const { steps, read } = yield* drive({
        steps: [build, deploy],
        value: (name) => (name === "tower" ? system : null),
        deploys,
        cache: { has: () => Effect.succeed(true), publish: unused, pin: unused },
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          for (const run of [2, 3])
            yield* sql`insert into host_generations (host, generation, system, probes, project, run_id, run,
              step, revision, created_at) values ('tower', ${run}, ${system}, ${JSON.stringify(deploy.deploy!.probes)},
              'app', ${`app-${run}`}, ${run}, 'deploy-tower', 'r', 1)`;
        }),
        read: Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`select gave_way from runs where id = 'app-2'`,
        ),
      });

      expect(steps.get("deploy-tower")).toMatchObject({
        status: "skipped",
        error: { message: "#3 promoted a newer generation of tower" },
      });
      expect(read).toEqual([{ gave_way: 1 }]);
    }),
  );

  it.live("waits for the generation it promoted before a restart, without pinning again", () =>
    Effect.gen(function* () {
      const { status, applied } = yield* drive({
        steps: [build, deploy],
        value: (name) => (name === "tower" ? system : null),
        deploys,
        cache: { has: () => Effect.succeed(true), publish: unused, pin: unused },
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`insert into host_generations (host, generation, system, probes, project, run_id, run,
            step, revision, created_at) values ('tower', 7, ${system}, ${JSON.stringify(deploy.deploy!.probes)},
            'app', 'app-2', 2, 'deploy-tower', 'r', 1)`;
        }),
      });

      expect(status).toBe("passed");
      expect(applied.map((a) => a.fence)).toEqual([7]);
    }),
  );

  it.live(
    "takes the result of a deploy a controller from before promotions placed, and promotes one that never started or was lost",
    () =>
      Effect.gen(function* () {
        // The controller restarted while the agent deployed: srv-2's own switch restarts it.
        for (const first of [
          passed,
          notStarted,
          { _tag: "Lost", message: "the agent lost the worker" } as const,
        ]) {
          const { status, jobs } = yield* drive({
            steps: [build, deploy],
            value: (name) => (name === "tower" ? system : null),
            deploys,
            adoptedSteps: [{ step: "deploy-tower", keeps: true, deploys: "tower" }],
            cache: {
              has: () => Effect.succeed(true),
              publish: unused,
              pin: () => Effect.succeed(true),
            },
            result: (name) => (name === "deploy-tower" ? first : undefined),
          });

          expect(status).toBe("passed");
          expect(jobs).toEqual(
            first === passed
              ? ["deploy-tower (adopted)"]
              : // One that never started or was lost runs again, as a promotion.
                ["deploy-tower (adopted)", "apply tower"],
          );
        }
      }),
  );

  it.live(
    "starts with two deploys of one host from before promotions, and takes each one's result",
    () =>
      Effect.gen(function* () {
        // One held the host's lease and switched, the other waited for it, as two close fleet runs leave them.
        const second: PlannedStep = { ...deploy, name: "deploy-tower-2" };

        const { status, steps } = yield* drive({
          steps: [build, deploy, second],
          value: (name) => (name === "tower" ? system : null),
          deploys,
          adoptedSteps: [
            { step: "deploy-tower", keeps: true, deploys: "tower" },
            { step: "deploy-tower-2", keeps: true, deploys: "tower" },
          ],
          cache: { has: () => Effect.succeed(true), publish: unused, pin: unused },
          result: (name) => (name.startsWith("deploy-tower") ? passed : undefined),
        });

        expect(status).toBe("passed");
        expect(steps.get("deploy-tower")?.status).toBe("passed");
        expect(steps.get("deploy-tower-2")?.status).toBe("passed");
      }),
  );

  it.live("comes only from the project's default branch", () =>
    Effect.gen(function* () {
      const { jobs, steps } = yield* drive({
        steps: [build, deploy],
        value: (name) => (name === "tower" ? system : null),
        deploys,
        event: { _tag: "Push", branch: "experiment" },
      });

      expect(jobs).toEqual(["tower"]);
      expect(steps.get("deploy-tower")).toMatchObject({
        status: "failed",
        error: { tag: "DeployRefused", message: "only app's default branch deploys tower" },
      });
    }),
  );
});

const drill: PlannedStep = {
  ...deploy,
  name: "drill-tower",
  deploy: { ...deploy.deploy!, trial: true },
};

const rolledBack: JobResult = {
  _tag: "Failed",
  error: null,
  tag: "DeployFailed",
  message: "sshd.service isn't active; tower went back to /nix/store/old",
  key: null,
  outputs: {},
};

describe("a trial in a run", () => {
  it.live(
    "asks the host's reconciler with the store path its build passed with, and takes its outcome",
    () =>
      Effect.gen(function* () {
        const asked: Array<Trial> = [];

        const { jobs, steps } = yield* drive({
          steps: [build, drill],
          value: (name) => (name === "tower" ? system : null),
          deploys,
          // In the binary cache already, as an agent's build is. A drill's system never becomes the host's pin.
          cache: { has: () => Effect.succeed(true), publish: unused, pin: unused },
          trials: (trial) =>
            Effect.sync(() => asked.push(trial)).pipe(
              Effect.andThen(trial.onStart),
              Effect.as(rolledBack),
            ),
        });

        // The reconciler starts the trial's job, not the run.
        expect(jobs).not.toContain("drill-tower");
        expect(asked).toMatchObject([
          {
            host: "tower",
            system,
            probes: deploy.deploy!.probes,
            run: "app-2",
            step: "drill-tower",
          },
        ]);
        expect(steps.get("drill-tower")).toMatchObject({
          status: "failed",
          error: { tag: "DeployFailed", message: rolledBack.message },
        });
      }),
  );

  it.live("ends cancelled when the reconciler withdrew it", () =>
    Effect.gen(function* () {
      const { steps } = yield* drive({
        steps: [build, drill],
        value: (name) => (name === "tower" ? system : null),
        deploys,
        cache: { has: () => Effect.succeed(true), publish: unused, pin: unused },
        trials: () => Effect.succeed(null),
      });

      expect(steps.get("drill-tower")?.status).toBe("cancelled");
    }),
  );

  it.live("comes only from the project's default branch", () =>
    Effect.gen(function* () {
      const { steps } = yield* drive({
        steps: [build, drill],
        value: (name) => (name === "tower" ? system : null),
        deploys,
        event: { _tag: "Push", branch: "experiment" },
        trials: unused,
      });

      expect(steps.get("drill-tower")).toMatchObject({
        status: "failed",
        error: { tag: "DeployRefused", message: "only app's default branch deploys tower" },
      });
    }),
  );

  it.live("comes only from a run Calder trusts, though its event names the default branch", () =>
    Effect.gen(function* () {
      // As a fork's rerun or a push to a branch `untrustedBranches` lists is: a push, run as a fork's.
      for (const step of [drill, deploy]) {
        const { jobs, steps } = yield* drive({
          steps: [build, step],
          value: (name) => (name === "tower" ? system : null),
          deploys,
          untrusted: true,
          cache: { has: () => Effect.succeed(true), publish: unused, pin: unused },
          trials: unused,
        });

        expect(jobs).not.toContain(step.name);
        expect(steps.get(step.name)).toMatchObject({
          status: "failed",
          error: {
            tag: "DeployRefused",
            message: "a run Calder doesn't trust deploys no host, tower included",
          },
        });
      }
    }),
  );

  it.live("refuses a system that is no store path before anything publishes it", () =>
    Effect.gen(function* () {
      const { steps } = yield* drive({
        steps: [build, drill],
        value: (name) => (name === "tower" ? "/etc/shadow" : null),
        deploys,
        trials: unused,
      });

      expect(steps.get("drill-tower")).toMatchObject({
        status: "failed",
        error: { tag: "DeployRefused", message: "tower has no store path for tower" },
      });
    }),
  );
});
