// A step's log as `calder logs` and the UI read it (Ui `logs`) when the controller restarted while the step ran.
import { describe, expect, it } from "@effect/vitest";
import { LogsUnread, UiRpcs, type Domain } from "@calder-ci/api";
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
import { Hosting } from "#/controller/Forge.ts";
import { Jobs } from "#/controller/Jobs.ts";
import { Leases } from "#/controller/Leases.ts";
import * as Live from "#/controller/Live.ts";
import { Merges } from "#/controller/Merges.ts";
import { Projects } from "#/controller/Projects.ts";
import * as Rows from "#/controller/Rows.ts";
import * as StepLog from "#/controller/StepLog.ts";
import * as Telemetry from "#/controller/Telemetry.ts";
import { Mirror } from "#/controller/Mirror.ts";
import * as Operator from "#/controller/Operator.ts";
import * as Ui from "#/controller/Ui.ts";
import { Runs } from "#/controller/Workflow.ts";
import { config } from "./config.ts";
import { insertRun, insertStep } from "./sqlite.ts";
import { layer as sqlite, layerWith } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

/** The hub: every line any controller logged, as it reads them back, and which pages it was asked for. */
const hub = () => {
  const stored: Array<Domain.LogLine> = [];
  const asked: Array<{ readonly limit?: number; readonly before?: number }> = [];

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
    logs: ({ step, limit, before }) =>
      Effect.sync(() => {
        asked.push({
          ...(limit === undefined ? {} : { limit }),
          ...(before === undefined ? {} : { before }),
        });
        const all = stored.filter((l) => l.step === step || !step);
        const end = Math.min(before ?? all.length, all.length);
        const start = Math.max(0, end - (limit ?? all.length));

        return { start, lines: all.slice(start, end) };
      }),
  };

  return Object.assign(telemetry as Telemetry.Telemetry["Service"], { asked });
};

/** A controller's Live, made when the controller starts. */
const start = Effect.service(Live.Live).pipe(Effect.provide(Live.layer));

/** The `logs` RPC's answer from a controller with `live` and `telemetry`. */
const entries = (
  live: Live.Live["Service"],
  telemetry: Telemetry.Telemetry["Service"],
  input: { readonly step?: string; readonly limit?: number; readonly before?: number },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const handlers = Ui.handlers.pipe(
      Layer.provide([
        config(),
        Layer.succeed(SqlClient.SqlClient)(sql),
        Layer.succeed(Live.Live)(live),
        Layer.succeed(Telemetry.Telemetry)(telemetry),
        ...[
          Jobs,
          Agents,
          Leases,
          Fleet.Fleet,
          Hosting,
          Runs,
          Merges,
          Mirror,
          Projects,
          Delivery,
        ].map((s) => Layer.succeed(s as never)({} as never)),
        Layer.succeed(Estimates.Estimates)({} as never),
      ]),
    );

    return yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(UiRpcs);

      return yield* client.logs({ runId: "app-1", ...input }).pipe(Stream.runCollect);
    }).pipe(Effect.scoped, Effect.provide([handlers, Operator.signedIn]));
  });

/** Reads a step's log, or the run's, as `calder logs` does. */
const read = (
  live: Live.Live["Service"],
  telemetry: Telemetry.Telemetry["Service"],
  step?: string,
) =>
  Effect.map(entries(live, telemetry, step === undefined ? {} : { step }), (lines) =>
    lines.map((l) => l.text),
  );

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

describe("a step's log", () => {
  it.live(
    "keeps storage's order for a host's late output in the millisecond of the step's last line",
    () =>
      Effect.gen(function* () {
        const telemetry = hub();
        yield* insertRun("app-1", { at: Date.now(), status: "running" });
        yield* insertStep("app-1", "deploy", { status: "running", started: Date.now() });
        const run = (yield* Rows.loadRun("app-1"))!;
        const event = { _tag: "Log", stream: "stdout" } as const;

        yield* StepLog.logTo(yield* start, telemetry)(run, "deploy", "s", null)({
          ...event,
          text: "before restart",
          timestamp: Date.now(),
        });
        yield* Effect.sleep("2 millis");
        const live = yield* start;
        const at = Date.now();

        const write = (runs: boolean, text: string) =>
          StepLog.logTo(live, telemetry)(run, "deploy", "s", null, Effect.succeed(runs))({
            ...event,
            text,
            timestamp: at,
          });

        yield* write(true, "last line while running");
        live.finish(run.id, "deploy");
        // A host's apply goes on after its step ended; its lines reach only storage (StepLog `runs`).
        yield* write(false, "late host output");

        const expected = ["before restart", "last line while running", "late host output"];
        expect(yield* read(live, telemetry, "deploy")).toEqual(expected);
        expect(yield* read(live, telemetry)).toEqual(expected);
      }).pipe(Effect.provide(sqlite)),
  );

  it.live(
    "reads from storage when Live lets go of the step while the read looks up its start",
    () => {
      let expire: (() => void) | undefined;

      // Live's 15-minute retention ends during the step's query.
      const db = layerWith({
        around: (query, statement) =>
          query.startsWith("select * from steps where run_id =")
            ? Effect.sync(() => expire?.()).pipe(Effect.andThen(statement))
            : statement,
      });

      return Effect.gen(function* () {
        const telemetry = hub();
        const live = yield* start;
        yield* Effect.sleep("2 millis");
        yield* insertRun("app-1", { at: Date.now(), status: "running" });
        yield* insertStep("app-1", "deploy", { status: "passed", started: Date.now() });
        yield* print(live, telemetry, 1, 2);

        const timers = vi.spyOn(globalThis, "setTimeout").mockImplementationOnce((f) => {
          expire = () => f();

          return 0 as never;
        });

        live.finish("app-1", "deploy");
        timers.mockRestore();
        expect(yield* read(live, telemetry, "deploy")).toEqual(["line 1", "line 2"]);
      }).pipe(Effect.provide(db));
    },
  );

  it.live("fails when the hub can't be read, rather than looking empty", () =>
    Effect.gen(function* () {
      yield* insertRun("app-1", { at: Date.now(), status: "failed" });
      yield* insertStep("app-1", "deploy", { status: "failed", started: 1 });
      const why = LogsUnread.make({ reason: "no answer" });

      const down = { logs: () => Effect.fail(why) } as unknown as Telemetry.Telemetry["Service"];

      expect(yield* Effect.flip(entries(yield* start, down, { step: "deploy" }))).toEqual(why);
    }).pipe(Effect.provide(sqlite)),
  );

  it.live("asks storage for its last lines and older pages alone, each line at its index", () =>
    Effect.gen(function* () {
      const telemetry = hub();
      yield* insertRun("app-1", { at: Date.now(), status: "passed" });
      yield* insertStep("app-1", "deploy", { status: "passed", started: Date.now() });
      yield* print(yield* start, telemetry, 1, 40);
      const live = yield* start;

      const page = (before?: number) =>
        Effect.map(
          entries(live, telemetry, {
            step: "deploy",
            limit: 3,
            ...(before === undefined ? {} : { before }),
          }),
          (lines) => lines.map((l) => [l.index, l.text]),
        );

      expect(yield* page()).toEqual([
        [37, "line 38"],
        [38, "line 39"],
        [39, "line 40"],
      ]);
      expect(yield* page(37)).toEqual([
        [34, "line 35"],
        [35, "line 36"],
        [36, "line 37"],
      ]);
      expect(yield* page(1)).toEqual([[0, "line 1"]]);
      expect(telemetry.asked).toEqual([
        { limit: 3 },
        { limit: 3, before: 37 },
        { limit: 3, before: 1 },
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.live("reads whole when live has lines of it, also ones that came while storage answered", () =>
    Effect.gen(function* () {
      const telemetry = hub();
      yield* insertRun("app-1", { at: Date.now(), status: "running" });
      yield* insertStep("app-1", "deploy", { status: "running", started: Date.now() });
      yield* print(yield* start, telemetry, 1, 38);
      yield* Effect.sleep("2 millis");
      const live = yield* start;
      const last = { step: "deploy", limit: 3 };

      // The step's next line arrives while storage answers, and storage doesn't have it yet.
      const slow = {
        logs: (query: Parameters<typeof telemetry.logs>[0]) =>
          Effect.tap(telemetry.logs(query), () =>
            live.lines("app-1", "deploy").length > 0
              ? Effect.void
              : print(live, { log: () => Effect.void } as never, 39, 39),
          ),
      } as unknown as Telemetry.Telemetry["Service"];

      const expected = [
        [36, "line 37"],
        [37, "line 38"],
        [38, "line 39"],
      ];

      const shown = (lines: ReadonlyArray<Domain.LogEntry>) => lines.map((l) => [l.index, l.text]);
      expect(shown(yield* entries(live, slow, last))).toEqual(expected);
      expect(telemetry.asked).toEqual([{ limit: 3 }, {}]);
      expect(shown(yield* entries(live, telemetry, last))).toEqual(expected);
      expect(telemetry.asked.at(-1)).toEqual({});
    }).pipe(Effect.provide(sqlite)),
  );
});
