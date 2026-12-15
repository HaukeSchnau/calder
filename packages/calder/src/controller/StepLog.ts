import type { Domain } from "@calder-ci/api";
import * as Effect from "effect/Effect";
import type { JobEvent } from "#/Protocol.ts";
import type { Live } from "./Live.ts";
import type * as Rows from "./Rows.ts";
import type { Telemetry } from "./Telemetry.ts";

/** Terminal colours and titles some tools write even without a terminal; the UI styles lines itself. */
export const plain = (text: string) =>
  text.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");

/**
 * Writes a job's log lines into a step's log: its run's live view and the telemetry logs under the step's
 * span. Work that can outlive its step, as a host's apply, says whether the step still `runs`: once it
 * doesn't, or Live finished its lines, they go only to telemetry, so the step's live log stays finished.
 */
export const logTo =
  (live: Live["Service"], telemetry: Telemetry["Service"]) =>
  (
    run: Rows.RunRow,
    step: string,
    spanId: string,
    shard: number | null,
    runs?: Effect.Effect<boolean>,
  ) =>
  (event: JobEvent) =>
    Effect.gen(function* () {
      if (event._tag !== "Log") return;
      const text = plain(event.text);

      const level: Domain.LogLine["level"] =
        event.stream === "calder"
          ? "info"
          : event.stream === "stderr" && /\berror\b/i.test(text)
            ? "error"
            : "info";

      // Read after `runs`, with nothing between, as the step's end finishes Live after its row.
      if (runs === undefined || ((yield* runs) && !live.finished(run.id, step)))
        live.append(run.id, {
          step,
          shard,
          stream: event.stream,
          level,
          timestamp: event.timestamp,
          text,
        });
      yield* telemetry.log({
        parent: { traceId: run.trace_id, spanId },
        timestamp: event.timestamp,
        text,
        level,
        attributes: {
          "calder.project": run.project,
          "calder.run": run.id,
          "calder.step": step,
          "calder.stream": event.stream,
          ...(shard === null ? {} : { "calder.shard": String(shard) }),
        },
      });
    });
