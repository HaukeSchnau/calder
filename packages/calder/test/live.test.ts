import { describe, expect, it } from "@effect/vitest";
import type { Domain } from "@calder-ci/api";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as Live from "#/controller/Live.ts";

const line = (step: string, text: string, timestamp = 0): Domain.LogLine => ({
  step,
  shard: null,
  stream: "stdout",
  level: "info",
  timestamp,
  text,
});

const run = (status: Domain.RunStatus): Domain.Run => ({
  id: "calder-7",
  project: "calder",
  number: 7,
  event: { _tag: "Push", branch: "main" },
  commit: {
    sha: "0123456789abcdef",
    changeId: null,
    title: "a change",
    author: "hauke",
    timestamp: 0,
  },
  title: null,
  trust: "trusted",
  status,
  createdAt: 0,
  startedAt: null,
  finishedAt: null,
  error: null,
  traceId: null,
  counts: {},
});

describe("following a run's logs", () => {
  it.effect("takes in steps that start later and ends when the run does", () =>
    Effect.gen(function* () {
      const live = yield* Live.Live;
      live.append("calder-7", line("plan", "planned"));

      const following = yield* live.follow("calder-7").pipe(
        Stream.map((l) => l.text),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );

      live.append("calder-7", line("plan", "more planning"));
      live.finish("calder-7", "plan");
      live.append("calder-7", line("qa", "testing"));
      live.append("calder-8", line("qa", "another run"));
      live.finish("calder-7", "qa");
      yield* live.publish({ _tag: "RunChanged", run: run("passed") });
      expect(yield* Fiber.join(following)).toEqual(["more planning", "testing"]);
    }).pipe(Effect.provide(Live.layer)),
  );

  it.effect("ends at once when the run ended before following began", () =>
    Effect.gen(function* () {
      const live = yield* Live.Live;
      yield* live.publish({ _tag: "RunChanged", run: run("failed") });
      expect(yield* live.follow("calder-7").pipe(Stream.runCollect)).toEqual([]);
    }).pipe(Effect.provide(Live.layer)),
  );
});

describe("a run's lines", () => {
  const shard = (index: number, text: string, timestamp: number): Domain.LogLine => ({
    ...line("test", text, timestamp),
    shard: index,
  });

  it("take each step's lines from live, and those only storage has", () => {
    // A restart adopted mbp's step, so live has its lines only from the restart on.
    const live = [line("mbp", "building mbp", 3)];

    const stored = [
      line("lint", "not formatted", 1),
      line("mbp", "realising mbp", 2),
      line("mbp", "building mbp", 3),
    ];

    expect(Live.combine(live, stored).map((l) => l.text)).toEqual([
      "not formatted",
      "realising mbp",
      "building mbp",
    ]);

    // Storage has the first of two lines of one millisecond so far.
    const pending = [line("qa", "ingested", 5), line("qa", "not yet", 5)];
    expect(Live.combine(pending, [pending[0]!]).map((l) => l.text)).toEqual([
      "ingested",
      "not yet",
    ]);
  });

  it("keep stored lines of a step that live's start doesn't cover", () => {
    // Shard 1's worker sent a line it held across the restart; shard 2's later line reached storage before it.
    const live = [shard(1, "shard 1 held this", 5), shard(1, "shard 1 after", 9)];

    const stored = [
      shard(2, "shard 2 before", 7),
      line("mbp", "the old controller's last line", 3),
      line("mbp", "the next controller's first", 3),
    ];

    expect(
      Live.combine([...live, line("mbp", "the next controller's first", 3)], stored).map(
        (l) => l.text,
      ),
    ).toEqual([
      "the old controller's last line",
      "the next controller's first",
      "shard 1 held this",
      "shard 2 before",
      "shard 1 after",
    ]);
  });

  it.effect("keep a stored line Live dropped at its cap, beside one of the same millisecond", () =>
    Effect.gen(function* () {
      const live = yield* Live.Live;

      const lines = [
        line("mbp", "first of its millisecond", 1),
        line("mbp", "second of its millisecond", 1),
        ...Array.from({ length: 19_999 }, (_, i) => line("mbp", `line ${i}`, 2 + i)),
      ];

      for (const l of lines) live.append("calder-7", l);
      expect(live.lines("calder-7", "mbp")[0]!.text).toBe("second of its millisecond");
      expect(Live.combine(live.lines("calder-7", "mbp"), lines)).toEqual(lines);
    }).pipe(Effect.provide(Live.layer)),
  );

  it("match each stored line to one live line", () => {
    // A step printed the same line twice in one millisecond, once on each side of the restart.
    const live = [line("mbp", ".", 4)];
    const stored = [line("mbp", ".", 4), line("mbp", ".", 4)];
    expect(Live.combine(live, stored).map((l) => l.text)).toEqual([".", "."]);
    // Storage has the first only so far.
    expect(Live.combine([...live, ...live], [live[0]!]).map((l) => l.text)).toEqual([".", "."]);
  });
});
