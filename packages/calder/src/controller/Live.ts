import { Domain } from "@calder-ci/api";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

const keep = 20_000;
const excerptLines = 40;

interface Buffer {
  readonly lines: Array<Domain.LogLine>;
  done: boolean;
}

interface Follower {
  readonly runId: string;
  /** Undefined follows every step of the run. */
  readonly step: string | undefined;
  readonly offer: (line: Domain.LogLine) => void;
  readonly end: () => void;
}

/**
 * A run's or a step's lines: `stored`'s in storage's order, and those of `live` storage doesn't have yet.
 * Live keeps a step's output only for a while after it ends, so a run's later steps can still be there when
 * its earlier ones are only in storage. And it has a step only from the first line this controller saw, so
 * a step a restart adopted has its earlier lines only in storage, as do a sharded step's lines that another
 * shard's worker sent across the restart. Each live line matches at most one stored line, as storage keeps
 * a batch that a worker sent again to the next controller twice. A live line storage doesn't have yet
 * arrived after the stored lines of its millisecond.
 */
export const combine = (
  live: ReadonlyArray<Domain.LogLine>,
  stored: ReadonlyArray<Domain.LogLine>,
): ReadonlyArray<Domain.LogLine> => {
  const key = (l: Domain.LogLine) =>
    JSON.stringify([l.step, l.shard, l.stream, l.timestamp, l.text]);

  const copies = new Map<string, number>();

  for (const l of stored) copies.set(key(l), (copies.get(key(l)) ?? 0) + 1);

  const pending = live.filter((l) => {
    const n = copies.get(key(l)) ?? 0;
    copies.set(key(l), n - 1);

    return n <= 0;
  });

  return [...stored, ...pending].toSorted((a, b) => a.timestamp - b.timestamp);
};

/**
 * What only exists while it happens: output of running steps and the change feed. Finished output
 * lives in vitals' ClickHouse; this keeps it a while after a step ends so the UI doesn't wait for ingestion.
 */
type Unsequenced<C> = C extends unknown ? Omit<C, "seq"> : never;

export class Live extends Context.Service<
  Live,
  {
    /** Numbers the change and sends it to every subscriber. */
    readonly publish: (change: Unsequenced<Domain.Change>) => Effect.Effect<void>;
    /** The seq of the last published change, for snapshots. */
    readonly seq: () => number;
    /** When it began to keep lines: a step that started before has its earlier ones only in storage. */
    readonly since: number;
    readonly changes: Stream.Stream<Domain.Change>;
    readonly append: (runId: string, line: Domain.LogLine) => void;
    readonly finish: (runId: string, step: string) => void;
    /** Whether `finish` ended the step's lines, and none came since. */
    readonly finished: (runId: string, step: string) => boolean;
    readonly lines: (runId: string, step?: string) => ReadonlyArray<Domain.LogLine>;
    /**
     * Lines of a step, or of every step of the run including those that start later, as they arrive,
     * starting after those `lines` returned. Ends when the step or the run does.
     */
    readonly follow: (runId: string, step?: string) => Stream.Stream<Domain.LogLine>;
    readonly running: (runId: string, step?: string) => boolean;
    readonly excerpt: (runId: string, step: string) => string;
  }
>()("calder/controller/Live") {}

export const layer = Layer.effect(Live)(
  Effect.gen(function* () {
    const pubsub = yield* PubSub.unbounded<Domain.Change>();
    const buffers = new Map<string, Buffer>();
    const followers = new Set<Follower>();
    /** Runs whose end was published lately, so following one that just ended stops at once. */
    const ended = new Set<string>();
    let seq = 0;
    const since = Date.now();
    const id = (runId: string, step: string) => `${runId}/${step}`;

    const buffer = (runId: string, step: string) => {
      let b = buffers.get(id(runId, step));

      if (b === undefined) {
        b = { lines: [], done: false };
        buffers.set(id(runId, step), b);
      }

      return b;
    };

    const matching = (runId: string, step?: string) =>
      [...buffers.entries()]
        .filter(([key]) =>
          step === undefined ? key.startsWith(`${runId}/`) : key === id(runId, step),
        )
        .map(([, b]) => b);

    return {
      publish: (change) =>
        Effect.suspend(() => {
          if (change._tag === "RunChanged" && Domain.ended.has(change.run.status)) {
            const runId = change.run.id;
            ended.add(runId);
            setTimeout(() => ended.delete(runId), 15 * 60_000);

            for (const f of followers) if (f.runId === runId) f.end();
          } else if (change._tag === "RunChanged") {
            // A run that ended runs again after a rerun.
            ended.delete(change.run.id);
          }

          return PubSub.publish(pubsub, { ...change, seq: ++seq } as Domain.Change);
        }).pipe(Effect.asVoid),
      seq: () => seq,
      since,
      changes: Stream.fromPubSub(pubsub),
      append: (runId, line) => {
        const b = buffer(runId, line.step);
        b.done = false;
        b.lines.push(line);

        if (b.lines.length > keep) b.lines.splice(0, b.lines.length - keep);

        for (const f of followers)
          if (f.runId === runId && (f.step === undefined || f.step === line.step)) f.offer(line);
      },
      finish: (runId, step) => {
        for (const f of followers) if (f.runId === runId && f.step === step) f.end();
        const b = buffers.get(id(runId, step));

        if (b === undefined) return;
        b.done = true;
        setTimeout(() => {
          if (buffers.get(id(runId, step)) === b && b.done) buffers.delete(id(runId, step));
        }, 15 * 60_000);
      },
      finished: (runId, step) => buffers.get(id(runId, step))?.done === true,
      lines: (runId, step) =>
        matching(runId, step)
          .flatMap((b) => b.lines)
          .toSorted((a, b) => a.timestamp - b.timestamp),
      follow: (runId, step) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const queue = yield* Queue.unbounded<Domain.LogLine, Cause.Done>();

            const follower: Follower = {
              runId,
              step,
              offer: (line) => Queue.offerUnsafe(queue, line),
              end: () => Queue.endUnsafe(queue),
            };

            followers.add(follower);
            yield* Effect.addFinalizer(() => Effect.sync(() => followers.delete(follower)));

            if (
              ended.has(runId) ||
              (step !== undefined && buffers.get(id(runId, step))?.done === true)
            )
              follower.end();

            return Stream.fromQueue(queue);
          }),
        ),
      running: (runId, step) => matching(runId, step).some((b) => !b.done),
      excerpt: (runId, step) =>
        (buffers.get(id(runId, step))?.lines ?? [])
          .filter((l) => l.stream !== "calder" || l.level !== "debug")
          .slice(-excerptLines)
          .map((l) => l.text)
          .join("\n"),
    };
  }),
);
