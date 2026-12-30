import { UiRpcs } from "@calder-ci/api";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { target } from "#/Check.ts";
import { Agents } from "#/controller/Agents.ts";
import { Delivery } from "#/controller/Delivery.ts";
import * as Estimates from "#/controller/Estimates.ts";
import * as Fleet from "#/controller/Fleet.ts";
import { Hosting } from "#/controller/Forge.ts";
import { Jobs } from "#/controller/Jobs.ts";
import { Leases } from "#/controller/Leases.ts";
import { Live } from "#/controller/Live.ts";
import { Merges } from "#/controller/Merges.ts";
import { Mirror } from "#/controller/Mirror.ts";
import * as Operator from "#/controller/Operator.ts";
import { Projects } from "#/controller/Projects.ts";
import * as Telemetry from "#/controller/Telemetry.ts";
import * as Ui from "#/controller/Ui.ts";
import { Runs } from "#/controller/Workflow.ts";
import { config } from "./config.ts";
import { layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

it.live("the overview tells `calder check` which project an ordinary clone is of", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const known = "did:plc:known";

    const handlers = Ui.handlers.pipe(
      Layer.provide([
        config(),
        Layer.succeed(SqlClient.SqlClient)(sql),
        Layer.succeed(Live)({ seq: () => 1 } as never),
        Layer.succeed(Jobs)({ active: () => [] } as never),
        Layer.succeed(Agents)({ usage: () => [], reservations: Effect.succeed([]) } as never),
        Layer.succeed(Hosting)({
          address: (repo: string) => (repo === known ? "acme.example/app" : undefined),
        } as never),
        Layer.succeed(Projects)({
          all: () =>
            ["did:plc:unknown", known].map((repo) => ({ name: repo, repo, defaultBranch: "main" })),
        } as never),
        Layer.succeed(Fleet.Fleet)({ targets: () => Effect.succeed([]) } as never),
        Layer.succeed(Delivery)({ status: () => null } as never),
        ...[Leases, Runs, Merges, Mirror, Telemetry.Telemetry, Estimates.Estimates].map((s) =>
          Layer.succeed(s as never)({} as never),
        ),
      ]),
    );

    const { projects } = yield* Effect.gen(function* () {
      return yield* (yield* RpcTest.makeClient(UiRpcs)).overview();
    }).pipe(Effect.scoped, Effect.provide([handlers, Operator.signedIn]));

    const remote = "ssh://git@knot.example/acme.example/app";
    expect(target([remote], projects)).toEqual({ remote, repo: known });
  }).pipe(Effect.provide(sqlite)),
);
