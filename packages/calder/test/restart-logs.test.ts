// A step's log as `calder logs` and the UI read it (Ui `logs`) when the controller restarted while the step ran.
import { describe, expect, it } from "@effect/vitest";
import { UiRpcs, type Domain } from "@calder-ci/api";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { Agents } from "#/controller/Agents.ts";
import { Delivery } from "#/controller/Delivery.ts";
import * as Estimates from "#/controller/Estimates.ts";
import * as Fleet from "#/controller/Fleet.ts";
import { Gitea } from "#/controller/Gitea.ts";
import { Jobs } from "#/controller/Jobs.ts";
import { Leases } from "#/controller/Leases.ts";
import * as Live from "#/controller/Live.ts";
import { Merges } from "#/controller/Merges.ts";
import { Projects } from "#/controller/Projects.ts";
import * as Rows from "#/controller/Rows.ts";
import * as StepLog from "#/controller/StepLog.ts";
import * as Telemetry from "#/controller/Telemetry.ts";
import * as Ui from "#/controller/Ui.ts";
import { Runs } from "#/controller/Workflow.ts";
import { config } from "./config.ts";
import { insertRun, insertStep } from "./sqlite.ts";
import { layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

/** The hub: every line any controller logged, as it reads them back. */
const hub = () => {
  const stored: Array<Domain.LogLine> = [];

  const telemetry: Pick<Telemetry.Telemetry["Service"], "log" | "logs"> = {
    log: (r) =>
      Effect.sync(() => {
        stored.push({
          step: r.attributes["calder.step"]!,
          shard: null,
          stream: "stdout",
          level: r.level,
          timestamp: r.timestamp,
          text: r.text,
        });
      }),
    logs: ({ step }) => Effect.succeed(stored.filter((l) => l.step === step || !step)),
  };

  return telemetry as Telemetry.Telemetry["Service"];
};

/** A controller's Live, made when the controller starts. */
const start = Effect.service(Live.Live).pipe(Effect.provide(Live.layer));

/** Reads a step's log, or the run's, as `calder logs` does from a controller with `live` and `telemetry`. */
const read = (
  live: Live.Live["Service"],
  telemetry: Telemetry.Telemetry["Service"],
  step?: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const handlers = Ui.handlers.pipe(
      Layer.provide([
        config(),
        Layer.succeed(SqlClient.SqlClient)(sql),
        Layer.succeed(Live.Live)(live),
        Layer.succeed(Telemetry.Telemetry)(telemetry),
        ...[Jobs, Agents, Leases, Fleet.Fleet, Gitea, Runs, Merges, Projects, Delivery].map((s) =>
          Layer.succeed(s as never)({} as never),
        ),
        Layer.succeed(Estimates.Estimates)({} as never),
      ]),
    );

    const lines = yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(UiRpcs);

      return yield* client
        .logs({ runId: "app-1", ...(step === undefined ? {} : { step }) })
        .pipe(Stream.runCollect);
    }).pipe(Effect.scoped, Effect.provide(handlers));

    return lines.map((l) => l.text);
  });

const print = (
  live: Live.Live["Service"],
  telemetry: Telemetry.Telemetry["Service"],
  from: number,
  to: number,
) =>
  Effect.gen(function* () {
    const run = (yield* Rows.loadRun("app-1"))!;
    const log = StepLog.logTo(live, telemetry)(run, "deploy", "s", null);

    for (let i = from; i <= to; i++)
      yield* log({ _tag: "Log", stream: "stdout", text: `line ${i}`, timestamp: Date.now() });
  });

const all = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);

describe("a step a restart of the controller adopted", () => {
  it.live("reads whole while it runs and after it ends, from the step and from its run", () =>
    Effect.gen(function* () {
      const telemetry = hub();
      yield* insertRun("app-1", { at: Date.now(), status: "running" });
      yield* insertStep("app-1", "deploy", { status: "running", started: Date.now() });
      yield* print(yield* start, telemetry, 1, 20);
      yield* Effect.sleep("2 millis");

      // The controller restarts; its worker goes on, and the next controller follows it.
      const live = yield* start;
      yield* print(live, telemetry, 21, 40);
      expect(yield* read(live, telemetry, "deploy")).toEqual(all);

      live.finish("app-1", "deploy");
      expect(yield* read(live, telemetry, "deploy")).toEqual(all);
      expect(yield* read(live, telemetry)).toEqual(all);
    }).pipe(Effect.provide(sqlite)),
  );

  it.live("leaves a step that started since the restart to live, without asking storage", () =>
    Effect.gen(function* () {
      const live = yield* start;
      yield* Effect.sleep("2 millis");
      yield* insertRun("app-1", { at: Date.now(), status: "running" });
      yield* insertStep("app-1", "deploy", { status: "running", started: Date.now() });
      yield* print(live, hub(), 1, 40);

      const unreachable = {
        logs: () => Effect.die(new Error("a step that started since the restart asked storage")),
      } as unknown as Telemetry.Telemetry["Service"];

      expect(yield* read(live, unreachable, "deploy")).toEqual(all);
    }).pipe(Effect.provide(sqlite)),
  );
});
