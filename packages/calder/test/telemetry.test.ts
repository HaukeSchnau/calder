import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as TestClock from "effect/testing/TestClock";
import * as Telemetry from "#/controller/Telemetry.ts";
import { config } from "./config.ts";

/** A collector that answers with `statuses` in turn, then with 200. */
const collector = (statuses: Array<number>) => {
  const answered: Array<number> = [];

  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const status = statuses.shift() ?? 200;
      answered.push(status);

      return HttpClientResponse.fromWeb(request, new Response(null, { status }));
    }),
  );

  return { answered, layer: Layer.succeed(HttpClient.HttpClient)(client) };
};

const warnings: Array<string> = [];

const capture = Logger.layer([
  Logger.make((log) => {
    if (log.logLevel === "Warn") warnings.push(String(log.message));
  }),
]);

const record = (text: string): Telemetry.LogRecord => ({
  parent: { traceId: "t", spanId: "s" },
  timestamp: 0,
  text,
  level: "info",
  attributes: {},
});

const logTwice = (statuses: Array<number>) =>
  Effect.gen(function* () {
    warnings.length = 0;
    const otlp = collector(statuses);
    yield* Effect.gen(function* () {
      const telemetry = yield* Telemetry.Telemetry;
      yield* telemetry.log(record("one"));
      yield* telemetry.log(record("two"));
      yield* TestClock.adjust("15 minutes");
    }).pipe(
      Effect.provide(
        Telemetry.layer.pipe(
          Layer.provide([
            config({
              telemetry: { otlp: "http://otlp.test", logs: null, traces: null, private: false },
            }),
            otlp.layer,
          ]),
        ),
      ),
      Effect.provide(capture),
    );

    return otlp.answered;
  });

/**
 * A collector and hub that keep what was sent to them and answer the hub's paths with `answers`, and `headers`.
 */
const fake = (answers: Record<string, unknown>, headers: Record<string, string> = {}) => {
  const requests: Array<{ readonly url: string; readonly body: unknown }> = [];

  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      requests.push({
        url: `${url.pathname}?${UrlParams.toString(request.urlParams)}`,
        body:
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : null,
      });

      const answer = answers[url.pathname];

      return HttpClientResponse.fromWeb(
        request,
        answer === undefined
          ? new Response(null, { status: url.pathname.startsWith("/v1/") ? 200 : 404 })
          : Response.json(answer, { headers }),
      );
    }),
  );

  const layer = Telemetry.layer.pipe(
    Layer.provide([
      config({
        telemetry: {
          otlp: "http://otlp.test",
          logs: "http://hub.test",
          traces: "http://hub.test",
          private: false,
        },
      }),
      Layer.succeed(HttpClient.HttpClient)(client),
    ]),
  );

  return { requests, layer };
};

describe("Telemetry", () => {
  it.effect("gives lines of one millisecond a nanosecond each, in the order they came", () =>
    Effect.gen(function* () {
      const hub = fake({});
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry.Telemetry;

        for (const [text, timestamp] of [
          ["a", 1_000],
          ["b", 1_000],
          ["c", 999],
          ["d", 1_000],
        ] as const) {
          yield* telemetry.log({ ...record(text), timestamp });
        }

        yield* TestClock.adjust("3 seconds");
      }).pipe(Effect.provide(hub.layer));

      const records = hub.requests.flatMap(
        (r) =>
          (
            r.body as {
              resourceLogs: Array<{
                scopeLogs: Array<{
                  logRecords: Array<{ timeUnixNano: string; body: { stringValue: string } }>;
                }>;
              }>;
            }
          ).resourceLogs[0]!.scopeLogs[0]!.logRecords,
      );

      expect(records.map((r) => [r.body.stringValue, r.timeUnixNano])).toEqual([
        ["a", "1000000000"],
        ["b", "1000000001"],
        ["c", "999000000"],
        ["d", "1000000002"],
      ]);
    }),
  );

  it.effect("reads a step's lines and a run's trace from vitals' hub", () =>
    Effect.gen(function* () {
      const hub = fake({
        "/api/logs": [
          {
            timestamp: 1_000,
            severity: "INFO",
            body: "building",
            attributes: { "calder.step": "build", "calder.stream": "stdout" },
          },
          {
            timestamp: 1_000,
            severity: "ERROR",
            body: "failed",
            attributes: { "calder.step": "build", "calder.stream": "stderr", "calder.shard": "2" },
          },
        ],
        "/api/traces/0af7651916cd43dd8448eb211c80319c": {
          resourceSpans: [
            {
              resource: { attributes: [] },
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: "0af7651916cd43dd8448eb211c80319c",
                      spanId: "00f067aa0ba902b7",
                      parentSpanId: "b7ad6b7169203331",
                      name: "build",
                      kind: 1,
                      startTimeUnixNano: "2000000000",
                      endTimeUnixNano: "3000000000",
                      status: { code: 2 },
                      attributes: [{ key: "calder.step", value: { stringValue: "build" } }],
                    },
                    {
                      traceId: "0af7651916cd43dd8448eb211c80319c",
                      spanId: "b7ad6b7169203331",
                      parentSpanId: "",
                      name: "run",
                      kind: 2,
                      startTimeUnixNano: "1000000000",
                      endTimeUnixNano: "4000000000",
                      status: { code: 1 },
                      attributes: [],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });

      const [logs, trace, missing] = yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry.Telemetry;

        return [
          yield* telemetry.logs({ run: "fleet-7", step: "build" }),
          yield* telemetry.trace("0af7651916cd43dd8448eb211c80319c"),
          yield* telemetry.trace("ffffffffffffffffffffffffffffffff"),
        ] as const;
      }).pipe(Effect.provide(hub.layer));

      expect(hub.requests[0]?.url).toBe("/api/logs?run=fleet-7&step=build");
      expect(logs.start).toBe(0);
      expect(logs.lines).toEqual([
        {
          step: "build",
          shard: null,
          stream: "stdout",
          level: "info",
          timestamp: 1_000,
          text: "building",
        },
        {
          step: "build",
          shard: 2,
          stream: "stderr",
          level: "error",
          timestamp: 1_000,
          text: "failed",
        },
      ]);
      expect(trace).toEqual([
        {
          spanId: "b7ad6b7169203331",
          parentId: null,
          name: "run",
          start: 1_000,
          end: 4_000,
          status: "ok",
          attributes: {},
        },
        {
          spanId: "00f067aa0ba902b7",
          parentId: "b7ad6b7169203331",
          name: "build",
          start: 2_000,
          end: 3_000,
          status: "error",
          attributes: { "calder.step": "build" },
        },
      ]);
      expect(missing).toEqual([]);
    }),
  );

  const line = (body: string) => ({ timestamp: 1, severity: "INFO", body, attributes: {} });

  it.effect(
    "asks for a page of a log, and takes the whole log from a hub that knows no pages",
    () =>
      Effect.gen(function* () {
        const read = Effect.gen(function* () {
          const { start, lines } = yield* (yield* Telemetry.Telemetry).logs({
            run: "fleet-7",
            step: "build",
            limit: 2,
            before: 9,
          });

          return [start, lines.map((l) => l.text)];
        });

        const paging = fake({ "/api/logs": [line("h"), line("i")] }, { "x-log-start": "7" });
        expect(yield* read.pipe(Effect.provide(paging.layer))).toEqual([7, ["h", "i"]]);
        expect(paging.requests[0]?.url).toBe("/api/logs?run=fleet-7&step=build&limit=2&before=9");

        const whole = fake({ "/api/logs": [line("a"), line("b"), line("c")] });
        expect(yield* read.pipe(Effect.provide(whole.layer))).toEqual([0, ["a", "b", "c"]]);
      }),
  );

  it.effect("fails with why when the hub refuses, or doesn't answer in 15 seconds", () =>
    Effect.gen(function* () {
      const read = Effect.gen(function* () {
        const reading = yield* Effect.forkChild(
          Effect.flip((yield* Telemetry.Telemetry).logs({ run: "fleet-7" })),
        );

        yield* TestClock.adjust("15 seconds");

        return (yield* Fiber.join(reading)).message;
      });

      expect(yield* read.pipe(Effect.provide(fake({}).layer))).toContain("404");

      const silent = Telemetry.layer.pipe(
        Layer.provide([
          config({
            telemetry: { otlp: null, logs: "http://hub.test", traces: null, private: false },
          }),
          Layer.succeed(HttpClient.HttpClient)(HttpClient.make(() => Effect.never)),
        ]),
      );

      expect(yield* read.pipe(Effect.provide(silent))).toContain("15 s");
    }),
  );

  it.effect("retries a batch until the collector takes it", () =>
    Effect.gen(function* () {
      expect(yield* logTwice([503, 503, 503])).toEqual([503, 503, 503, 200]);
      expect(warnings).toEqual([]);
    }),
  );

  it.effect("drops a batch with a warning once the collector stayed down for ten minutes", () =>
    Effect.gen(function* () {
      const answered = yield* logTwice(Array.from({ length: 100 }, () => 503));
      expect(answered.length).toBeGreaterThan(5);
      expect(answered.length).toBeLessThan(30);
      expect(warnings).toEqual([expect.stringContaining("dropped 2 log records")]);
    }),
  );

  it.effect("drops a batch the collector refused without retrying it", () =>
    Effect.gen(function* () {
      expect(yield* logTwice([400])).toEqual([400]);
      expect(warnings).toEqual([expect.stringContaining("dropped 2 log records")]);
    }),
  );
});
