import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Agents from "#/controller/Agents.ts";
import * as Slots from "#/controller/Slots.ts";
import * as Telemetry from "#/controller/Telemetry.ts";
import * as Waits from "#/controller/Waits.ts";
import { agentToken } from "#/Keys.ts";
import type { PlannedStep } from "#/Protocol.ts";
import { vi } from "vite-plus/test";
import { config } from "./config.ts";
import { drive, step } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const GiB = 1024 ** 3;

/** An OTLP metrics export, as far as the test reads it. */
interface Sent {
  readonly resourceMetrics: ReadonlyArray<{
    readonly scopeMetrics: ReadonlyArray<{
      readonly metrics: ReadonlyArray<{
        readonly name: string;
        readonly gauge?: unknown;
        readonly histogram?: unknown;
      }>;
    }>;
  }>;
}

const ticks = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

/** A tracker on a clock the test sets, in seconds. */
const tracked = () => {
  const clock = { seconds: 0 };
  const waits = Waits.make(() => clock.seconds * 1000);

  return {
    clock,
    waits,
    /** The jobs that wait, as `pool[/platform] reason`. */
    waiting: () =>
      Object.fromEntries(
        waits.look().lengths.map(({ attributes: a, value }) => [name(a), value] as const),
      ),
    /** How many waits ended and the seconds they took. */
    waited: () =>
      Object.fromEntries(
        waits.look().waited.map((p) => [name(p.attributes), [p.count, p.sum]] as const),
      ),
  };
};

const name = (a: Record<string, string>) =>
  `${a.pool}${a.platform === undefined ? "" : `/${a.platform}`} ${a.reason}`;

const claim = (memory: number | null = null) => ({ project: "p", expected: 0, run: 0, memory });

/** A task that only an aarch64-darwin agent runs. */
const agentTask = (name: string): PlannedStep => ({
  ...step,
  name,
  kind: "task",
  needs: [],
  detail: name,
  task: {
    shell: null,
    keyBase: name,
    inputs: [],
    interpolates: [],
    shards: null,
    each: null,
    deps: "deps",
    outputs: [],
    secrets: [],
    platform: "aarch64-darwin",
    offload: true,
    preview: false,
    lease: false,
  },
});

describe("Waits", () => {
  it.effect("splits a job's wait between a slot and the host's memory", () =>
    Effect.gen(function* () {
      const { clock, waits, waiting, waited } = tracked();
      const host = { free: 8 * GiB, pressure: 0 };
      const memory = Slots.hostGate({ live: () => host, each: GiB });
      const as = { pool: "tasks" };
      const tasks = Slots.make({ capacity: 2, memory, waits: { in: waits, as } });
      const [one, two] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const first = yield* Effect.forkChild(tasks.with(claim(), Deferred.await(one)));
      const second = yield* Effect.forkChild(tasks.with(claim(), Deferred.await(two)));
      yield* ticks;
      const large = yield* Effect.forkChild(tasks.with(claim(8 * GiB), Effect.void));
      yield* ticks;
      expect(waiting()).toEqual({ "tasks slot": 1 });

      clock.seconds = 30;
      yield* Deferred.succeed(one, undefined);
      yield* Fiber.join(first);
      expect(waiting()).toEqual({ "tasks slot": 0, "tasks memory": 1 });

      clock.seconds = 130;
      yield* Deferred.succeed(two, undefined);
      yield* Effect.forEach([second, large], Fiber.join);
      expect(waiting()).toEqual({ "tasks slot": 0, "tasks memory": 0 });
      expect(waited()).toEqual({ "tasks slot": [1, 30], "tasks memory": [1, 100] });
    }),
  );

  it.effect("ends the wait of a claim that leaves the queue without a slot", () =>
    Effect.gen(function* () {
      const { waits, waiting } = tracked();
      const tasks = Slots.make({ capacity: 1, waits: { in: waits, as: { pool: "tasks" } } });
      yield* Effect.forkChild(tasks.with(claim(), Effect.never));
      yield* ticks;
      const interrupted = yield* Effect.forkChild(tasks.with(claim(), Effect.never));
      yield* Effect.forkChild(tasks.with({ ...claim(), owner: "p-1" }, Effect.never));
      yield* ticks;
      expect(waiting()).toEqual({ "tasks slot": 2 });

      yield* Fiber.interrupt(interrupted);
      expect(waiting()).toEqual({ "tasks slot": 1 });

      tasks.withdraw("p-1");
      expect(waiting()).toEqual({ "tasks slot": 0 });
    }),
  );

  it.effect("tells a missing agent from a busy one and from one without the memory", () =>
    Effect.gen(function* () {
      const { waits, waiting } = tracked();
      const agents = Agents.make("key", 1, [], null, {}, undefined, waits);
      const platform = "x86_64-linux";

      const job = (id: string, memory: number) =>
        Effect.forkChild(agents.run({ id, token: "t" }, platform, { memory }));

      yield* job("a", 3 * GiB);
      yield* ticks;
      expect(waiting()).toEqual({ "agents/x86_64-linux agent": 1 });

      yield* agents
        .connect(
          { name: "box", token: agentToken("key", "box") },
          { platform, slots: 2, running: [], build: "b", compatibility: 1, memory: 4 * GiB },
          0,
        )
        .pipe(Stream.runDrain, Effect.forkChild);
      yield* ticks;
      expect(waiting()).toEqual({ "agents/x86_64-linux agent": 0 });

      yield* job("b", 3 * GiB);
      yield* ticks;
      expect(waiting()).toMatchObject({ "agents/x86_64-linux memory": 1 });

      const mac = agents.run({ id: "m", token: "t" }, "aarch64-darwin");
      yield* agents
        .connect(
          { name: "mac", token: agentToken("key", "mac") },
          { platform: "aarch64-darwin", slots: 1, running: [], build: "b", compatibility: 1 },
          0,
        )
        .pipe(Stream.runDrain, Effect.forkChild);
      yield* ticks;
      yield* Effect.forkChild(mac);
      yield* ticks;
      yield* Effect.forkChild(agents.run({ id: "n", token: "t" }, "aarch64-darwin"));
      yield* ticks;
      expect(waiting()).toMatchObject({ "agents/aarch64-darwin slot": 1 });
    }),
  );

  /** An x86_64-linux agent `name` with `extra`, connected to `agents`. */
  const connect = (agents: Agents.Agents["Service"], name: string, extra: object) =>
    agents
      .connect(
        { name, token: agentToken("key", name) },
        { platform: "x86_64-linux", slots: 1, running: [], build: "b", compatibility: 1, ...extra },
        0,
      )
      .pipe(Stream.runDrain, Effect.forkChild, Effect.andThen(ticks));

  it.effect("counts an agent whose host refuses jobs as refusing, not as missing", () =>
    Effect.gen(function* () {
      const { waits, waiting } = tracked();
      const agents = Agents.make("key", 1, [], null, {}, undefined, waits);
      yield* connect(agents, "full", { slots: 0, refusing: "nightly maintenance" });
      yield* Effect.forkChild(agents.run({ id: "a", token: "t" }, "x86_64-linux"));
      yield* ticks;
      expect(waiting()).toEqual({ "agents/x86_64-linux refused": 1 });
    }),
  );

  it.effect("ignores the free slot of an agent too small for the job", () =>
    Effect.gen(function* () {
      const { waits, waiting } = tracked();
      const agents = Agents.make("key", 1, [], null, {}, undefined, waits);

      const run = (id: string) =>
        Effect.forkChild(agents.run({ id, token: "t" }, "x86_64-linux", { memory: 4 * GiB }));

      yield* connect(agents, "large", { memory: 16 * GiB });
      yield* run("a");
      yield* ticks;
      yield* connect(agents, "small", { memory: 2 * GiB });
      yield* run("b");
      yield* ticks;
      expect(waiting()).toEqual({ "agents/x86_64-linux slot": 1 });
    }),
  );

  it.effect(
    "reads a reserve's wait for the controller's memory once its agent's disk recovered",
    () =>
      Effect.gen(function* () {
        const { waits, waiting } = tracked();
        const agents = Agents.make("key", 1, [], null, {}, undefined, waits);
        const build = { release: Effect.void, tryReserve: () => false };
        const agent = { memory: 8 * GiB, builds: 1 };
        yield* connect(agents, "box", { ...agent, refusingBuilds: "3 GiB free on /" });
        yield* Effect.forkChild(Effect.scoped(agents.hold("box", GiB, { build })));
        yield* ticks;
        expect(waiting()).toEqual({ "reserves/x86_64-linux refused": 1 });

        yield* connect(agents, "box", agent);
        expect(waiting()).toMatchObject({ "reserves/x86_64-linux memory": 1 });
      }),
  );

  it.effect("ends the wait of a job interrupted while it says what it waits for", () =>
    Effect.gen(function* () {
      const { waits, waiting } = tracked();
      const agents = Agents.make("key", 1, [], null, {}, undefined, waits);

      const job = yield* Effect.forkChild(
        agents.run({ id: "a", token: "t" }, "x86_64-linux", { onWaiting: () => Effect.never }),
      );

      yield* ticks;
      expect(waiting()).toEqual({ "agents/x86_64-linux agent": 1 });

      yield* Fiber.interrupt(job);
      expect(waiting()).toEqual({ "agents/x86_64-linux agent": 0 });
    }),
  );

  it.effect(
    "reads reasons every 15 seconds while the collector doesn't answer, one export at a time",
    () =>
      Effect.gen(function* () {
        const { clock, waits, waited } = tracked();
        let exports = 0;
        let reason: Waits.Reason = "slot";
        const end = waits.begin({ pool: "tasks" }, () => reason);

        const stuck = Layer.succeed(Telemetry.Telemetry)({
          exportSpan: () => Effect.void,
          log: () => Effect.void,
          gauge: () => Effect.suspend(() => (exports++, Effect.never)),
          histogram: () => Effect.void,
          span: (_parent, _name, _attributes, effect) => effect,
          logs: () => Effect.succeed({ start: 0, lines: [] }),
          trace: () => Effect.succeed([]),
        });

        yield* Layer.launch(Waits.layer).pipe(
          Effect.provide(stuck),
          Effect.provideService(Waits.Waits, waits),
          Effect.forkChild,
        );

        yield* ticks;

        for (const next of ["memory", "memory", "slot"] as const) {
          reason = next;
          clock.seconds += 15;
          yield* TestClock.adjust("15 seconds");
          yield* ticks;
        }

        end();
        expect(waited()).toEqual({ "tasks slot": [1, 15], "tasks memory": [1, 30] });
        expect(exports).toBe(1);
      }),
  );

  it.live("counts agents' jobs beyond the 64 the controller hands on at once", () =>
    Effect.gen(function* () {
      const waits = Waits.make();
      const full = yield* Deferred.make<void>();
      let running = 0;
      let length: ReadonlyArray<Telemetry.Point> = [];

      const { status } = yield* drive({
        steps: Array.from({ length: 65 }, (_, i) => agentTask(`t${i}`)),
        work: () =>
          Effect.gen(function* () {
            if (++running === 64) {
              // The 65th asks for its slot a moment after the 64th started.
              yield* Effect.sync(() => (length = waits.look().lengths)).pipe(
                Effect.repeat({
                  until: (all) => all.some((p) => p.attributes.pool === "agents" && p.value === 1),
                  schedule: Schedule.spaced("10 millis"),
                }),
                Effect.timeoutOption("3 seconds"),
              );
              yield* Deferred.succeed(full, undefined);
            }

            yield* Deferred.await(full);
          }),
      }).pipe(Effect.provideService(Waits.Waits, waits));

      expect(status).toBe("passed");
      expect(length).toContainEqual({ attributes: { pool: "agents", reason: "slot" }, value: 1 });
    }),
  );

  it.live(
    "reaches the collector as a gauge and a cumulative histogram without run or job ids",
    () =>
      Effect.gen(function* () {
        const sent: Array<Sent> = [];

        const client = HttpClient.make((request) =>
          Effect.sync(() => {
            if (request.body._tag === "Uint8Array")
              sent.push(JSON.parse(new TextDecoder().decode(request.body.body)));

            return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
          }),
        );

        const { clock, waits } = tracked();
        const end = waits.begin({ pool: "tasks" }, () => "slot");
        waits.begin(Waits.steps, () => "dependency");
        clock.seconds = 70;
        end();

        yield* Layer.launch(Waits.layer).pipe(
          Effect.provide(
            Telemetry.layer.pipe(
              Layer.provide([
                config({
                  telemetry: { otlp: "http://otlp.test", logs: null, traces: null, private: false },
                }),
                Layer.succeed(HttpClient.HttpClient)(client),
              ]),
            ),
          ),
          Effect.provideService(Waits.Waits, waits),
          Effect.timeoutOption("200 millis"),
        );

        const metrics = sent.flatMap((body) =>
          body.resourceMetrics.flatMap((r) => r.scopeMetrics.flatMap((s) => s.metrics)),
        );

        const label = (key: string, stringValue: string) => ({ key, value: { stringValue } });

        expect(metrics.map((m) => m.name)).toEqual(["calder.queue.length", "calder.wait.duration"]);
        expect(metrics[0]?.gauge).toMatchObject({
          dataPoints: [
            { attributes: [label("pool", "steps"), label("reason", "dependency")], asDouble: 1 },
          ],
        });
        expect(metrics[1]?.histogram).toMatchObject({
          aggregationTemporality: 2,
          dataPoints: [
            {
              attributes: [label("pool", "tasks"), label("reason", "slot")],
              count: "1",
              sum: 70,
              explicitBounds: Waits.bounds,
              bucketCounts: ["0", "0", "0", "0", "1", "0", "0", "0", "0", "0", "0"],
            },
          ],
        });
      }),
  );
});
