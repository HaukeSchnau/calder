import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import type { Trial } from "#/controller/Hosts.ts";
import { notStarted } from "#/controller/Jobs.ts";
import { RunsCore } from "#/controller/Runs.ts";
import type { JobResult, PlannedStep } from "#/Protocol.ts";
import { drive, step, unused } from "./drive.ts";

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

const deploys = { tower: { agent: "tower", projects: ["app"] } };

const passed: JobResult = { _tag: "Passed", value: null, outputs: {}, key: null };

const lost: JobResult = { _tag: "Lost", message: "the agent lost the worker" };

describe("a host deploy in a run", () => {
  it.live("goes to the host's agent with the store path its build passed with", () =>
    Effect.gen(function* () {
      const { status, jobs, placements, steps } = yield* drive({
        steps: [build, deploy],
        value: (name) => (name === "tower" ? system : null),
        deploys,
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["tower", "deploy-tower"]);
      expect(placements.get("deploy-tower")).toEqual({
        remote: true,
        offload: false,
        systems: [],
        host: "tower",
        deploy: { host: "tower", system, probes: deploy.deploy!.probes },
      });
      expect(steps.get("deploy-tower")?.status).toBe("passed");
    }),
  );

  it.live("runs again when the agent lost it, as when the agent restarted in it", () =>
    Effect.gen(function* () {
      let tries = 0;

      const { status, jobs } = yield* drive({
        steps: [build, deploy],
        value: (name) => (name === "tower" ? system : null),
        deploys,
        result: (name) =>
          name === "deploy-tower" && tries++ === 0
            ? { _tag: "Lost", message: "the agent lost the worker" }
            : undefined,
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["tower", "deploy-tower", "deploy-tower"]);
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

  it.live("pins the host's system in the binary cache before the host's agent takes it", () =>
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
        work: (name) => Effect.sync(() => void order.push(name)),
      });

      expect(status).toBe("passed");
      expect(order).toEqual([`pin host-tower ${system}`, "deploy-tower"]);
    }),
  );

  it.live("dies with the reason, and goes to no agent, when the cache can't keep the system", () =>
    Effect.gen(function* () {
      const { jobs, steps } = yield* drive({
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
      });

      expect(jobs).toEqual(["tower"]);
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
        expect(jobs).toContain("deploy-tower");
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
      expect(jobs).toContain("deploy-test");
    }),
  );

  it.live("stops pinning when its run is cancelled, and goes to no agent", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();

      const { jobs, steps } = yield* drive({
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
      });

      expect(jobs).not.toContain("deploy-tower");
      expect(steps.get("deploy-tower")?.status).toBe("cancelled");
      expect(Deferred.isDoneUnsafe(interrupted)).toBe(true);
    }),
  );

  it.live("takes an adopted deploy's result, and places it again, without pinning again", () =>
    Effect.gen(function* () {
      // The earlier controller pinned before it placed the job; a pin now could only replace a newer run's.
      for (const first of [passed, lost, notStarted]) {
        let tries = 0;

        const { status, jobs } = yield* drive({
          steps: [build, deploy],
          value: (name) => (name === "tower" ? system : null),
          deploys,
          // The controller restarted while the agent deployed: srv-2's own switch restarts it.
          adoptedSteps: [{ step: "deploy-tower", keeps: true }],
          cache: { has: () => Effect.succeed(true), publish: unused, pin: unused },
          result: (name) => (name !== "deploy-tower" ? undefined : tries++ === 0 ? first : passed),
        });

        expect(status).toBe("passed");
        expect(jobs).toEqual(
          first === passed
            ? ["deploy-tower (adopted)"]
            : ["deploy-tower (adopted)", "deploy-tower"],
        );
      }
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
