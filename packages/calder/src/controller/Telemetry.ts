import { Domain, LogsUnread } from "@calder-ci/api";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { randomBytes } from "node:crypto";
import { Config } from "./Config.ts";
import { Visibility } from "./Visibility.ts";

export interface Parent {
  readonly traceId: string;
  readonly spanId: string;
}

export interface SpanData {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentId: string | null;
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly error: boolean;
  readonly attributes: Record<string, string>;
}

export interface LogRecord {
  readonly parent: Parent;
  readonly timestamp: number;
  readonly text: string;
  readonly level: Domain.LogLine["level"];
  readonly attributes: Record<string, string>;
}

export const traceId = () => randomBytes(16).toString("hex");
export const spanId = () => randomBytes(8).toString("hex");

/** A metric's value, with its attributes as labels. */
export interface Point {
  readonly attributes: Record<string, string>;
  readonly value: number;
}

/** A histogram's observations since it started: `buckets` counts those up to each bound, and then the rest. */
export interface HistogramPoint {
  readonly attributes: Record<string, string>;
  readonly count: number;
  readonly sum: number;
  readonly buckets: ReadonlyArray<number>;
}

/**
 * Calder's runs, steps, Nix builds and deploy calls as OTLP spans, and step output as OTLP logs, sent to
 * the host's collector. History is read back from vitals' hub, whose ClickHouse keeps the only copy. What names a
 * private repository's project stays here (Visibility): step output in a file per run, which history is read back
 * from, and spans and gauges nowhere, since the journal has what they say.
 */
export class Telemetry extends Context.Service<
  Telemetry,
  {
    readonly exportSpan: (span: SpanData) => Effect.Effect<void>;
    readonly log: (record: LogRecord) => Effect.Effect<void>;
    /** Sends a gauge's current points at once, each with its attributes as labels. */
    readonly gauge: (
      name: string,
      description: string,
      points: ReadonlyArray<Point>,
    ) => Effect.Effect<void>;
    /** Sends a histogram's points at once, each counting from `start` on. */
    readonly histogram: (
      name: string,
      description: string,
      histogram: {
        /** Unix ms. */
        readonly start: number;
        readonly bounds: ReadonlyArray<number>;
        readonly points: ReadonlyArray<HistogramPoint>;
      },
    ) => Effect.Effect<void>;
    /** Runs an effect as a child span of `parent`. */
    readonly span: <A, E, R>(
      parent: Parent,
      name: string,
      attributes: Record<string, string>,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * The last `limit` lines before position `before` of a run's or a step's log, or more: `start` is the
     * first one's position. What is kept here and a hub that knows no pages come whole.
     */
    readonly logs: (query: {
      readonly run: string;
      readonly step?: string;
      readonly limit?: number;
      readonly before?: number;
    }) => Effect.Effect<
      { readonly start: number; readonly lines: ReadonlyArray<Domain.LogLine> },
      LogsUnread
    >;
    readonly trace: (traceId: string) => Effect.Effect<ReadonlyArray<Domain.Span>>;
  }
>()("calder/controller/Telemetry") {}

const attrs = (record: Record<string, string>) =>
  Object.entries(record).map(([key, value]) => ({ key, value: { stringValue: value } }));

const nanos = (ms: number) => `${BigInt(Math.round(ms)) * 1_000_000n}`;
const severity = { debug: 5, info: 9, warn: 13, error: 17 } as const;

/**
 * Retries an export for up to ten minutes, so a collector restart loses nothing; the UI holds a step's
 * output for fifteen minutes before it reads it back from the hub.
 */
const retrying = Schedule.min([
  Schedule.exponential("2 seconds"),
  Schedule.spaced("1 minute"),
]).pipe(Schedule.upTo({ duration: "10 minutes" }));

/** The collector answered that it won't take the batch, which no retry changes. */
const refused = (e: HttpClientError.HttpClientError | Cause.TimeoutError) => {
  if (e._tag !== "HttpClientError" || e.reason._tag !== "StatusCodeError") return false;
  const { status } = e.reason.response;

  return status >= 400 && status < 500 && status !== 429;
};

export const layer = Layer.effect(Telemetry)(
  Effect.gen(function* () {
    const config = yield* Config;
    const client = yield* HttpClient.HttpClient;
    const visibility = yield* Visibility;

    /** Whether something with these attributes stays on this host. */
    const kept = (attributes: Record<string, string>) => {
      const project = attributes["calder.project"] ?? attributes.project;

      return project !== undefined && visibility.keeps(project);
    };

    const resource = {
      attributes: attrs({
        "service.name": "calder",
        "service.namespace": "ci",
        "host.name": config.host,
      }),
    };

    let spans: Array<SpanData> = [];
    let logs: Array<LogRecord & { readonly timeUnixNano: string }> = [];

    /**
     * How many lines each of the latest 10,000 milliseconds had. A worker sends its output in bursts
     * of one millisecond, and the store sorts by time alone, so each line gets a nanosecond of its own
     * in the order it came.
     */
    const ticks = new Map<number, number>();

    const lineNanos = (ms: number) => {
      const tick = ticks.get(ms) ?? 0;
      ticks.set(ms, tick + 1);

      if (ticks.size > 10_000) {
        const [oldest] = ticks.keys();

        if (oldest !== undefined) ticks.delete(oldest);
      }

      return `${BigInt(Math.round(ms)) * 1_000_000n + BigInt(tick)}`;
    };

    const ok = client.pipe(HttpClient.filterStatusOk);

    /** Sends a batch, retrying on `schedule` unless the collector refused it, and says what it drops. */
    const post = (
      path: string,
      body: unknown,
      what: string,
      schedule: Schedule.Schedule<unknown>,
    ) =>
      config.telemetry.otlp === null
        ? Effect.void
        : ok
            .execute(
              HttpClientRequest.post(`${config.telemetry.otlp}${path}`).pipe(
                HttpClientRequest.bodyJsonUnsafe(body),
              ),
            )
            .pipe(
              Effect.timeout("10 seconds"),
              Effect.retry({ schedule, while: (e) => !refused(e) }),
              Effect.asVoid,
              Effect.catch((e) => Effect.logWarning(`dropped ${what}: the OTLP export failed`, e)),
            );

    const flush = (schedule: Schedule.Schedule<unknown>) =>
      Effect.suspend(() => {
        const s = spans.filter((span) => !kept(span.attributes));
        const l = logs.filter((line) => !kept(line.attributes));

        for (const [run, lines] of Map.groupBy(
          logs.filter((line) => kept(line.attributes)),
          (line) => line.attributes["calder.run"]!,
        ))
          visibility.write(
            run,
            lines.map(({ timestamp, level, text, attributes }) =>
              JSON.stringify({ timestamp, severity: level, body: text, attributes }),
            ),
          );
        spans = [];
        logs = [];

        return Effect.all(
          [
            s.length === 0
              ? Effect.void
              : post(
                  "/v1/traces",
                  {
                    resourceSpans: [
                      {
                        resource,
                        scopeSpans: [
                          {
                            scope: { name: "calder" },
                            spans: s.map((span) => ({
                              traceId: span.traceId,
                              spanId: span.spanId,
                              ...(span.parentId === null ? {} : { parentSpanId: span.parentId }),
                              name: span.name,
                              kind: 1,
                              startTimeUnixNano: nanos(span.start),
                              endTimeUnixNano: nanos(span.end),
                              attributes: attrs(span.attributes),
                              status: { code: span.error ? 2 : 1 },
                            })),
                          },
                        ],
                      },
                    ],
                  },
                  `${s.length} spans`,
                  schedule,
                ),
            l.length === 0
              ? Effect.void
              : post(
                  "/v1/logs",
                  {
                    resourceLogs: [
                      {
                        resource,
                        scopeLogs: [
                          {
                            scope: { name: "calder" },
                            logRecords: l.map((r) => ({
                              timeUnixNano: r.timeUnixNano,
                              severityNumber: severity[r.level],
                              severityText: r.level.toUpperCase(),
                              body: { stringValue: r.text },
                              attributes: attrs(r.attributes),
                              traceId: r.parent.traceId,
                              spanId: r.parent.spanId,
                            })),
                          },
                        ],
                      },
                    ],
                  },
                  `${l.length} log records`,
                  schedule,
                ),
          ],
          { concurrency: 2, discard: true },
        );
      });

    /** Sends a metric's points that may leave this host, as `data` puts them. */
    const metric = <P extends { readonly attributes: Record<string, string> }>(
      name: string,
      description: string,
      all: ReadonlyArray<P>,
      data: (points: ReadonlyArray<P>, timeUnixNano: string) => Record<string, unknown>,
    ) => {
      const points = all.filter((point) => !kept(point.attributes));

      if (points.length === 0) return Effect.void;

      return post(
        "/v1/metrics",
        {
          resourceMetrics: [
            {
              resource,
              scopeMetrics: [
                {
                  scope: { name: "calder" },
                  metrics: [{ name, description, ...data(points, nanos(Date.now())) }],
                },
              ],
            },
          ],
        },
        `${points.length} ${name} points`,
        Schedule.recurs(2),
      );
    };

    // Batches wait while one is retried, so they arrive in order.
    yield* flush(retrying).pipe(Effect.delay("2 seconds"), Effect.forever, Effect.forkScoped);
    yield* Effect.addFinalizer(() => flush(Schedule.recurs(0)));

    const exportSpan = (span: SpanData) => Effect.sync(() => void spans.push(span));

    const lineOf = (line: typeof HubLogLine.Type): Domain.LogLine => {
      const shard = line.attributes["calder.shard"];
      const level = line.severity.toLowerCase();

      return {
        step: line.attributes["calder.step"] ?? "",
        shard: shard === undefined || shard === "" ? null : Number(shard),
        stream: streams.find((s) => s === line.attributes["calder.stream"]) ?? "stdout",
        level: levels.find((l) => l === level) ?? "info",
        timestamp: line.timestamp,
        text: line.body,
      };
    };

    const logs_: Telemetry["Service"]["logs"] = (query) =>
      Effect.suspend(() => {
        const here = visibility.read(query.run);

        if (here !== null)
          return Effect.succeed({
            start: 0,
            lines: here
              // A write that a full disk cut off leaves half a line.
              .flatMap((line) => Option.toArray(Option.map(keptLine(line), lineOf)))
              .filter(({ step }) => query.step === undefined || step === query.step)
              .toSorted((a, b) => a.timestamp - b.timestamp),
          });

        return config.telemetry.logs === null
          ? Effect.succeed({ start: 0, lines: [] })
          : ok
              .get(`${config.telemetry.logs}/api/logs`, {
                urlParams: {
                  run: query.run,
                  step: query.step,
                  limit: query.limit,
                  before: query.before,
                },
              })
              .pipe(
                Effect.flatMap((response) =>
                  Effect.map(
                    HttpClientResponse.schemaBodyJson(Schema.Array(HubLogLine))(response),
                    (lines) => ({
                      start: Number(response.headers["x-log-start"] ?? 0),
                      lines: lines.map(lineOf),
                    }),
                  ),
                ),
                Effect.timeout("15 seconds"),
                Effect.mapError((e) =>
                  LogsUnread.make({
                    reason:
                      e._tag === "TimeoutError" ? "vitals' hub didn't answer in 15 s" : e.message,
                  }),
                ),
              );
      });

    const trace: Telemetry["Service"]["trace"] = (id) =>
      config.telemetry.traces === null
        ? Effect.succeed([])
        : Effect.gen(function* () {
            const response = yield* client.get(`${config.telemetry.traces}/api/traces/${id}`);

            // The hub answers 404 until the collector has written one of the trace's spans.
            if (response.status !== 200) return [];

            const json = (yield* response.json) as {
              resourceSpans?: ReadonlyArray<OtlpResourceSpans>;
            };

            return (json.resourceSpans ?? [])
              .flatMap((b) =>
                (b.scopeSpans ?? []).flatMap((s) =>
                  (s.spans ?? []).map((span): Domain.Span => ({
                    spanId: span.spanId,
                    parentId: span.parentSpanId ? span.parentSpanId : null,
                    name: span.name ?? "",
                    start: Number(BigInt(span.startTimeUnixNano ?? "0") / 1_000_000n),
                    end: Number(BigInt(span.endTimeUnixNano ?? "0") / 1_000_000n),
                    status: span.status?.code === 2 ? "error" : span.status?.code ? "ok" : "unset",
                    attributes: Object.fromEntries(
                      (span.attributes ?? []).map((a) => [
                        a.key,
                        String(Object.values(a.value ?? {})[0] ?? ""),
                      ]),
                    ),
                  })),
                ),
              )
              .toSorted((a, b) => a.start - b.start);
          }).pipe(
            Effect.timeout("15 seconds"),
            Effect.orElseSucceed(() => []),
          );

    return {
      exportSpan,
      log: (record) =>
        Effect.sync(() => void logs.push({ ...record, timeUnixNano: lineNanos(record.timestamp) })),
      gauge: (name, description, all) =>
        metric(name, description, all, (points, timeUnixNano) => ({
          gauge: {
            dataPoints: points.map((p) => ({
              attributes: attrs(p.attributes),
              timeUnixNano,
              asDouble: p.value,
            })),
          },
        })),
      histogram: (name, description, { start, bounds, points: all }) =>
        metric(name, description, all, (points, timeUnixNano) => ({
          histogram: {
            // Cumulative.
            aggregationTemporality: 2,
            dataPoints: points.map((p) => ({
              attributes: attrs(p.attributes),
              startTimeUnixNano: nanos(start),
              timeUnixNano,
              count: String(p.count),
              sum: p.sum,
              explicitBounds: bounds,
              bucketCounts: p.buckets.map(String),
            })),
          },
        })),
      span: (parent, name, attributes, effect) =>
        Effect.gen(function* () {
          const start = Date.now();
          const exit = yield* Effect.exit(effect);
          yield* exportSpan({
            traceId: parent.traceId,
            spanId: spanId(),
            parentId: parent.spanId,
            name,
            start,
            end: Date.now(),
            error: Exit.isFailure(exit),
            attributes,
          });

          return yield* exit;
        }),
      logs: logs_,
      trace,
    };
  }),
);

/** A line as the hub's `GET /api/logs` answers it, with its time in Unix ms. */
const HubLogLine = Schema.Struct({
  timestamp: Schema.Number,
  severity: Schema.String,
  body: Schema.String,
  attributes: Schema.Record(Schema.String, Schema.String),
});

const keptLine = Schema.decodeUnknownOption(Schema.fromJsonString(HubLogLine));

const streams = Domain.LogLine.fields.stream.literals;
const levels = Domain.LogLine.fields.level.literals;

interface OtlpResourceSpans {
  readonly scopeSpans?: ReadonlyArray<OtlpScopeSpans>;
}

interface OtlpScopeSpans {
  readonly spans?: ReadonlyArray<{
    readonly spanId: string;
    readonly parentSpanId?: string;
    readonly name?: string;
    readonly startTimeUnixNano?: string;
    readonly endTimeUnixNano?: string;
    readonly status?: { readonly code?: number };
    readonly attributes?: ReadonlyArray<{
      readonly key: string;
      readonly value?: Record<string, unknown>;
    }>;
  }>;
}
