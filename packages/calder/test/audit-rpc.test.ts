import { describe, expect, it } from "@effect/vitest";
import { UiRpcs, type Domain } from "@calder-ci/api";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { Agents } from "#/controller/Agents.ts";
import { Delivery } from "#/controller/Delivery.ts";
import * as Estimates from "#/controller/Estimates.ts";
import * as Fleet from "#/controller/Fleet.ts";
import { Jobs } from "#/controller/Jobs.ts";
import { Leases } from "#/controller/Leases.ts";
import { Live } from "#/controller/Live.ts";
import { Merges } from "#/controller/Merges.ts";
import { Mirror } from "#/controller/Mirror.ts";
import * as Operator from "#/controller/Operator.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import * as Telemetry from "#/controller/Telemetry.ts";
import * as Ui from "#/controller/Ui.ts";
import { Runs } from "#/controller/Workflow.ts";
import { config } from "./config.ts";
import * as forge from "./forge.ts";
import { unused } from "./drive.ts";
import { layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const project: Project = {
  name: "app",
  repo: "o/app",
  defaultBranch: "main",
  targets: null,
  secrets: {},
};

const wrong: Domain.AuditMismatch = {
  attr: "checks.x86_64-linux.srv-1",
  revision: "",
  at: 0,
  recorded: "/nix/store/a.drv",
  evaluated: "/nix/store/b.drv",
  missed: [],
};

describe("calder audit", () => {
  it.live("gets the audit it started after its connection dropped, also once that ended", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const release = yield* Deferred.make<void>();
      let audits = 0;

      // The first audit drops the record it finds wrong, so a second one would find nothing.
      const audit = () =>
        Effect.sync(() => audits++).pipe(
          Effect.andThen((n) =>
            n === 0 ? Deferred.await(release).pipe(Effect.as([wrong])) : Effect.succeed([]),
          ),
        );

      const handlers = Ui.handlers.pipe(
        Layer.provide([
          config(),
          Layer.succeed(SqlClient.SqlClient)(sql),
          Layer.succeed(Live)({} as never),
          Layer.succeed(Jobs)({} as never),
          Layer.succeed(Agents)({} as never),
          Layer.succeed(Leases)({} as never),
          Layer.succeed(Fleet.Fleet)({} as never),
          forge.gitea({} as never),
          Layer.succeed(Runs)({
            create: unused,
            ensure: unused,
            cancel: unused,
            rerun: unused,
            audit,
            local: (_claim, effect) => effect,
          }),
          Layer.succeed(Merges)({} as never),
          Layer.succeed(Mirror)({} as never),
          Layer.succeed(Projects)({
            get: () => project,
            all: () => [project],
            byRepo: unused,
            moved: unused,
          }),
          Layer.succeed(Delivery)({} as never),
          Layer.succeed(Telemetry.Telemetry)({} as never),
          Layer.succeed(Estimates.Estimates)({} as never),
        ]),
      );

      const results = yield* Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiRpcs);
        const first = yield* Effect.forkChild(client.audit({ project: "app", request: "r1" }));
        yield* Effect.sleep("10 millis");
        // A second `calder audit` joins the running one.
        const joined = yield* Effect.forkChild(client.audit({ project: "app", request: "r2" }));
        yield* Effect.sleep("10 millis");
        // Both connections drop, and the audit ends before either CLI asks again.
        yield* Fiber.interrupt(first);
        yield* Fiber.interrupt(joined);
        yield* Deferred.succeed(release, undefined);
        yield* Effect.sleep("10 millis");
        const again = yield* client.audit({ project: "app", request: "r1" });
        const rejoined = yield* client.audit({ project: "app", request: "r2" });
        const another = yield* client.audit({ project: "app", request: "r3" });

        return { again, rejoined, another };
      }).pipe(Effect.scoped, Effect.provide([handlers, Operator.signedIn]));

      expect(results.again).toEqual([wrong]);
      expect(results.rejoined).toEqual([wrong]);
      expect(results.another).toEqual([]);
      expect(audits).toBe(2);
    }).pipe(Effect.provide(sqlite)),
  );
});
